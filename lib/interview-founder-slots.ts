import type { Sql } from "postgres";
import { isFounderEmail } from "./interview-founder";
import { interviewStaffDatabase } from "./interview-staff-db";
import { buildInterviewSlots, mondayForDate, type WeeklyConfirmation } from "./interview-availability";
import { confirmedWindows, isWeekConfirmed } from "./interview-weekly-confirmation";
import { easternLocalToInstant, instantToEasternLocal } from "./interview-timezone";

export type Campus = "BU" | "BC";
export type SlotStatus = "booked" | "open" | "blocked";
export type TimetableSlot = {
  id: string; campus: Campus; startsAt: string; date: string; minute: number;
  /** Campuses that can book this slot: the lead's allowed campuses. `campus` is only the generation label. */
  campuses: Campus[];
  /** Campus of the active booking, which can differ from the slot label. */
  reservationCampus: Campus | null;
  lead: string; shadowers: string[]; status: SlotStatus; reason: string | null;
  reservationId: string | null; applicantPageId: string | null;
  applicantEmail: string | null; reservationStatus: string | null;
  calendarJobState: string | null; calendarJobErrorCode: string | null;
  attendanceOutcome: "completed" | "no_show" | null; attendanceAt: string | null;
};
export class SlotError extends Error { constructor(public readonly code: string) { super(code); } }

const ACTIVE = ["held", "calendar_pending", "confirmed", "reschedule_pending", "cancel_pending", "reconcile_required", "completed"];

function validWeek(weekStart: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart) || mondayForDate(weekStart) !== weekStart) throw new SlotError("invalid_week");
}

