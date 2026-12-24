import { interviewManagementLink } from "./interview-management-link";
import { safeApplicantFirstName } from "./interview-email";
import type { Sql } from "postgres";
import {
  classifyStaffConfirmationDeliveryError, logStaffConfirmationOutcome,
  sendProductionStaffBookingConfirmation, staffConfirmationOperationKey, staffConfirmationsApproved,
} from "./interview-production-staff-confirmation";

import { productionCanaryConfig, assertProductionCanaryIdentity } from "./interview-production-canary";
import { productionInterviewDatabase } from "./interview-production-db";
import { verifyLiveCanaryApplicant } from "./interview-production-notion";
import { bookableInterviewParticipants, readInterviewTeams, teamForSlot } from "./interview-teams";
import { deliverQueuedProductionMessage } from "./interview-production-mail";
import { handleProductionRescheduleJob } from "./interview-production-reschedule-worker";
import {
  createOrReadProductionInterviewEvent, syncProductionInterviewNotion,
  sendProductionInterviewConfirmation, ProductionProviderError,
  cancelProductionInterviewEvent, clearProductionInterviewNotion,
} from "./interview-production-providers";

import { productionRealEnabled, productionRealConfig, assertProductionBookingIdentity } from "./interview-production-launch";

// Production-real mode is a separate explicit release. Canary-only routes
// retain their original canary guards and cannot be widened by this adapter.
const productionServiceConfig = () => productionRealEnabled()
  ? productionRealConfig() : productionCanaryConfig();
const requireProductionIdentity = (...args: Parameters<typeof assertProductionCanaryIdentity>) =>
  productionRealEnabled()
    ? assertProductionBookingIdentity(args[0],args[1],args[2])
    : assertProductionCanaryIdentity(...args);


