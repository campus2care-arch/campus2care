import { bookedInterviewAccess } from "./interview-booked-link";
import {createHash} from "node:crypto";
import type {Sql} from "postgres";
import {productionRealConfig} from "./interview-production-launch";
import {productionInterviewDatabase} from "./interview-production-db";
import {verifyLiveCanaryApplicant} from "./interview-production-notion";
import {bookableInterviewParticipants,readInterviewTeams,teamForSlot} from "./interview-teams";
import {instantToEasternLocal} from "./interview-timezone";
import {founderEmails} from "./interview-founder";

export class LiveInterviewError extends Error {
  constructor(public code:string,public status=409){super(code);}
}
const uuid=(s:unknown)=>typeof s==="string"&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s);
const secret=(s:unknown)=>typeof s==="string"&&/^[A-Za-z0-9_-]{32,256}$/.test(s);
type Invite={id:string;campus:"BU"|"BC";notion_page_id:string;email:string;
  email_verified_at:Date|null;opted_out_at:Date|null; can_book:boolean};
type Dependencies={db?:Sql;now?:Date;verify?:typeof verifyLiveCanaryApplicant};
async function invitation(db:Sql,token:string,unverified=false, reservationId?:string|null):Promise<Invite>{
  if(!secret(token))throw new LiveInterviewError("invalid_or_unverified_invitation",403);
  const digest=createHash("sha256").update(token).digest("hex");
  const rows=await db<Invite[]>`SELECT i.id,i.campus,i.notion_page_id,i.email_verified_at,
    c.email,c.opted_out_at,(i.expires_at>now()) AS can_book FROM interview.invitation i
    JOIN interview.applicant_contact c ON c.invitation_id=i.id
    WHERE i.token_hash=${digest} AND i.revoked_at IS NULL
      AND (i.expires_at>now() OR ${bookedInterviewAccess(db,reservationId)})
    LIMIT 1`;
  const row=rows[0];
  if(!row||(!unverified&&!row.email_verified_at))
    throw new LiveInterviewError("invalid_or_unverified_invitation",403);
  if(!["BU","BC"].includes(row.campus)||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email))
    throw new LiveInterviewError("invalid_or_unverified_invitation",403);
  return row;
}
export async function readLiveInterviewStatus(token:string,deps:Dependencies={}){
  productionRealConfig();
  const db=deps.db??productionInterviewDatabase();
  const inv=await invitation(db,token);
  const rows=await db<{id:string;status:string;starts_at:Date;ends_at:Date;meet_url:string|null}[]>`
    SELECT r.id,r.status,r.starts_at,r.ends_at,r.meet_url FROM interview.reservation r
    WHERE r.invitation_id=${inv.id} AND r.campus=${inv.campus}
      AND r.notion_page_id=${inv.notion_page_id}
    ORDER BY r.created_at DESC LIMIT 1`;
  const row=rows[0];
  const reschedule=row?await db<{id:string;state:string;starts_at:Date}[]>`
    SELECT id,state,starts_at FROM interview.reschedule_request
    WHERE reservation_id=${row.id} AND state IN ('pending','cancel_pending','reconcile_required')
    ORDER BY created_at DESC LIMIT 1`:[];
  const now=deps.now??new Date();
  // A missed slot (ended, not completed) can be replaced. Completed cannot.
  const rebookable=!!row && row.status!=="completed" && (
    row.status==="no_show" || (row.status==="confirmed" && row.ends_at.getTime()<=now.getTime()));
  return {canBook:inv.can_book,optedOut:!!inv.opted_out_at,rebookable,booking:row?{id:row.id,status:row.status,
    startsAt:row.starts_at.toISOString(),endsAt:row.ends_at.toISOString(),
    meetUrl:row.status==="confirmed"?row.meet_url:null}:null,
    reschedule:reschedule[0]?{id:reschedule[0].id,state:reschedule[0].state,
      startsAt:reschedule[0].starts_at.toISOString()}:null};
}
export async function readLiveInterviewSlots(token:string,reservationId?:string,deps:Dependencies={}){
  productionRealConfig();
  const db=deps.db??productionInterviewDatabase();
  if(reservationId&&!uuid(reservationId))throw new LiveInterviewError("invalid_reschedule_request",400);
  const inv=await invitation(db,token,false,reservationId??null);
  // Opting out stops unsolicited invitation emails, not a volunteer-initiated booking\n  // through a still-valid verified link. Never silently re-subscribe them.
  if(reservationId){
    const original=await db<{id:string}[]>`SELECT id FROM interview.reservation
      WHERE id=${reservationId} AND invitation_id=${inv.id} AND status='confirmed'
        AND starts_at>now() LIMIT 1`;
    if(!original.length)throw new LiveInterviewError("reschedule_requires_confirmed_booking");
  } else {
    // Confirmed-but-past and no_show do not block. Completed and any future
    // or in-progress reservation still do. Attendance "completed" blocks even
    // if the status row was not moved yet.
    const previous=await db<{id:string}[]>`SELECT r.id FROM interview.reservation r
      WHERE r.recipient_hmac=(SELECT recipient_hmac FROM interview.invitation WHERE id=${inv.id})
        AND (
          r.status IN ('held','calendar_pending','reschedule_pending','cancel_pending','reconcile_required','completed')
          OR (r.status='confirmed' AND r.ends_at>now())
          OR (r.status='confirmed' AND EXISTS (
            SELECT 1 FROM interview.audit_event e
            WHERE e.object_type='reservation' AND e.object_id=r.id::text
              AND e.action='record_attendance' AND e.outcome='completed'
              AND e.id=(SELECT max(later.id) FROM interview.audit_event later
                WHERE later.object_type='reservation' AND later.object_id=r.id::text
                  AND later.action='record_attendance')
          ))
        ) LIMIT 1`;
    if(previous.length)throw new LiveInterviewError("already_booked");
  }
  const verify=deps.verify??verifyLiveCanaryApplicant;
  await verify({campus:inv.campus,pageId:inv.notion_page_id,email:inv.email,
    ...(reservationId?{reservationId}:{})});
  const current=deps.now??new Date();
  const now=current.toISOString();
  const todayEastern=instantToEasternLocal(current).date;
  const rows=await db<{id:string;lead_id:string;starts_at:Date;campus:"BU"|"BC";display_name:string;
    weekly_capacity_limit:number}[]>`
    SELECT s.id,s.lead_id,s.starts_at,s.campus,i.display_name,i.weekly_capacity_limit
    FROM interview.schedule_slot s JOIN interview.interviewer i ON i.id=s.lead_id
    WHERE (lower(s.approved_by)=ANY(${founderEmails()}::text[])
      OR lower(s.approved_by)=lower(i.workspace_email))
      AND s.approved_at IS NOT NULL AND i.active=true
      AND i.weekly_capacity_limit>0 AND s.starts_at>${now}::timestamptz + interval '30 minutes'
      AND s.starts_at<${now}::timestamptz + interval '40 days'
      AND (s.starts_at AT TIME ZONE 'America/New_York')::date > ${todayEastern}::date
      AND ${inv.campus}=ANY(i.allowed_campuses)
      AND EXISTS (SELECT 1 FROM interview.interviewer_week w WHERE w.interviewer_id=s.lead_id
        AND w.week_start=date_trunc('week',s.starts_at AT TIME ZONE 'America/New_York')::date
        AND w.status='confirmed' AND (w.approval_source='founder'
        OR w.confirmed_at>=((w.week_start-7)::timestamp AT TIME ZONE 'America/New_York')))
      AND NOT EXISTS (
        SELECT 1 FROM interview.schedule_participant sp
        JOIN interview.slot_claim sc ON sc.interviewer_id=sp.participant_id
        WHERE sp.slot_id=s.id
        AND sc.starts_at<s.starts_at+interval '20 minutes'
        AND sc.blocks_until>s.starts_at
        AND (
          EXISTS (
            SELECT 1 FROM interview.reservation active
            WHERE active.status IN ('held','calendar_pending','confirmed','reschedule_pending','cancel_pending','reconcile_required')
              AND (sc.claim_key='reservation:'||active.id::text
                OR sc.claim_key LIKE 'reservation:'||active.id::text||':participant:%')
          )
          OR EXISTS (
            SELECT 1 FROM interview.reschedule_request replacement
            WHERE replacement.state IN ('pending','cancel_pending','reconcile_required')
              AND (sc.claim_key='reschedule:'||replacement.id::text
                OR sc.claim_key LIKE 'reschedule:'||replacement.id::text||':participant:%'
                OR sc.claim_key='retired:'||replacement.id::text
                OR sc.claim_key LIKE 'retired:'||replacement.id::text||':participant:%')
          )
        )
      )
    ORDER BY s.starts_at,i.display_name LIMIT 150`;
  const teams=await readInterviewTeams(db);
  const slots=[];
  for(const row of rows){
    const start=row.starts_at.toISOString();
    const team=teamForSlot(teams,row.lead_id,start,row.campus);
    const participants=team && team.id===row.id ? bookableInterviewParticipants(team) : null;
    if(!participants)continue;
    // Count interviews that still consume this week's capacity. Orphan,
    // retired, canceled, expired, and failed claims do not. A pending
    // replacement counts once, and the reservation being replaced does not
    // count a second time.
    const claims=await db<{total:number}[]>`SELECT count(*)::int AS total FROM (
      SELECT r.id FROM interview.reservation r
      WHERE r.interviewer_id=${row.lead_id}
        AND r.status IN ('held','calendar_pending','confirmed','reschedule_pending','cancel_pending','reconcile_required','completed','no_show')
        AND r.id IS DISTINCT FROM ${reservationId ?? null}::uuid
        AND date_trunc('week',r.starts_at AT TIME ZONE 'America/New_York') =
          date_trunc('week',${start}::timestamptz AT TIME ZONE 'America/New_York')
      UNION
      SELECT x.id FROM interview.reschedule_request x
      WHERE x.interviewer_id=${row.lead_id}
        AND x.state IN ('pending','cancel_pending','reconcile_required')
        AND x.reservation_id IS DISTINCT FROM ${reservationId ?? null}::uuid
        AND date_trunc('week',x.starts_at AT TIME ZONE 'America/New_York') =
          date_trunc('week',${start}::timestamptz AT TIME ZONE 'America/New_York')
    ) capacity_rows`;
    // Actual reservation transaction independently enforces weekly capacity.
    if((claims[0]?.total??0)>=row.weekly_capacity_limit)continue;
    slots.push({interviewerId:row.lead_id,interviewerName:row.display_name,
      shadowNames:participants.filter(p=>p.role==="shadow").map(p=>p.name),
      startsAt:start,endsAt:new Date(row.starts_at.getTime()+20*60_000).toISOString(),
      timeZone:"America/New_York"});
    if(slots.length>=60)break;
  }
  return slots;
}
export type NoInterviewSlotsReason="awaiting_confirmation"|"all_times_taken";
/** Why the list above is empty, in terms an applicant can act on. Names no staff. */
export async function explainNoInterviewSlots(token:string,reservationId?:string,deps:Dependencies={}):Promise<NoInterviewSlotsReason>{
  productionRealConfig();
  const db=deps.db??productionInterviewDatabase();
  if(reservationId&&!uuid(reservationId))throw new LiveInterviewError("invalid_reschedule_request",400);
  const inv=await invitation(db,token,false,reservationId??null);
  const current=deps.now??new Date();
  const now=current.toISOString();
  const rows=await db<{confirmed:number}[]>`
    SELECT count(*)::int AS confirmed
    FROM interview.schedule_slot s JOIN interview.interviewer i ON i.id=s.lead_id
    WHERE (lower(s.approved_by)=ANY(${founderEmails()}::text[])
      OR lower(s.approved_by)=lower(i.workspace_email))
      AND s.approved_at IS NOT NULL AND i.active=true
      AND i.weekly_capacity_limit>0 AND s.starts_at>${now}::timestamptz + interval '30 minutes'
      AND s.starts_at<${now}::timestamptz + interval '40 days'
      AND (s.starts_at AT TIME ZONE 'America/New_York')::date > ${instantToEasternLocal(current).date}::date
      AND ${inv.campus}=ANY(i.allowed_campuses)
      AND EXISTS (SELECT 1 FROM interview.interviewer_week w WHERE w.interviewer_id=s.lead_id
        AND w.week_start=date_trunc('week',s.starts_at AT TIME ZONE 'America/New_York')::date
        AND w.status='confirmed' AND (w.approval_source='founder'
        OR w.confirmed_at>=((w.week_start-7)::timestamp AT TIME ZONE 'America/New_York')))`;
  return (rows[0]?.confirmed??0)>0?"all_times_taken":"awaiting_confirmation";
}
/** Opt-out affects outreach only. Existing confirmed reservations remain
 * cancellable and staff can still reach the applicant by direct reply.
 */