/** Every approved 20-minute slot for one campus and week, with its team and booking state. */
export async function readSlotTimetable(campus: Campus | "ALL", weekStart: string,
  db: Sql = interviewStaffDatabase()): Promise<TimetableSlot[]> {
  validWeek(weekStart);
  const from = easternLocalToInstant(weekStart, 0).toISOString();
  const next = new Date(weekStart + "T12:00:00Z"); next.setUTCDate(next.getUTCDate() + 7);
  const to = easternLocalToInstant(next.toISOString().slice(0, 10), 0).toISOString();
  const rows = await db<{ id: string; campus: Campus; campuses: Campus[] | null; reservation_campus: Campus | null;
    starts_at: Date; lead: string; lead_active: boolean;
    lead_week_status: string | null; lead_confirmed_at: Date | null; lead_approval_source: string | null;
    shadowers: string[] | null; booked: boolean; claimed: boolean;
    reservation_id: string | null; applicant_page_id: string | null;
    applicant_email: string | null; reservation_status: string | null;
    calendar_job_state: string | null; calendar_job_error_code: string | null;
    attendance_outcome: string | null; attendance_at: Date | null }[]>`
    SELECT s.id, s.campus, l.allowed_campuses AS campuses, b.campus AS reservation_campus,
      s.starts_at, l.display_name AS lead, (l.active AND l.weekly_capacity_limit > 0
        AND s.campus = ANY(l.allowed_campuses) AND l.removed_at IS NULL) AS lead_active,
      lw.status AS lead_week_status, lw.confirmed_at AS lead_confirmed_at, lw.approval_source AS lead_approval_source,
      (SELECT array_agg(i.display_name ORDER BY i.display_name) FROM interview.schedule_participant p
        JOIN interview.interviewer i ON i.id = p.participant_id WHERE p.slot_id = s.id AND p.role = 'shadow') AS shadowers,
      (b.id IS NOT NULL) AS booked, b.id AS reservation_id, b.notion_page_id AS applicant_page_id,
      c.email AS applicant_email, b.status AS reservation_status,
      j.state AS calendar_job_state, j.last_error_code AS calendar_job_error_code,
      a.outcome AS attendance_outcome, a.created_at AS attendance_at,
      EXISTS (SELECT 1 FROM interview.schedule_participant p JOIN interview.slot_claim c ON c.interviewer_id = p.participant_id
        WHERE p.slot_id = s.id AND tstzrange(c.starts_at, c.blocks_until, '[)') &&
          tstzrange(s.starts_at, s.starts_at + interval '20 minutes', '[)')) AS claimed
    FROM interview.schedule_slot s JOIN interview.interviewer l ON l.id = s.lead_id
    LEFT JOIN interview.interviewer_week lw ON lw.interviewer_id = s.lead_id AND lw.week_start = ${weekStart}::date
    LEFT JOIN LATERAL (
      SELECT r.id, r.campus, r.notion_page_id, r.invitation_id, r.status
      FROM interview.reservation r
      WHERE r.interviewer_id = s.lead_id AND r.starts_at = s.starts_at
        AND r.status = ANY(${ACTIVE}::text[])
      ORDER BY r.id DESC LIMIT 1
    ) b ON TRUE
    LEFT JOIN LATERAL (
      SELECT ac.email FROM interview.applicant_contact ac
      WHERE ac.invitation_id = b.invitation_id LIMIT 1
    ) c ON TRUE
    LEFT JOIN LATERAL (
      SELECT o.state, o.last_error_code FROM interview.integration_outbox o
      WHERE o.object_id = b.id AND o.provider = 'google_calendar'
        AND o.action = 'create_event'
      ORDER BY o.created_at DESC LIMIT 1
    ) j ON TRUE
    LEFT JOIN LATERAL (
      SELECT e.outcome, e.created_at FROM interview.audit_event e
      WHERE e.object_type = 'reservation' AND e.object_id = b.id::text
        AND e.action = 'record_attendance'
      ORDER BY e.id DESC LIMIT 1
    ) a ON TRUE
    WHERE s.approved_by IS NOT NULL AND s.starts_at >= ${from}::timestamptz AND s.starts_at < ${to}::timestamptz
      -- A slot is offered to every campus its lead allows (matches the live listing).
      AND (${campus} = 'ALL' OR ${campus} = ANY(l.allowed_campuses))
    ORDER BY s.starts_at, s.campus, l.display_name`;
  const now = Date.now();
  return rows.map((r) => {
    const local = instantToEasternLocal(r.starts_at);
    const shadowers = r.shadowers ?? [];
    let status: SlotStatus = "open", reason: string | null = null;
    if (r.booked) status = "booked";
    else if (r.claimed) { status = "blocked"; reason = "team member already booked at this time"; }
    else if (!r.lead_active) { status = "blocked"; reason = "lead is not active"; }
    else if (r.starts_at.getTime() <= now + 30 * 60000) { status = "blocked"; reason = "in the past"; }
    else if (!isWeekConfirmed(weekStart, { status: r.lead_week_status, confirmedAt: r.lead_confirmed_at,
      approvalSource: r.lead_approval_source })) { status = "blocked"; reason = "lead has not confirmed this week"; }
    const campuses = (r.campuses ?? []).filter((c): c is Campus => c === "BU" || c === "BC");
    return { id: r.id, campus: r.campus, campuses: campuses.length ? campuses : [r.campus],
      reservationCampus: r.reservation_campus, startsAt: r.starts_at.toISOString(), date: local.date, minute: local.minute,
      lead: r.lead, shadowers, status, reason,
      reservationId: r.reservation_id, applicantPageId: r.applicant_page_id,
      applicantEmail: r.applicant_email, reservationStatus: r.reservation_status,
      calendarJobState: r.calendar_job_state, calendarJobErrorCode: r.calendar_job_error_code,
      attendanceOutcome: r.attendance_outcome === "completed" || r.attendance_outcome === "no_show" ? r.attendance_outcome : null,
      attendanceAt: r.attendance_at?.toISOString() ?? null };
  });
}

type WeekRow = { id: string; email: string; team_role: "lead" | "shadow"; lead_interviewer_id: string | null;
  allowed_campuses: Campus[]; status: WeeklyConfirmation["status"] | null; confirmed_at: Date | null;
  effective_windows: WeeklyConfirmation["recurringWindows"] | null; date_overrides: WeeklyConfirmation["overrides"] | null;
  approval_source?: string | null };

function offeredStarts(row: WeekRow, weekStart: string): Set<string> {
  const windows = confirmedWindows(weekStart, {
    status: row.status, recurringWindows: row.effective_windows, overrides: row.date_overrides,
    confirmedAt: row.confirmed_at?.toISOString() ?? null, approvalSource: row.approval_source,
  });
  if (!windows || !row.confirmed_at) return new Set();
  try {
    return new Set(buildInterviewSlots({ eaId: row.email, weekStart, status: "confirmed",
      confirmedAt: row.confirmed_at.toISOString(),
      recurringWindows: windows, overrides: [] }).map((s) => easternLocalToInstant(s.date, s.startMinute).toISOString()));
  } catch { return new Set(); }
}

/**
 * Founder action: turn confirmed weekly availability into bookable slots. A slot is
 * created at each time the lead offered. Shadowers assigned to that lead are added
 * when they offered the same time; a slot is bookable with the lead alone.
 * Existing slots and bookings are never changed. Active leads also publish on
 * their own confirmation. Times use America/New_York.
 */