export type Job = {
  id: string; operation_key: string; provider: string; action: string;
  object_id: string; attempts: number;
};
type Reservation = {
  id: string; campus: "BU" | "BC"; notion_page_id: string;
  interviewer_id: string; starts_at: Date; ends_at: Date; status: string;
  calendar_id: string | null; calendar_event_id: string | null;
  meet_url: string | null; email: string; interviewer_email: string;
  calendar_operation_key?: string | null;
};
export type JobResult = {
  state: "done" | "retry" | "reconcile_required" | "failed";
  externalId?: string; code?: string; errorClass?: string; httpStatus?: number | null;
  /** Pre-send or definite Gmail rejection. Exhausted retries fail instead of an ambiguous hold. */
  classified?: boolean;
};
export type WorkerServices = {
  db?: Sql;
  createEvent?: typeof createOrReadProductionInterviewEvent;
  syncNotion?: typeof syncProductionInterviewNotion;
  sendGmail?: typeof sendProductionInterviewConfirmation;
  sendStaffConfirmation?: typeof sendProductionStaffBookingConfirmation;
  verifyApplicant?: typeof verifyLiveCanaryApplicant;
  cancelEvent?: typeof cancelProductionInterviewEvent;
  clearNotion?: typeof clearProductionInterviewNotion;
};
export function isCanaryJob(job: Job): boolean {
  return (job.provider==="google_calendar" && job.action==="create_event" &&
    job.operation_key==="interview-calendar:create:"+job.object_id) ||
    (job.provider==="notion" && job.action==="sync_interview" &&
    job.operation_key==="interview-notion:confirmed:"+job.object_id) ||
    (job.provider==="gmail" && job.action==="send_message" &&
    job.operation_key==="interview-mail:confirmation:"+job.object_id) ||
    (job.provider==="google_calendar" && job.action==="cancel_event" && job.operation_key==="interview-calendar:cancel:"+job.object_id) ||
    (job.provider==="notion" && job.action==="cancel_interview" && job.operation_key==="interview-notion:canceled:"+job.object_id) ||
    (job.provider==="gmail" && job.action==="send_message" && job.operation_key==="interview-mail:cancellation:"+job.object_id) ||
    (job.provider==="gmail" && job.action==="send_message" &&
      /^interview-staff-reminder:[0-9a-f-]{36}:[0-9a-f-]{36}:\d{10,16}$/i.test(job.operation_key) &&
      job.operation_key.startsWith("interview-staff-reminder:"+job.object_id+":")) ||
    (job.provider==="gmail" && job.action==="send_message" &&
      /^interview-staff-confirmation:[0-9a-f-]{36}:[0-9a-f-]{36}$/i.test(job.operation_key) &&
      job.operation_key.startsWith("interview-staff-confirmation:"+job.object_id+":")) ||
    (job.provider==="gmail" && job.action==="send_message" &&
      /^interview-reminder:[0-9a-f-]{36}:\d{10,16}$/i.test(job.operation_key) &&
      job.operation_key.startsWith("interview-reminder:"+job.object_id+":")) ||
    (job.provider==="google_calendar" && job.action==="reschedule_create" && job.operation_key==="interview-reschedule:create:"+job.object_id) ||
    (job.provider==="gmail" && job.action==="send_message" && job.operation_key==="interview-mail:reschedule:"+job.object_id);
}
function outcome(error: unknown): JobResult {
  if(error instanceof ProductionProviderError)return {state:error.disposition,code:error.code,
    ...(error.httpStatus!=null?{errorClass:"provider_http",httpStatus:error.httpStatus}:{})};
  return {state:"reconcile_required",code:"production_provider_outcome_unknown"};
}
async function readReservation(db: Sql, id: string): Promise<Reservation> {
  const rows=await db<Reservation[]>`
    SELECT r.id,r.campus,r.notion_page_id,r.interviewer_id,r.starts_at,r.ends_at,
      r.status,r.calendar_id,r.calendar_event_id,r.calendar_operation_key,r.meet_url,c.email,
      i.workspace_email AS interviewer_email
    FROM interview.reservation r
      JOIN interview.invitation inv ON inv.id=r.invitation_id
      JOIN interview.applicant_contact c ON c.invitation_id=inv.id
      JOIN interview.interviewer i ON i.id=r.interviewer_id
    WHERE r.id=${id} AND inv.revoked_at IS NULL AND inv.email_verified_at IS NOT NULL
      -- Email outreach opt-out is not a booking cancellation; continue the\n      -- applicant-initiated booking, Calendar, and transactional confirmation.
      AND r.status IN ('calendar_pending','confirmed','cancel_pending','canceled')
  `;
  if(rows.length!==1)throw new ProductionProviderError("production_worker_reservation_missing","failed");
  const res=rows[0];
  requireProductionIdentity(res.campus,res.email,res.notion_page_id);
  return res;
}
async function runCalendar(job: Job, db: Sql, create: typeof createOrReadProductionInterviewEvent, verifyApplicant: typeof verifyLiveCanaryApplicant): Promise<JobResult> {
  const res=await readReservation(db,job.object_id);
  if(res.status==="confirmed" && res.calendar_event_id && res.meet_url)
    return {state:"done",externalId:res.calendar_event_id};
  // Confirmed without a Meet link is not a finished interview. Read the
  // deterministic event again and store the link before any applicant mail.
  if(res.status==="confirmed" && res.calendar_event_id && !res.meet_url){
    const repairTeam=bookableInterviewParticipants(teamForSlot(await readInterviewTeams(db,{acceptedBooking:true}),res.interviewer_id,res.starts_at.toISOString(),res.campus));
    if(!repairTeam)
      return {state:"reconcile_required",code:"production_calendar_team_changed"};
    const repaired=await create({
      operationKey:job.operation_key,reservationId:res.id,campus:res.campus,
      pageId:res.notion_page_id,applicantEmail:res.email,
      participants:repairTeam.map(p=>({email:p.email,role:p.role})),
      startsAt:res.starts_at.toISOString(),endsAt:res.ends_at.toISOString(),
    });
    if(!repaired.meetUrl)return {state:"retry",code:"production_calendar_meet_pending"};
    await db`UPDATE interview.reservation SET meet_url=${repaired.meetUrl},updated_at=now()
      WHERE id=${res.id} AND status='confirmed' AND meet_url IS NULL`;
    await db`INSERT INTO interview.integration_outbox(operation_key,provider,action,object_id)
      VALUES(${"interview-notion:confirmed:"+res.id},'notion','sync_interview',${res.id})
      ON CONFLICT(operation_key) DO NOTHING`;
    return {state:"done",externalId:repaired.id};
  }
  if(res.status!=="calendar_pending")return {state:"reconcile_required",code:"production_calendar_state_conflict"};
  const participants=bookableInterviewParticipants(teamForSlot(await readInterviewTeams(db,{acceptedBooking:true}),res.interviewer_id,res.starts_at.toISOString(),res.campus));
  if(!participants)
    return {state:"reconcile_required",code:"production_calendar_team_changed"};
  // A student may withdraw after creating the hold but before Calendar writes.
  await verifyApplicant({campus:res.campus,pageId:res.notion_page_id,email:res.email});
  const event=await create({
    operationKey:job.operation_key,reservationId:res.id,campus:res.campus,
    pageId:res.notion_page_id,applicantEmail:res.email,
    participants:participants.map(p=>({email:p.email,role:p.role})),
    startsAt:res.starts_at.toISOString(),endsAt:res.ends_at.toISOString(),
  });
  if(event.status!=="confirmed")return {state:"reconcile_required",code:"production_calendar_event_canceled"};
  // Persist the remote ID before waiting for asynchronously created Meet details.
  const saved=await db<{id:string}[]>`UPDATE interview.reservation
    SET calendar_id='interviews@campus2care.org',calendar_event_id=${event.id},
      calendar_operation_key=${job.operation_key},updated_at=now()
    WHERE id=${res.id} AND status='calendar_pending'
      AND (calendar_event_id IS NULL OR calendar_event_id=${event.id})
    RETURNING id`;
  if(saved.length!==1)return {state:"reconcile_required",code:"production_calendar_reservation_changed"};
  if(!event.meetUrl)return {state:"retry",code:"production_calendar_meet_pending"};
  await db.begin(async tx=>{
    const updated=await tx<{id:string}[]>`UPDATE interview.reservation
      SET meet_url=${event.meetUrl},updated_at=now()
      WHERE id=${res.id} AND status='calendar_pending' AND calendar_event_id=${event.id}
      RETURNING id`;
    if(updated.length!==1)throw Error("production_calendar_reservation_changed");
    await tx`INSERT INTO interview.integration_outbox(operation_key,provider,action,object_id)
      VALUES(${"interview-notion:confirmed:"+res.id},'notion','sync_interview',${res.id})
      ON CONFLICT(operation_key) DO NOTHING`;
  });
  return {state:"done",externalId:event.id};
}
async function runNotion(job: Job, db: Sql, sync: typeof syncProductionInterviewNotion): Promise<JobResult> {
  const res=await readReservation(db,job.object_id);
  if(!res.meet_url || !res.calendar_event_id || !["calendar_pending","confirmed"].includes(res.status))
    return {state:"retry",code:"production_notion_calendar_not_ready"};
  const synced: unknown = await sync({
    campus:res.campus,pageId:res.notion_page_id,applicantEmail:res.email,
    reservationId:res.id,startsAt:res.starts_at.toISOString(),
    interviewerEmail:res.interviewer_email,meetUrl:res.meet_url,
  });
  const named = synced && typeof synced === "object" && "applicantFirstName" in synced
    ? (synced as {applicantFirstName?: unknown}).applicantFirstName : null;
  const applicantFirstName = typeof named === "string" ? safeApplicantFirstName(named) : null;
  await db.begin(async tx=>{
    const changed=await tx<{id:string}[]>`UPDATE interview.reservation
      SET status='confirmed',updated_at=now()
      WHERE id=${res.id} AND status IN ('calendar_pending','confirmed') RETURNING id`;
    if(changed.length!==1)throw Error("production_notion_reservation_changed");
    const key="interview-mail:confirmation:"+res.id;
    await tx`INSERT INTO interview.message
      (operation_key,recipient_ref,kind,campus,object_id,payload)
      VALUES(${key},${res.email},'confirmation',${res.campus},${res.id},
        ${tx.json({campus:res.campus,startsAt:res.starts_at.toISOString(),meetUrl:res.meet_url})})
      ON CONFLICT(operation_key) DO NOTHING`;
    await tx`INSERT INTO interview.integration_outbox(operation_key,provider,action,object_id)
      VALUES(${key},'gmail','send_message',${res.id})
      ON CONFLICT(operation_key) DO NOTHING`;
    // Staff notices are a separate founder gate. Applicant confirmation still queues when this is off.
    if(staffConfirmationsApproved() && applicantFirstName){
      const staff=await tx<{id:string;email:string;role:"lead"|"shadow"}[]>`
        SELECT i.id, lower(i.workspace_email) AS email, p.role
        FROM interview.schedule_slot s
        JOIN interview.schedule_participant p ON p.slot_id=s.id AND p.role IN ('lead','shadow')
        JOIN interview.interviewer i ON i.id=p.participant_id
        WHERE s.lead_id=${res.interviewer_id}
          AND s.starts_at=${res.starts_at.toISOString()}::timestamptz
          AND s.approved_by IS NOT NULL
          AND (i.active OR p.role='shadow') AND i.staff_access AND i.removed_at IS NULL
          AND lower(i.workspace_email) LIKE '%@campus2care.org'
        ORDER BY p.role, i.id
        LIMIT 12`;
      for(const person of staff){
        if(!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(person.id) ||
          !/^[a-z0-9._%+-]+@campus2care\.org$/.test(person.email) ||
          person.email===res.email.toLowerCase() ||
          (person.role!=="lead" && person.role!=="shadow")) continue;
        const staffKey=staffConfirmationOperationKey(res.id,person.id);
        await tx`INSERT INTO interview.message
          (operation_key,recipient_ref,kind,campus,object_id,payload)
          VALUES(${staffKey},${person.email},'confirmation',${res.campus},${res.id},
            ${tx.json({campus:res.campus,startsAt:res.starts_at.toISOString(),
              applicantFirstName,staffRole:person.role})})
          ON CONFLICT(operation_key) DO NOTHING`;
        await tx`INSERT INTO interview.integration_outbox(operation_key,provider,action,object_id)
          VALUES(${staffKey},'gmail','send_message',${res.id})
          ON CONFLICT(operation_key) DO NOTHING`;
      }
    }
  });
  return {state:"done",externalId:res.id};
}
async function runStaffConfirmation(
  job: Job, db: Sql, res: Reservation, deliver: typeof sendProductionStaffBookingConfirmation,
): Promise<JobResult> {
  if(!staffConfirmationsApproved())
    return {state:"retry",code:"staff_confirmation_not_approved",errorClass:"config",classified:true};
  if(["canceled","cancel_pending","expired","failed","no_show"].includes(res.status)){
    await db`UPDATE interview.message SET state='suppressed'
      WHERE operation_key=${job.operation_key} AND object_id=${res.id}
        AND state IN ('queued','reconcile_required')`;
    return {state:"done"};
  }
  if(res.status!=="confirmed" || !res.meet_url)
    return {state:"retry",code:"production_gmail_not_ready"};
  const staffId=job.operation_key.slice(("interview-staff-confirmation:"+res.id+":").length);
  if(!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(staffId))
    return {state:"failed",code:"production_staff_confirmation_key_invalid",classified:true};
  const assigned=await db<{id:string;email:string;role:"lead"|"shadow"}[]>`
    SELECT i.id, lower(i.workspace_email) AS email, p.role
    FROM interview.schedule_slot s
    JOIN interview.schedule_participant p ON p.slot_id=s.id
    JOIN interview.interviewer i ON i.id=p.participant_id
    WHERE s.lead_id=${res.interviewer_id}
      AND s.starts_at=${res.starts_at.toISOString()}::timestamptz
      AND s.approved_by IS NOT NULL AND i.id=${staffId}::uuid
      AND p.role IN ('lead','shadow') AND (i.active OR p.role='shadow') AND i.staff_access
      AND i.removed_at IS NULL
      AND lower(i.workspace_email) LIKE '%@campus2care.org'
    LIMIT 1`;
  if(assigned.length!==1 || assigned[0].id.toLowerCase()!==staffId.toLowerCase())
    return {state:"failed",code:"production_staff_confirmation_unassigned",classified:true};
  const messages=await db<{id:string;recipient_ref:string;kind:string;state:string;
    gmail_message_id:string|null;payload:{applicantFirstName?:string;staffRole?:string;startsAt?:string}}[]>`
    SELECT id,recipient_ref,kind,state,gmail_message_id,payload FROM interview.message
    WHERE operation_key=${job.operation_key} AND object_id=${res.id}`;
  const message=messages[0];
  const staffEmail=assigned[0].email;
  if(!message || message.recipient_ref!==staffEmail || message.kind!=="confirmation")
    return {state:"failed",code:"production_gmail_message_mismatch",classified:true};
  if(message.state==="accepted" && message.gmail_message_id)
    return {state:"done",externalId:message.gmail_message_id};
  if(message.state==="suppressed")return {state:"done"};
  if(message.state!=="queued")
    return {state:"reconcile_required",code:"production_gmail_previous_attempt"};
  const firstName=safeApplicantFirstName(message.payload?.applicantFirstName);
  const role=message.payload?.staffRole;
  if(!firstName || (role!=="lead" && role!=="shadow") || role!==assigned[0].role ||
    message.payload?.startsAt!==res.starts_at.toISOString())
    return {state:"failed",code:"production_staff_confirmation_payload_invalid",classified:true};
  const locked=await db<{id:string}[]>`UPDATE interview.message SET state='reconcile_required'
    WHERE id=${message.id} AND state='queued' RETURNING id`;
  if(locked.length!==1)
    return {state:"reconcile_required",code:"production_gmail_attempt_conflict"};
  try{
    const gmailId=await deliver({
      operationKey:job.operation_key,reservationId:res.id,interviewerId:staffId,
      email:staffEmail,campus:res.campus,startsAt:res.starts_at.toISOString(),
      applicantFirstName:firstName,role,
    });
    await db`UPDATE interview.message SET state='accepted',gmail_message_id=${gmailId},accepted_at=now()
      WHERE id=${message.id} AND state='reconcile_required'`;
    logStaffConfirmationOutcome({code:"accepted",errorClass:"accepted",httpStatus:null,disposition:"sent"});
    return {state:"done",externalId:gmailId};
  }catch(error){
    const failure=classifyStaffConfirmationDeliveryError(error);
    logStaffConfirmationOutcome(failure);
    const exhausted=failure.disposition!=="uncertain" && job.attempts>=5;
    if(failure.disposition==="uncertain")
      return {state:"reconcile_required",code:failure.code,errorClass:failure.errorClass,
        httpStatus:failure.httpStatus,classified:true};
    if(failure.disposition==="fail" || exhausted){
      await db`UPDATE interview.message SET state='failed'
        WHERE id=${message.id} AND state='reconcile_required'`;
      return {state:"failed",code:failure.code,errorClass:failure.errorClass,
        httpStatus:failure.httpStatus,classified:true};
    }
    await db`UPDATE interview.message SET state='queued'
      WHERE id=${message.id} AND state='reconcile_required'`;
    return {state:"retry",code:failure.code,errorClass:failure.errorClass,
      httpStatus:failure.httpStatus,classified:true};
  }
}
async function runGmail(
  job: Job, db: Sql, send: typeof sendProductionInterviewConfirmation,
  sendStaff: typeof sendProductionStaffBookingConfirmation,
): Promise<JobResult> {
  const res=await readReservation(db,job.object_id);
  if(job.operation_key.startsWith("interview-staff-confirmation:"+res.id+":"))
    return runStaffConfirmation(job,db,res,sendStaff);
  const interviewerReminder=job.operation_key.startsWith("interview-staff-reminder:"+res.id+":");
  const kind=interviewerReminder || job.operation_key.startsWith("interview-reminder:"+res.id+":")
    ? "appointment_reminder" : job.operation_key==="interview-mail:cancellation:"+res.id ? "cancellation" : "confirmation";
  if(kind==="appointment_reminder" && res.status==="canceled"){
    // A previously queued reminder must never send for a canceled appointment.
    await db`UPDATE interview.message SET state='suppressed'
      WHERE operation_key=${job.operation_key} AND object_id=${res.id} AND state='queued'`;
    return {state:"done"};
  }
  if((kind!=="cancellation" && res.status!=="confirmed") ||
    (kind==="cancellation" && res.status!=="canceled") ||
    (kind!=="cancellation" && !res.meet_url) ||
    (kind==="appointment_reminder" && res.starts_at.getTime()<=Date.now()))
    return {state:"retry",code:"production_gmail_not_ready"};
  if(interviewerReminder){
    const parts=job.operation_key.split(":");
    const staffId=parts[2],timestamp=parts[3];
    if(parts.length!==4 || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(staffId) ||
      timestamp!==String(res.starts_at.getTime())){
      return {state:"failed",code:"production_staff_reminder_key_invalid"};
    }
    // Authoritative current participant membership, never a user-supplied address.
    const assigned=await db<{email:string;role:"lead"|"shadow"}[]>`
      SELECT lower(i.workspace_email) AS email,p.role
      FROM interview.schedule_slot s
      JOIN interview.schedule_participant p ON p.slot_id=s.id
      JOIN interview.interviewer i ON i.id=p.participant_id
      WHERE s.lead_id=${res.interviewer_id}
        AND s.starts_at=${res.starts_at.toISOString()}::timestamptz
        AND s.approved_by IS NOT NULL AND i.id=${staffId}::uuid
        AND p.role IN ('lead','shadow') AND (i.active OR p.role='shadow') AND i.staff_access
        AND i.removed_at IS NULL
        AND lower(i.workspace_email) LIKE '%@campus2care.org'
      LIMIT 1`;
    if(assigned.length!==1)return {state:"failed",code:"production_staff_reminder_unassigned"};
    return deliverQueuedProductionMessage(db,res.id,{
      operationKey:job.operation_key,campus:res.campus,pageId:res.notion_page_id,
      email:assigned[0].email,reservationId:res.id,staffId,
      recipientRole:assigned[0].role,applicantEmail:res.email,
      startsAt:res.starts_at.toISOString(),meetUrl:res.meet_url??"",kind,
    },send);
  }
  if(kind==="appointment_reminder" &&
    job.operation_key!=="interview-reminder:"+res.id+":"+res.starts_at.getTime())
    return {state:"failed",code:"production_applicant_reminder_key_invalid"};
  return deliverQueuedProductionMessage(db,res.id,{
    operationKey:job.operation_key,campus:res.campus,pageId:res.notion_page_id,
    email:res.email,reservationId:res.id,startsAt:res.starts_at.toISOString(),
    meetUrl:res.meet_url??"",kind,
    managementLink:kind!=="cancellation"?await interviewManagementLink(db,res.id):undefined,
  },send);
}
async function runCancellation(job: Job, db: Sql, deps: WorkerServices): Promise<JobResult> {
  const res=await readReservation(db,job.object_id);
  if (!["cancel_pending","canceled"].includes(res.status)) return {state:"reconcile_required",code:"production_cancel_state_conflict"};
  if (job.provider==="google_calendar") {
    await (deps.cancelEvent??cancelProductionInterviewEvent)({campus:res.campus,pageId:res.notion_page_id,
      applicantEmail:res.email,operationKey:res.calendar_operation_key??"interview-calendar:create:"+res.id});
    // An abandoned hold was already moved to expired so the student can rebook.
    // Remove the Calendar event without turning that into a student cancellation.
    if (["expired","failed"].includes(res.status)) return {state:"done",externalId:res.id};
    await db.begin(async tx=>{
      await tx`DELETE FROM interview.slot_claim
        WHERE claim_key=${"reservation:"+res.id}
          OR starts_with(claim_key,${"reservation:"+res.id+":participant:"})`;
      const changed=await tx<{id:string}[]>`UPDATE interview.reservation SET status='canceled',updated_at=now(),revision=revision+1
        WHERE id=${res.id} AND status IN ('cancel_pending','canceled') RETURNING id`;
      if(changed.length!==1)throw Error("production_cancel_reservation_changed");
      await tx`INSERT INTO interview.integration_outbox(operation_key,provider,action,object_id)
        VALUES(${"interview-notion:canceled:"+res.id},'notion','cancel_interview',${res.id}) ON CONFLICT(operation_key) DO NOTHING`;
    });
  } else {
    if(res.status!=="canceled")return {state:"retry",code:"production_cancel_calendar_pending"};
    await (deps.clearNotion??clearProductionInterviewNotion)({campus:res.campus,pageId:res.notion_page_id,
      applicantEmail:res.email,reservationId:res.id});
    const key="interview-mail:cancellation:"+res.id;
    await db.begin(async tx=>{
      await tx`INSERT INTO interview.message(operation_key,recipient_ref,kind,campus,object_id,payload)
        VALUES(${key},${res.email},'cancellation',${res.campus},${res.id},'{}'::jsonb) ON CONFLICT(operation_key) DO NOTHING`;
      await tx`INSERT INTO interview.integration_outbox(operation_key,provider,action,object_id)
        VALUES(${key},'gmail','send_message',${res.id}) ON CONFLICT(operation_key) DO NOTHING`;
    });
  }
  return {state:"done",externalId:res.id};
}
export async function handleProductionCanaryJob(job: Job, deps: WorkerServices = {}): Promise<JobResult> {
  productionServiceConfig();
  if(!isCanaryJob(job))return {state:"failed",code:"production_worker_unsupported_action"};
  const db=deps.db??productionInterviewDatabase();
  try {
    if(job.action==="reschedule_create" || job.operation_key.startsWith("interview-mail:reschedule:"))
      return await handleProductionRescheduleJob(job,db,deps);
    if(job.action==="cancel_event" || job.action==="cancel_interview")return await runCancellation(job,db,deps);
    if(job.provider==="google_calendar")return await runCalendar(job,db,deps.createEvent??createOrReadProductionInterviewEvent,deps.verifyApplicant??verifyLiveCanaryApplicant);
    if(job.provider==="notion")return await runNotion(job,db,deps.syncNotion??syncProductionInterviewNotion);
    return await runGmail(job,db,deps.sendGmail??sendProductionInterviewConfirmation,
      deps.sendStaffConfirmation??sendProductionStaffBookingConfirmation);
  } catch(e){return outcome(e);}
}
/** Lease jobs atomically. An expired calendar-create lease is requeued: the event
 * id is deterministic and create reads the existing event before writing. Gmail,
 * Notion, and cancel leases stay quarantined so a replay cannot send twice. */
