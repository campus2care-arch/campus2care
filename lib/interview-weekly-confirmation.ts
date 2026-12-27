import type { WeeklyWindows } from "./interview-availability";
import { projectWeek, weekdaysHaveHours, type StoredStandingWeek } from "./interview-standing-hours";
import { easternLocalToInstant } from "./interview-timezone";

/**
 * Founder policy, December 22, 2026: saved hours are a reusable template, never a
 * promise to interview. Each week needs its own confirmation. Staff are asked on
 * Wednesday at 3 PM and Thursday at 9 AM, and the deadline is Thursday at 5 PM Eastern.
 */
export const CONFIRMATION_CUTOFF_MINUTE = 17 * 60;

export type WeekAnswer = {
  status: string | null | undefined;
  confirmedAt: Date | string | null | undefined;
  approvalSource?: string | null;
};

function shiftDate(date: string, days: number): string {
  const value = new Date(date + "T00:00:00Z");
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** A confirmation counts from the Monday before the interview week. */
export function confirmationOpensAt(weekStart: string): Date {
  return easternLocalToInstant(shiftDate(weekStart, -7), 0);
}

/** Thursday 5 PM Eastern before the interview week. */
export function confirmationCutoffAt(weekStart: string): Date {
  return easternLocalToInstant(shiftDate(weekStart, -4), CONFIRMATION_CUTOFF_MINUTE);
}

/**
 * True only for a confirmation made for this exact week. Rows that an older release
 * copied forward from a previous week are too early to count. A founder-approved week
 * is itself the confirmation.
 */
export function isWeekConfirmed(weekStart: string, answer: WeekAnswer): boolean {
  if (answer.status !== "confirmed" || !answer.confirmedAt) return false;
  if (answer.approvalSource === "founder") return true;
  return new Date(answer.confirmedAt).getTime() >= confirmationOpensAt(weekStart).getTime();
}

/** Staff who still owe an answer. "No interviews this week" is an answer at any time. */
export function owesWeekAnswer(weekStart: string, answer: WeekAnswer): boolean {
  return answer.status !== "unavailable" && !isWeekConfirmed(weekStart, answer);
}

/** Hours that may be offered for new bookings, or null when the week is not confirmed. */
export function confirmedWindows(
  weekStart: string, week: StoredStandingWeek & { approvalSource?: string | null },
): WeeklyWindows[] | null {
  if (!isWeekConfirmed(weekStart, week)) return null;
  const windows = projectWeek(weekStart, week.recurringWindows, week.overrides);
  return weekdaysHaveHours(windows) ? windows : null;
}

/**
 * The same rule for SQL that counts or lists slots. Aliases: `s` is schedule_slot.
 * Contains no caller input. lib/interview-production-public.ts repeats it inline
 * because a tagged query cannot splice text; a test keeps the two identical.
 */
export const slotWeekConfirmedSql =
  "EXISTS (SELECT 1 FROM interview.interviewer_week w WHERE w.interviewer_id=s.lead_id " +
  "AND w.week_start=date_trunc('week',s.starts_at AT TIME ZONE 'America/New_York')::date " +
  "AND w.status='confirmed' AND (w.approval_source='founder' " +
  "OR w.confirmed_at>=((w.week_start-7)::timestamp AT TIME ZONE 'America/New_York')))";