export async function generateSlotsFromAvailability(campus: Campus, weekStart: string, actor: string,
  db: Sql = interviewStaffDatabase()) {
  validWeek(weekStart);
  if (!isFounderEmail(actor)) throw new SlotError("founder_access_required");
  return db.begin(async (tx) => {
    const people = await tx<WeekRow[]>`
      SELECT i.id, lower(i.workspace_email) AS email, i.team_role, i.lead_interviewer_id, i.allowed_campuses,
        w.status, w.confirmed_at, w.effective_windows, w.date_overrides, w.approval_source
      FROM interview.interviewer i
      LEFT JOIN interview.interviewer_week w ON w.interviewer_id = i.id AND w.week_start = ${weekStart}::date
      WHERE i.staff_access AND i.removed_at IS NULL AND ${campus} = ANY(i.allowed_campuses)
      ORDER BY i.id FOR UPDATE OF i`;
    const leads = people.filter((p) => p.team_role === "lead");
    const offered = new Map(people.map((p) => [p.id, offeredStarts(p, weekStart)]));
    let created = 0, withShadow = 0, skipped = 0;
    const now = Date.now();
    for (const lead of leads) {
      for (const startsAt of offered.get(lead.id) ?? []) {
        if (Date.parse(startsAt) <= now + 30 * 60000) continue;
        const end = new Date(Date.parse(startsAt) + 20 * 60000).toISOString();
        const busy = await tx<{ id: string }[]>`
          SELECT p.participant_id AS id FROM interview.schedule_participant p JOIN interview.schedule_slot s ON s.id = p.slot_id
          WHERE s.starts_at < ${end}::timestamptz AND s.starts_at + interval '20 minutes' > ${startsAt}::timestamptz
          UNION SELECT interviewer_id FROM interview.slot_claim
          WHERE starts_at < ${end}::timestamptz AND blocks_until > ${startsAt}::timestamptz`;
        const taken = new Set(busy.map((b) => b.id));
        if (taken.has(lead.id)) { skipped++; continue; }
        const shadows = people.filter((p) => p.team_role === "shadow" && p.lead_interviewer_id === lead.id &&
          !taken.has(p.id) && offered.get(p.id)?.has(startsAt));
        const inserted = await tx<{ id: string }[]>`
          INSERT INTO interview.schedule_slot (campus, lead_id, starts_at, source_reference, approved_by, approved_at)
          VALUES (${campus}, ${lead.id}, ${startsAt}::timestamptz, ${"availability:" + lead.id + ":" + startsAt}, ${actor}, now())
          ON CONFLICT DO NOTHING RETURNING id`;
        if (!inserted[0]) { skipped++; continue; }
        await tx`INSERT INTO interview.schedule_participant (slot_id, participant_id, role)
          VALUES (${inserted[0].id}, ${lead.id}, 'lead')`;
        for (const shadow of shadows) {
          await tx`INSERT INTO interview.schedule_participant (slot_id, participant_id, role)
            VALUES (${inserted[0].id}, ${shadow.id}, 'shadow')`;
        }
        created++; if (shadows.length) withShadow++;
      }
    }
    await tx`INSERT INTO interview.audit_event (actor_ref, action, object_type, object_id, outcome, metadata)
      VALUES (${actor}, 'generate_slots', 'schedule_slot', ${campus + ":" + weekStart}, 'created',
        ${tx.json({ created, withShadow, skipped })})`;
    return { created, withShadow, skipped };
  });
}

/** Founder action: remove an open slot. Booked or claimed slots are never removed. */
export async function removeOpenSlot(slotId: string, actor: string, db: Sql = interviewStaffDatabase()) {
  if (!/^[0-9a-f-]{36}$/i.test(slotId)) throw new SlotError("invalid_slot");
  if (!isFounderEmail(actor)) throw new SlotError("founder_access_required");
  return db.begin(async (tx) => {
    const rows = await tx<{ lead_id: string; starts_at: Date }[]>`
      SELECT lead_id, starts_at FROM interview.schedule_slot WHERE id = ${slotId} FOR UPDATE`;
    if (!rows[0]) throw new SlotError("slot_not_found");
    const used = await tx`SELECT 1 FROM interview.reservation WHERE interviewer_id = ${rows[0].lead_id}
        AND starts_at = ${rows[0].starts_at.toISOString()}::timestamptz
        AND status NOT IN ('canceled','expired','failed')
      UNION ALL SELECT 1 FROM interview.slot_claim c JOIN interview.schedule_participant p ON p.participant_id = c.interviewer_id
        WHERE p.slot_id = ${slotId} AND c.starts_at = ${rows[0].starts_at.toISOString()}::timestamptz`;
    if (used.length) throw new SlotError("slot_has_booking");
    await tx`DELETE FROM interview.schedule_participant WHERE slot_id = ${slotId}`;
    await tx`DELETE FROM interview.schedule_slot WHERE id = ${slotId}`;
    await tx`INSERT INTO interview.audit_event (actor_ref, action, object_type, object_id, outcome, metadata)
      VALUES (${actor}, 'remove_slot', 'schedule_slot', ${slotId}, 'removed',
        ${tx.json({ startsAt: rows[0].starts_at.toISOString() })})`;
    return { removed: true };
  });
}