export async function processProductionCanaryOutbox(
  limit=3,deps: WorkerServices = {},
): Promise<{claimed:number;done:number;reconciliation:number;retry:number}> {
  const config=productionServiceConfig();
  const liveMode=productionRealEnabled();
  if(!Number.isInteger(limit)||limit<1||limit>5)throw Error("invalid_production_worker_limit");
  const canaryEmails="emails" in config ? [...config.emails].join(",") : "";
  const canaryPages="pages" in config ? [...config.pages].join(",") : "";
  const staffConfirmations=staffConfirmationsApproved();
  const db=deps.db??productionInterviewDatabase();
  await db`UPDATE interview.integration_outbox j SET
    state=CASE WHEN j.attempts<5
      AND j.provider='google_calendar' AND j.action='create_event'
      AND j.operation_key LIKE 'interview-calendar:create:%'
      THEN 'retry' ELSE 'reconcile_required' END,
    next_attempt_at=CASE WHEN j.attempts<5
      AND j.provider='google_calendar' AND j.action='create_event'
      AND j.operation_key LIKE 'interview-calendar:create:%'
      THEN now() ELSE j.next_attempt_at END,
    last_error_code='expired_production_lease',lease_until=NULL,updated_at=now()
    WHERE j.state='processing' AND j.lease_until<now()
      AND (j.operation_key LIKE 'interview-calendar:create:%' OR
        j.operation_key LIKE 'interview-notion:confirmed:%' OR
        j.operation_key LIKE 'interview-mail:confirmation:%' OR
        j.operation_key LIKE 'interview-calendar:cancel:%' OR j.operation_key LIKE 'interview-notion:canceled:%' OR
        j.operation_key LIKE 'interview-mail:cancellation:%' OR j.operation_key LIKE 'interview-reschedule:create:%' OR
        j.operation_key LIKE 'interview-mail:reschedule:%' OR
         j.operation_key LIKE 'interview-reminder:%' OR j.operation_key LIKE 'interview-staff-reminder:%' OR
         j.operation_key LIKE 'interview-staff-confirmation:%')
      AND EXISTS (
        SELECT 1 FROM interview.reservation r
          LEFT JOIN interview.reschedule_request x ON x.reservation_id=r.id AND x.id=j.object_id
          JOIN interview.invitation i ON i.id=r.invitation_id
          JOIN interview.applicant_contact c ON c.invitation_id=i.id
        WHERE (r.id=j.object_id OR x.id=j.object_id) AND (${liveMode} OR lower(c.email)=ANY(string_to_array(${canaryEmails},',')))
          AND (${liveMode} OR replace(lower(r.notion_page_id),'-','')=ANY(string_to_array(${canaryPages},',')))
      )`;
  // A calendar create quarantined by an earlier expired lease can still be
  // replayed while the hold is waiting. Five attempts stay exhausted.
  await db`UPDATE interview.integration_outbox j SET state='retry',
    next_attempt_at=now(),lease_until=NULL,updated_at=now()
    WHERE j.state='reconcile_required' AND j.last_error_code='expired_production_lease'
      AND j.attempts<5 AND j.provider='google_calendar' AND j.action='create_event'
      AND j.operation_key LIKE 'interview-calendar:create:%'
      AND EXISTS (
        SELECT 1 FROM interview.reservation r
          JOIN interview.invitation i ON i.id=r.invitation_id
          JOIN interview.applicant_contact c ON c.invitation_id=i.id
        WHERE r.id=j.object_id AND r.status='calendar_pending'
          AND (${liveMode} OR lower(c.email)=ANY(string_to_array(${canaryEmails},',')))
          AND (${liveMode} OR replace(lower(r.notion_page_id),'-','')=ANY(string_to_array(${canaryPages},',')))
      )`;
  let claimed=0,done=0,reconciliation=0,retry=0;
  for(let i=0;i<limit;i++){
    const rows=await db<Job[]>`WITH candidate AS (
      SELECT j.id FROM interview.integration_outbox j
        LEFT JOIN interview.reschedule_request x ON x.id=j.object_id
        JOIN interview.reservation r ON r.id=COALESCE(x.reservation_id,j.object_id)
        JOIN interview.invitation inv ON inv.id=r.invitation_id
        JOIN interview.applicant_contact c ON c.invitation_id=inv.id
      WHERE j.state IN ('queued','retry') AND j.next_attempt_at<=now()
        AND (${liveMode} OR lower(c.email)=ANY(string_to_array(${canaryEmails},',')))
        AND (${liveMode} OR replace(lower(r.notion_page_id),'-','')=ANY(string_to_array(${canaryPages},',')))
        AND ((provider='google_calendar' AND action='create_event' AND operation_key LIKE 'interview-calendar:create:%')
          OR (provider='google_calendar' AND action='cancel_event' AND operation_key LIKE 'interview-calendar:cancel:%')
          OR (provider='notion' AND action='sync_interview' AND operation_key LIKE 'interview-notion:confirmed:%')
          OR (provider='notion' AND action='cancel_interview' AND operation_key LIKE 'interview-notion:canceled:%')
          OR (provider='google_calendar' AND action='reschedule_create' AND operation_key LIKE 'interview-reschedule:create:%')
          OR (provider='gmail' AND action='send_message' AND (operation_key LIKE 'interview-mail:confirmation:%' OR operation_key LIKE 'interview-mail:cancellation:%' OR operation_key LIKE 'interview-mail:reschedule:%' OR operation_key LIKE 'interview-reminder:%' OR operation_key LIKE 'interview-staff-reminder:%' OR (operation_key LIKE 'interview-staff-confirmation:%' AND ${staffConfirmations}::boolean IS TRUE)))) 
      ORDER BY j.next_attempt_at,j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1
    )
    UPDATE interview.integration_outbox j SET state='processing',attempts=j.attempts+1,
      lease_until=now()+interval '120 seconds',updated_at=now()
    FROM candidate WHERE j.id=candidate.id
    RETURNING j.id,j.operation_key,j.provider,j.action,j.object_id,j.attempts`;
    const job=rows[0];if(!job)break;
    claimed++;
    const result=await handleProductionCanaryJob(job,{...deps,db});
    const paused=result.code==="staff_confirmation_not_approved";
    const exhausted=result.state==="retry" && job.attempts>=5;
    const state=paused ? "queued"
      : exhausted ? (result.classified ? "failed" : "reconcile_required")
      : result.state;
    const delay=Math.min(300,15*2**Math.max(0,job.attempts-1));
    const externalId=result.externalId??null;
    const code=state==="done"?null:result.code??"production_worker_error";
    const errorClass=result.errorClass && /^[a-z][a-z0-9_]{0,40}$/.test(result.errorClass)?result.errorClass:null;
    const httpStatus=typeof result.httpStatus==="number" && result.httpStatus>=100 && result.httpStatus<=599
      ? result.httpStatus : null;
    const detail=errorClass?JSON.stringify(httpStatus==null?{errorClass}:{errorClass,httpStatus}):null;
    const applied=await db<{id:string}[]>`UPDATE interview.integration_outbox
      SET state=${state},last_error_code=${code},
        external_id=COALESCE(${externalId},external_id),lease_until=NULL,
        attempts=CASE WHEN ${paused} THEN GREATEST(attempts-1,0) ELSE attempts END,
        next_attempt_at=CASE WHEN ${paused} THEN now()+interval '15 minutes'
          WHEN ${state}='retry' THEN now()+(${delay}*interval '1 second') ELSE next_attempt_at END,
        payload_ref=CASE WHEN ${detail}::text IS NULL AND ${state}='done'
          THEN COALESCE(payload_ref,'{}'::jsonb)-'errorClass'-'httpStatus'
          WHEN ${detail}::text IS NULL THEN payload_ref
          ELSE COALESCE(payload_ref,'{}'::jsonb) || ${detail}::text::jsonb END,
        updated_at=now()
      WHERE id=${job.id} AND state='processing' AND attempts=${job.attempts}
      RETURNING id`;
    if(applied.length!==1)throw Error("production_worker_lease_lost");
    if(state==="done")done++;
    if(state==="retry")retry++;
    if(state==="reconcile_required")reconciliation++;
  }
  return {claimed,done,reconciliation,retry};
}
