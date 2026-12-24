import type { Sql, TransactionSql } from "postgres";
import { buildInterviewSlots, type WeeklyConfirmation, type WeeklyWindows } from "./interview-availability";
import { resolveStandingWindows } from "./interview-standing-hours";
import { confirmedWindows, isWeekConfirmed } from "./interview-weekly-confirmation";
import { instantToEasternLocal } from "./interview-timezone";
import { isFounderEmail } from "./interview-founder";

export type InterviewParticipant = { id: string; email: string; name: string; role: "lead" | "shadow"; available: boolean; assignedLeadId?: string | null };
export type InterviewTeam = { id: string; revision: string; approvedBy: string | null; campus: string; leadId: string; startsAt: string; participants: InterviewParticipant[] };

/** A bookable interview needs one lead. A shadower is optional on every campus. */
export function hasRequiredInterviewTeam(
  _campus: string, participants: ReadonlyArray<Pick<InterviewParticipant, "role">>,
): boolean {
  return participants.filter((participant) => participant.role === "lead").length === 1;
}

/**
 * Lead plus any shadowers whose own hours still cover the slot.
 * A missing or unavailable shadower does not hide the interview.
 */
export function bookableInterviewParticipants(team: InterviewTeam | undefined): InterviewParticipant[] | null {
  if (!team || !isApprovedInterviewTeam(team)) return null;
  const lead = team.participants.find((person) =>
    person.role === "lead" && person.id === team.leadId && person.available &&
    person.email.toLowerCase().endsWith("@campus2care.org"));
  if (!lead) return null;
  const shadows = team.participants.filter((person) =>
    person.role === "shadow" && person.available &&
    person.email.toLowerCase().endsWith("@campus2care.org"));
  return [lead, ...shadows];
}

/**
 * Explicit assignments are independent of a person's permission to host alone.
 * New bookings need every offered person to have confirmed that exact week.
 * `acceptedBooking` is for finishing an interview an applicant already booked:
 * a missing weekly confirmation must never stall or drop that appointment.
 */
export async function readInterviewTeams(db: Sql | TransactionSql,
  options: { acceptedBooking?: boolean } = {}): Promise<InterviewTeam[]> {
  const rows = await db<{
    id: string; revision: string; approved_by: string | null; campus: string; lead_id: string; starts_at: Date; participant_id: string;
    lead_interviewer_id: string | null; workspace_email: string; display_name: string; role: "lead" | "shadow";
    removed_at?: Date | null; staff_access?: boolean | null;
    status: WeeklyConfirmation["status"] | null; confirmed_at: Date | null;
    effective_windows: WeeklyConfirmation["recurringWindows"] | null;
    date_overrides: WeeklyConfirmation["overrides"] | null;
    template_windows: WeeklyWindows[] | null; approval_source?: string | null;
  }[]>`SELECT s.id,s.revision::text AS revision,s.approved_by,s.campus,s.lead_id,s.starts_at,p.participant_id,i.lead_interviewer_id,i.workspace_email,i.display_name,p.role,i.removed_at,i.staff_access,
      w.status,w.confirmed_at,w.effective_windows,w.date_overrides,w.approval_source,t.recurring_windows AS template_windows
    FROM interview.schedule_slot s
    JOIN interview.schedule_participant p ON p.slot_id=s.id
    JOIN interview.interviewer i ON i.id=p.participant_id
    LEFT JOIN interview.interviewer_week w ON w.interviewer_id=i.id
      AND w.week_start=date_trunc('week',s.starts_at AT TIME ZONE 'America/New_York')::date
    LEFT JOIN interview.interviewer_template t ON t.interviewer_id=i.id
    WHERE s.starts_at>now()-interval '1 day' AND s.starts_at<now()+interval '40 days'
    ORDER BY s.starts_at,s.lead_id,p.role,i.workspace_email`;
  const teams = new Map<string, InterviewTeam>();
  for (const row of rows) {
    const startsAt = row.starts_at.toISOString(), key = row.lead_id + ":" + startsAt;
    const local = instantToEasternLocal(row.starts_at);
    const monday = new Date(local.date + "T00:00:00Z");
    monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
    // Removed staff or revoked sign-in never count toward an offered team, even on approved slots.
    const rostered = !row.removed_at && row.staff_access !== false;
    const weekStart = monday.toISOString().slice(0, 10);
    const week = {
      status: row.status, recurringWindows: row.effective_windows, overrides: row.date_overrides,
      confirmedAt: row.confirmed_at?.toISOString() ?? null, approvalSource: row.approval_source,
    };
    const committed = options.acceptedBooking === true || isWeekConfirmed(weekStart, week);
    // A malformed stored week only hides that person; it must not fail everyone's listing.
    let covers = false;
    try {
      const windows = options.acceptedBooking === true
        ? resolveStandingWindows(weekStart, row.status ? week : null,
          row.template_windows ? { recurringWindows: row.template_windows } : null).windows
        : confirmedWindows(weekStart, week);
      if (windows) {
        covers = buildInterviewSlots({
          eaId: row.workspace_email, weekStart, status: "confirmed",
          confirmedAt: row.confirmed_at?.toISOString() ?? "2026-01-01T00:00:00.000Z",
          recurringWindows: windows, overrides: [],
        }).some(slot => slot.date === local.date && slot.startMinute === local.minute);
      }
    } catch { covers = false; }
    // An accepted booking keeps its lead even if the hours changed afterwards (the lead acknowledged it).
    const keptLead = options.acceptedBooking === true && row.participant_id === row.lead_id;
    const available = rostered && committed && (keptLead || isFounderEmail(row.approved_by) || covers);
    const team = teams.get(key) ?? { id: row.id, revision: row.revision, approvedBy: row.approved_by, campus: row.campus, leadId: row.lead_id, startsAt, participants: [] };
    team.participants.push({ id: row.participant_id, email: row.workspace_email, name: row.display_name, role: row.role, available, assignedLeadId: row.lead_interviewer_id });
    teams.set(key, team);
  }
  return [...teams.values()];
}