export async function optOutLiveInterview(token:string,deps:Dependencies={}){
  productionRealConfig();
  const db=deps.db??productionInterviewDatabase();
  const inv=await invitation(db,token,true,null);
  await db`UPDATE interview.applicant_contact SET opted_out_at=COALESCE(opted_out_at,now())
    WHERE invitation_id=${inv.id}`;
  return {optedOut:true};
}

/** Restore *future invitation emails* only after an explicit click on the individual's
 * valid, verified scheduling link. No email is sent by this action. */
export async function resumeLiveInterviewInvites(token:string,deps:Dependencies={}){
  productionRealConfig();
  const db=deps.db??productionInterviewDatabase();
  const inv=await invitation(db,token,false,null);
  if(!inv.email_verified_at)throw new LiveInterviewError("invalid_or_unverified_invitation",403);
  const changed=await db<{invitation_id:string}[]>`
    UPDATE interview.applicant_contact
    SET opted_out_at=NULL
    WHERE invitation_id=${inv.id} AND opted_out_at IS NOT NULL
    RETURNING invitation_id`;
  if(changed.length){
    await db`INSERT INTO interview.audit_event(actor_ref,action,object_type,object_id,outcome,metadata)
      VALUES('volunteer_self_service','resume_interview_invitation_emails','invitation',
        ${inv.id},'resumed','{}'::jsonb)`;
  }
  return {optedOut:false};
}
