import type { Sql, TransactionSql } from "postgres";
import { interviewStaffDatabase } from "./interview-staff-db";
import { chapterAdminCampus } from "./interview-auth";
import { isFounderEmail } from "./interview-founder";
import { buildInterviewSlots, type WeeklyConfirmation, type WeeklyWindows } from "./interview-availability";
import { resolveStandingWindows } from "./interview-standing-hours";

export type Campus = "BU" | "BC";
export type TeamRole = "lead" | "shadow";
export type RosterInput = { name: string; email: string; campus: Campus; teamRole: TeamRole; leadEmail?: string | null };

const workspaceEmail = /^[a-z0-9._%+-]+@campus2care\.org$/;
/** Leads get bookable capacity; the founder can change it later. Shadowers never host alone. */
export const DEFAULT_LEAD_WEEKLY_CAPACITY = 10;

export class RosterError extends Error { constructor(public readonly code: string) { super(code); } }

/** Pure validation. Interviewers sign in with Google Workspace, so only campus2care.org addresses work. */
export function validateRosterInput(raw: unknown): RosterInput {
  if (!raw || typeof raw !== "object") throw new RosterError("invalid_interviewer");
  const v = raw as Record<string, unknown>;
  const email = typeof v.email === "string" ? v.email.trim().toLowerCase() : "";
  const name = typeof v.name === "string" ? v.name.trim().replace(/\s+/g, " ") : "";
  const leadEmail = typeof v.leadEmail === "string" && v.leadEmail.trim() ? v.leadEmail.trim().toLowerCase() : null;
  if (!workspaceEmail.test(email)) throw new RosterError("interviewer_email_must_be_campus2care_org");
  if (name.length < 2 || name.length > 80) throw new RosterError("invalid_interviewer_name");
  if (v.campus !== "BU" && v.campus !== "BC") throw new RosterError("invalid_campus");
  if (v.teamRole !== "lead" && v.teamRole !== "shadow") throw new RosterError("invalid_team_role");
  if (leadEmail && (!workspaceEmail.test(leadEmail) || leadEmail === email)) throw new RosterError("invalid_lead_email");
  if (v.teamRole === "lead" && leadEmail) throw new RosterError("leads_have_no_lead");
  return { name, email, campus: v.campus, teamRole: v.teamRole, leadEmail };
}

/** One person per line: "Name, email, lead|shadow[, lead email]". Campus comes from the selector. */
export function parseRosterLines(text: string, campus: Campus): RosterInput[] {
  const rows = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (rows.length > 50) throw new RosterError("too_many_interviewers");
  return rows.map((line, index) => {
    const [name, email, role, leadEmail] = line.split(/[,\t]/).map((part) => part.trim());
    try {
      return validateRosterInput({ name, email, campus,
        teamRole: (role ?? "").toLowerCase().startsWith("shadow") ? "shadow" : "lead", leadEmail });
    } catch (error) {
      throw new RosterError("line_" + (index + 1) + ":" + (error instanceof RosterError ? error.code : "invalid"));
    }
  });
}

export type RosterRow = {
  id: string; name: string; email: string; campuses: Campus[]; teamRole: TeamRole; active: boolean;
  weeklyCapacity: number; leadId: string | null; leadName: string | null; invitedAt: string | null;
  weekStatus: "not_submitted" | "confirmed" | "unavailable" | "pending";
  confirmedAt: string | null; approvalSource: "ea" | "founder" | null; slotCount: number;
};