/**
 * A slot is unique on (lead_id, starts_at). Match the slot's campus when it
 * equals the caller's campus; otherwise accept the single team at that time
 * so a BU or BC applicant can book a lead opened to both campuses.
 */
export function teamForSlot(teams: InterviewTeam[], leadId: string, startsAt: string, campus?: string) {
  const matches = teams.filter(team => team.leadId === leadId && team.startsAt === startsAt);
  if (campus) {
    const exact = matches.find(team => team.campus === campus);
    if (exact) return exact;
  }
  return matches.length === 1 ? matches[0] : undefined;
}

/** Serialize a shadower's withdrawal against an in-flight booking. */
export async function lockInterviewTeamWeeks(db: TransactionSql, leadId: string, startsAt: string) {
  await db`SELECT w.interviewer_id FROM interview.interviewer_week w
    JOIN interview.schedule_participant p ON p.participant_id=w.interviewer_id
    JOIN interview.schedule_slot s ON s.id=p.slot_id
    WHERE s.lead_id=${leadId} AND s.starts_at=${startsAt}::timestamptz
      AND w.week_start=date_trunc('week',s.starts_at AT TIME ZONE 'America/New_York')::date
    ORDER BY w.interviewer_id FOR SHARE OF w`;
}

export async function interviewTeamDescription(db: Sql | TransactionSql, leadId: string, startsAt: string, campus: string): Promise<string | undefined> {
  const team=teamForSlot(await readInterviewTeams(db),leadId,startsAt,campus);
  return team ? team.participants.map(p => (p.role === "lead" ? "Interview lead: " : "Shadowing: ") + p.name).join("\n") : undefined;
}

/**
 * Founder-equivalent approval, or the slot lead approving their own interview on any campus.
 * Ryan Daves's approval is founder approval on both campuses, including older BC rows.
 */
export function isApprovedInterviewTeam(team: InterviewTeam): boolean {
  const approver = team.approvedBy?.toLowerCase() ?? "";
  if (!approver) return false;
  if (isFounderEmail(approver)) return true;
  return team.participants.some(person => person.role === "lead" && person.id === team.leadId &&
    person.email.toLowerCase() === approver);
}