/**
 * Founder or chapter attendance. A no-show is not a cancellation and must
 * never remove the Calendar event. It does move the reservation to the
 * terminal `no_show` status so the student can book another time. Completed
 * stays terminal and continues to block rebooking. The latest outcome wins;
 * clearing it restores `confirmed` only when that would not collide with a
 * newer active reservation. Notion is updated when the student rebooks.
 */
export async function recordReservationAttendance(
  reservationId: string, outcome: "completed" | "no_show" | "not_recorded", actor: string,
  db: Sql = interviewStaffDatabase(), chapter?: { campus: Campus; leadId: string },
): Promise<{ recorded: boolean; outcome: string }> {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(reservationId)) {
    throw new SlotError("invalid_reservation");
  }
  if (!["completed", "no_show", "not_recorded"].includes(outcome)) throw new SlotError("invalid_attendance");
  // Founder, or a chapter admin acting only on interviews their own team led (checked against the row below).
  const founder = isFounderEmail(actor);
  if (!founder && (!chapter || (chapter.campus !== "BU" && chapter.campus !== "BC") || !chapter.leadId)) {
    throw new SlotError("founder_access_required");
  }
  return db.begin(async (tx) => {
    const rows = await tx<{ id: string; starts_at: Date; ends_at: Date; status: string; campus: Campus; interviewer_id: string; notion_page_id: string }[]>`
      SELECT id, starts_at, ends_at, status, campus, interviewer_id, notion_page_id FROM interview.reservation
      WHERE id = ${reservationId} FOR UPDATE`;
    const booking = rows[0];
    // Another chapter's or team's booking looks exactly like a missing one, so IDs can't be probed.
    if (!booking || (!founder && (booking.campus !== chapter!.campus || booking.interviewer_id !== chapter!.leadId))) {
      throw new SlotError("reservation_not_found");
    }
    if (!["confirmed", "completed", "no_show"].includes(booking.status)) throw new SlotError("booking_not_confirmed");
    if (booking.ends_at.getTime() > Date.now()) throw new SlotError("attendance_before_interview_ended");
    const previous = await tx<{ outcome: string }[]>`
      SELECT outcome FROM interview.audit_event WHERE object_type = 'reservation'
        AND object_id = ${reservationId} AND action = 'record_attendance'
      ORDER BY id DESC LIMIT 1`;
    if (previous[0]?.outcome === outcome || (!previous.length && outcome === "not_recorded")) {
      return { recorded: false, outcome };
    }
    const nextStatus = outcome === "no_show" ? "no_show" : outcome === "completed" ? "completed" : "confirmed";
    if (nextStatus === "confirmed" && booking.status !== "confirmed") {
      const others = await tx<{ id: string }[]>`
        SELECT id FROM interview.reservation
        WHERE campus = ${booking.campus} AND notion_page_id = ${booking.notion_page_id}
          AND id <> ${booking.id}
          AND status IN ('held','calendar_pending','confirmed','reschedule_pending','cancel_pending','reconcile_required')
        LIMIT 1`;
      if (others.length) throw new SlotError("applicant_already_rebooked");
    }
    if (booking.status !== nextStatus) {
      // Status leaving the active set releases slot_claim rows via the existing trigger.
      // no_show and completed are terminal. Neither change deletes the Calendar event.
      await tx`UPDATE interview.reservation
        SET status = ${nextStatus}, revision = revision + 1, updated_at = now()
        WHERE id = ${booking.id}`;
    }
    await tx`INSERT INTO interview.audit_event
      (actor_ref, action, object_type, object_id, outcome, metadata)
      VALUES (${actor}, 'record_attendance', 'reservation', ${reservationId},
        ${outcome}, ${tx.json({ campus: booking.campus, startsAt: booking.starts_at.toISOString(),
          previousOutcome: previous[0]?.outcome ?? null, status: nextStatus })})`;
    return { recorded: true, outcome };
  });
}