/** Roster with each person's submission state for one week. */
export async function readRosterWeek(weekStart: string, campus: Campus | "ALL", db: Sql = interviewStaffDatabase()): Promise<RosterRow[]> {
  const rows = await db<{ id: string; display_name: string; workspace_email: string; allowed_campuses: Campus[];
    team_role: TeamRole; active: boolean; weekly_capacity_limit: number; lead_interviewer_id: string | null;
    lead_name: string | null; invited_at: Date | null; status: string | null; confirmed_at: Date | null;
    approval_source: "ea" | "founder" | null; effective_windows: WeeklyConfirmation["recurringWindows"] | null;
    date_overrides: WeeklyConfirmation["overrides"] | null; template_windows: WeeklyWindows[] | null }[]>`
    SELECT i.id, i.display_name, lower(i.workspace_email) AS workspace_email, i.allowed_campuses, i.team_role, i.active,
      i.weekly_capacity_limit, i.lead_interviewer_id, l.display_name AS lead_name, i.invited_at,
      w.status, w.confirmed_at, w.approval_source, w.effective_windows, w.date_overrides,
      t.recurring_windows AS template_windows
    FROM interview.interviewer i
    LEFT JOIN interview.interviewer l ON l.id = i.lead_interviewer_id
    LEFT JOIN interview.interviewer_week w ON w.interviewer_id = i.id AND w.week_start = ${weekStart}::date
    LEFT JOIN interview.interviewer_template t ON t.interviewer_id = i.id
    WHERE i.staff_access AND i.removed_at IS NULL
      AND (${campus} = 'ALL' OR ${campus} = ANY(i.allowed_campuses))
    ORDER BY i.allowed_campuses[1], i.team_role, i.display_name`;
  return rows.map((r) => {
    const status = r.status === "confirmed" || r.status === "unavailable" || r.status === "pending" ? r.status : "not_submitted";
    return { id: r.id, name: r.display_name, email: r.workspace_email, campuses: r.allowed_campuses, teamRole: r.team_role,
      active: r.active, weeklyCapacity: r.weekly_capacity_limit, leadId: r.lead_interviewer_id, leadName: r.lead_name,
      invitedAt: r.invited_at?.toISOString() ?? null, weekStatus: status as RosterRow["weekStatus"],
      confirmedAt: r.confirmed_at?.toISOString() ?? null, approvalSource: r.approval_source,
      slotCount: slotCount(r.workspace_email, weekStart, status, r.confirmed_at, r.effective_windows, r.date_overrides, r.template_windows) };
  });
}

/** 20-minute slots the person offered, using the same generator as booking. */
function slotCount(email: string, weekStart: string, status: string, confirmedAt: Date | null,
  windows: WeeklyConfirmation["recurringWindows"] | null, overrides: WeeklyConfirmation["overrides"] | null,
  template: WeeklyWindows[] | null): number {
  const resolved = resolveStandingWindows(weekStart, status === "not_submitted" ? null : {
    status: status as WeeklyConfirmation["status"], recurringWindows: windows, overrides,
    confirmedAt: confirmedAt?.toISOString() ?? null,
  }, template ? { recurringWindows: template } : null);
  if (resolved.source !== "week" && resolved.source !== "template") return 0;
  try {
    return buildInterviewSlots({ eaId: email, weekStart, status: "confirmed",
      confirmedAt: confirmedAt?.toISOString() ?? "2026-01-01T00:00:00.000Z",
      recurringWindows: resolved.windows, overrides: [] }).length;
  } catch { return 0; }
}

/**
 * Chapter-admin write scope: their own team only. Reads cover the whole chapter, but a chapter
 * admin may only add, change, remove or invite shadowers assigned to themselves, on their campus.
 * Another lead's team (even on the same campus) needs the founder; a broader rule would have to
 * be granted explicitly.
 */
export type ChapterScope = { campus: Campus; email: string; leadId: string };

/** Checked inside the write transaction, so a concurrent reassignment cannot slip past it. */
async function assertChapterTargets(tx: TransactionSql, emails: string[], chapter: ChapterScope) {
  for (const email of emails) {
    if (isFounderEmail(email) || email === chapter.email || chapterAdminCampus(email)) throw new RosterError("outside_chapter_scope");
  }
  const rows = await tx<{ email: string; allowed_campuses: Campus[]; lead_interviewer_id: string | null }[]>`
    SELECT lower(workspace_email) AS email, allowed_campuses, lead_interviewer_id FROM interview.interviewer
    WHERE lower(workspace_email) = ANY(${emails}::text[]) FOR UPDATE`;
  for (const row of rows) {
    // A shadow or lead may interview on both campuses. Chapter scope requires the
    // chapter campus and this lead, not an exclusive single-campus row.
    if (!row.allowed_campuses.includes(chapter.campus) || row.lead_interviewer_id !== chapter.leadId) {
      throw new RosterError("outside_chapter_scope");
    }
  }
}

/** Add or restore people. Existing availability, bookings and history are kept. */
export async function upsertRoster(people: RosterInput[], actor: string, db: Sql = interviewStaffDatabase(),
  chapter?: ChapterScope) {
  if (people.length < 1 || people.length > 50) throw new RosterError("too_many_interviewers");
  if (new Set(people.map((p) => p.email)).size !== people.length) throw new RosterError("duplicate_interviewer_email");
  // A chapter admin builds their own team: shadowers on their campus, assigned to themselves.
  if (chapter && people.some((p) => p.campus !== chapter.campus || p.teamRole !== "shadow" || p.leadEmail !== chapter.email)) {
    throw new RosterError("outside_chapter_scope");
  }
  return db.begin(async (tx) => {
    if (chapter) await assertChapterTargets(tx, people.map((p) => p.email), chapter);
    for (const p of people) {
      if (isFounderEmail(p.email) && p.teamRole !== "lead") throw new RosterError("founder_must_stay_lead");
      await tx`INSERT INTO interview.interviewer (workspace_email, display_name, active, allowed_campuses,
          weekly_capacity_limit, team_role, staff_access)
        VALUES (${p.email}, ${p.name}, ${p.teamRole === "lead"}, ${[p.campus]}::text[],
          ${p.teamRole === "lead" ? DEFAULT_LEAD_WEEKLY_CAPACITY : 0}, ${p.teamRole}, true)
        ON CONFLICT ((lower(workspace_email))) DO UPDATE SET display_name = EXCLUDED.display_name,
          allowed_campuses = EXCLUDED.allowed_campuses, team_role = EXCLUDED.team_role,
          active = EXCLUDED.active,
          weekly_capacity_limit = CASE WHEN EXCLUDED.team_role = 'lead'
            THEN GREATEST(interview.interviewer.weekly_capacity_limit, ${DEFAULT_LEAD_WEEKLY_CAPACITY}) ELSE 0 END,
          lead_interviewer_id = CASE WHEN EXCLUDED.team_role = 'lead' THEN NULL ELSE interview.interviewer.lead_interviewer_id END,
          staff_access = true, removed_at = NULL, updated_at = now()`;
    }
    for (const p of people.filter((x) => x.teamRole === "shadow")) {
      if (!p.leadEmail) {
        await tx`UPDATE interview.interviewer SET lead_interviewer_id = NULL WHERE lower(workspace_email) = ${p.email}`;
        continue;
      }
      const lead = await tx<{ id: string }[]>`SELECT id FROM interview.interviewer
        WHERE lower(workspace_email) = ${p.leadEmail} AND team_role = 'lead' AND staff_access AND removed_at IS NULL
          AND ${p.campus} = ANY(allowed_campuses)`;
      if (!lead[0]) throw new RosterError("lead_not_found_on_" + p.campus + ":" + p.leadEmail);
      await tx`UPDATE interview.interviewer SET lead_interviewer_id = ${lead[0].id} WHERE lower(workspace_email) = ${p.email}`;
    }
    await tx`INSERT INTO interview.audit_event (actor_ref, action, object_type, object_id, outcome, metadata)
      VALUES (${actor}, 'roster_upsert', 'interviewer', ${people.map((p) => p.email).join(",").slice(0, 500)}, 'saved',
        ${tx.json({ count: people.length, campuses: [...new Set(people.map((p) => p.campus))] })})`;
    return { saved: people.length };
  });
}

/** Removal revokes sign-in immediately; availability and interview history stay in Neon. */
export async function removeFromRoster(email: string, actor: string, db: Sql = interviewStaffDatabase(),
  chapter?: ChapterScope) {
  const normalized = email.trim().toLowerCase();
  if (isFounderEmail(normalized)) throw new RosterError("founder_cannot_be_removed");
  return db.begin(async (tx) => {
    if (chapter) {
      await assertChapterTargets(tx, [normalized], chapter);
      const present = await tx`SELECT 1 FROM interview.interviewer WHERE lower(workspace_email) = ${normalized}`;
      if (!present.length) throw new RosterError("interviewer_not_found");
    }
    const rows = await tx<{ id: string }[]>`UPDATE interview.interviewer SET staff_access = false, removed_at = now(),
        active = false, updated_at = now()
      WHERE lower(workspace_email) = ${normalized} AND removed_at IS NULL RETURNING id`;
    if (!rows[0]) throw new RosterError("interviewer_not_found");
    await tx`UPDATE interview.interviewer SET lead_interviewer_id = NULL WHERE lead_interviewer_id = ${rows[0].id}`;
    await tx`INSERT INTO interview.audit_event (actor_ref, action, object_type, object_id, outcome, metadata)
      VALUES (${actor}, 'roster_remove', 'interviewer', ${rows[0].id}, 'removed', ${tx.json({})})`;
    return { removed: true };
  });
}

export async function markRosterInvited(emails: string[], db: Sql = interviewStaffDatabase(), chapter?: ChapterScope) {
  const list = emails.map((e) => e.trim().toLowerCase()).filter((e) => workspaceEmail.test(e)).slice(0, 100);
  // A chapter admin's request only ever touches their own team on their own campus.
  const rows = chapter
    ? await db`UPDATE interview.interviewer SET invited_at = now()
      WHERE lower(workspace_email) = ANY(${list}::text[]) AND staff_access AND removed_at IS NULL
        AND ${chapter.campus} = ANY(allowed_campuses) AND lead_interviewer_id = ${chapter.leadId} RETURNING id`
    : await db`UPDATE interview.interviewer SET invited_at = now()
    WHERE lower(workspace_email) = ANY(${list}::text[]) AND staff_access AND removed_at IS NULL RETURNING id`;
  return { marked: rows.length };
}
