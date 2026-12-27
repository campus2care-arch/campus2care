import { BookingWarning, canPublishOwnSchedule } from "../../../../../lib/interview-self-schedule";
import { NextRequest, NextResponse } from "next/server";
import { interviewBaseOrigin, staffFromRequest } from "../../../../../lib/interview-auth";
import { chapterContext, chapterOf, isFounder } from "../../../../../lib/interview-access";
import {
  getTemplate, getWeek, saveTemplate, saveWeek,
  permittedWeek, staffStoreToken,
} from "../../../../../lib/interview-store";
import type { WeeklyConfirmation, WeeklyWindows, DateOverride } from "../../../../../lib/interview-availability";
import { blankStandingSave, confirmationToStore, resolveStandingWindows } from "../../../../../lib/interview-standing-hours";
import {
  getAuthoritativeInterviewWeek, saveAuthoritativeInterviewWeek,
  isPostgresInterviewWeeksEnabled, InterviewWeekConflict,
  getDbInterviewTemplate, saveDbInterviewTemplate,
} from "../../../../../lib/interview-week-db";
import { interviewStaffDatabase, productionStaffEnabled, rosterMember } from "../../../../../lib/interview-staff-db";
import { isWeekConfirmed } from "../../../../../lib/interview-weekly-confirmation";
import { needsCurrentWeekAcknowledgement } from "../../../../../lib/interview-week-choice";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function unavailable(error: string, status: number) {
  return NextResponse.json({ ok: false, error }, {
    status, headers: { "Cache-Control": "no-store" },
  });
}

/** Whose availability this request reads or writes. The founder may act for anyone on the
 * roster. A chapter admin may act only for shadowers on their own team (their chapter is one
 * of the shadower's campuses, assigned to them as lead); anyone else is refused rather than
 * silently swapped for themselves. In production the subject must be on the current roster. */
async function subjectFor(req: NextRequest, requested: string | null | undefined) {
  const staff = staffFromRequest(req);
  if (!staff) return { error: unavailable("login_required", 401) };
  const target = (requested ?? "").trim().toLowerCase();
  const other = target && target !== staff.email ? target : "";
  let email = staff.email;
  if (other && isFounder(staff)) email = other;
  else if (other && chapterOf(staff)) {
    if (!productionStaffEnabled()) return { error: unavailable("acting_for_others_requires_production_roster", 400) };
    const chapter = await chapterContext(staff, rosterMember);
    const member = chapter ? await rosterMember(other) : null;
    // One answer for every refusal, so roster membership of other teams cannot be probed.
    if (!chapter || !member || member.teamRole !== "shadow" || member.leadId !== chapter.leadId ||
        !member.campuses.includes(chapter.campus)) {
      return { error: unavailable("outside_chapter_scope", 403) };
    }
    email = other;
  }
  if (productionStaffEnabled()) {
    if (!(await rosterMember(email))) {
      return { error: unavailable(email === staff.email ? "not_on_interviewer_roster" : "interviewer_not_found", 403) };
    }
  } else {
    staffStoreToken();
    if (email !== staff.email) return { error: unavailable("acting_for_others_requires_production_roster", 400) };
  }
  return { staff, email, onBehalf: email !== staff.email };
}

export async function GET(req: NextRequest) {
  const week = req.nextUrl.searchParams.get("week") ?? "";
  try {
    const subject = await subjectFor(req, req.nextUrl.searchParams.get("as"));
    if ("error" in subject) return subject.error;
    if (!permittedWeek(week)) return unavailable("invalid_week", 400);
    const usingSql = isPostgresInterviewWeeksEnabled();
    const [template, confirmation] = await Promise.all([
      productionStaffEnabled() ? getDbInterviewTemplate(subject.email) : getTemplate(subject.email),
      usingSql ? getAuthoritativeInterviewWeek(subject.email, week) :
        getWeek(subject.email, week),
    ]);
    const resolved = resolveStandingWindows(week, confirmation.value ? {
      status: confirmation.value.status, recurringWindows: confirmation.value.recurringWindows,
      overrides: confirmation.value.overrides, confirmedAt: confirmation.value.confirmedAt,
    } : null, template.value);
    const templateUpdatedAt = "updatedAt" in template ? template.updatedAt : null;
    const weekUpdatedAt = "updatedAt" in confirmation ? confirmation.updatedAt ?? null : null;
    const savedAt = resolved.source === "none" ? null
      : resolved.source === "template" ? templateUpdatedAt : (weekUpdatedAt ?? templateUpdatedAt);
    const approvalSource = "approvalSource" in confirmation && confirmation.approvalSource === "founder" ? "founder" : "ea";
    return NextResponse.json({
      ok: true, email: subject.email, role: subject.staff.role, onBehalf: subject.onBehalf,
      week, template: template.value, templateRevision: template.revision, templateUpdatedAt,
      approvalSource,
      weekConfirmed: isWeekConfirmed(week, {
        status: confirmation.value?.status, confirmedAt: confirmation.value?.confirmedAt, approvalSource,
      }),
      confirmation: confirmation.value, confirmationRevision: confirmation.revision,
      standingWindows: resolved.windows, standingSource: resolved.source, savedAt,
      ...(usingSql ? { confirmationSource: "source" in confirmation ? confirmation.source : "postgres" } : {}),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return unavailable("interview_staff_unavailable", 503);
  }
}

export async function POST(req: NextRequest) {
  if (!staffFromRequest(req)) return unavailable("login_required", 401);
  try {
    const origin = interviewBaseOrigin(req);
    if (req.headers.get("origin") !== origin ||
        !req.headers.get("content-type")?.startsWith("application/json")) {
      return unavailable("invalid_request_origin", 403);
    }
    const raw = await req.text();
    if (raw.length > 20000) return unavailable("request_too_large", 413);
    const body = JSON.parse(raw) as {
      action?: string; weekStart?: string; revision?: string | null;
      recurringWindows?: WeeklyWindows[]; overrides?: DateOverride[];
      status?: "confirmed" | "unavailable"; asEmail?: string;
      acknowledgeCurrentWeek?: boolean; acknowledgedAppointments?: string[];
    };
    const subject = await subjectFor(req, body.asEmail);
    if ("error" in subject) return subject.error;
    if (body.revision !== null && typeof body.revision !== "string") {
      return unavailable("missing_revision", 400);
    }
    if (!Array.isArray(body.recurringWindows)) return unavailable("invalid_windows", 400);
    if (body.action === "template") {
      if (blankStandingSave({ mode: "template", recurringWindows: body.recurringWindows })) {
        return unavailable("empty_availability_windows", 400);
      }
      const revision = productionStaffEnabled()
        ? await saveDbInterviewTemplate(subject.email, body.recurringWindows, body.revision)
        : await saveTemplate(subject.email, body.recurringWindows, body.revision);
      return NextResponse.json({
        ok: true, revision, standingWindows: body.recurringWindows, standingSource: "template",
        savedAt: new Date().toISOString(),
      }, { headers: { "Cache-Control": "no-store" } });
    }
    if (body.action === "confirm" && body.weekStart &&
        permittedWeek(body.weekStart) &&
        (body.status === "confirmed" || body.status === "unavailable")) {
      // Enforce the extra current-week safeguard server-side so an older client
      // cannot replace active-week hours without explicitly acknowledging bookings.
      if (needsCurrentWeekAcknowledgement(body.weekStart) &&
          body.acknowledgeCurrentWeek !== true) {
        return unavailable("current_week_acknowledgement_required", 409);
      }
      if (blankStandingSave({
        mode: body.status, weekStart: body.weekStart, recurringWindows: body.recurringWindows,
        overrides: Array.isArray(body.overrides) ? body.overrides : [],
      })) {
        return unavailable("empty_availability_windows", 400);
      }
      const record: WeeklyConfirmation = confirmationToStore({
        eaId: subject.email,
        weekStart: body.weekStart,
        status: body.status,
        confirmedAt: new Date().toISOString(),
        recurringWindows: body.recurringWindows,
        overrides: Array.isArray(body.overrides) ? body.overrides : [],
      });
      if (isPostgresInterviewWeeksEnabled()) {
        const saved = await saveAuthoritativeInterviewWeek(
          subject.email, body.weekStart, record, body.revision,
          { allowRyanFounderWeekEdit: canPublishOwnSchedule(subject.staff.email, subject.staff.role, subject.onBehalf),
            acknowledgedAppointments: body.acknowledgedAppointments },
        );
        if (subject.onBehalf) {
          const sql = interviewStaffDatabase();
          await sql`INSERT INTO interview.audit_event
            (actor_ref, action, object_type, object_id, outcome, metadata)
            VALUES (${subject.staff.email}, ${isFounder(subject.staff) ? 'founder_edit_availability' : 'chapter_admin_edit_availability'}, 'interviewer_week',
              ${subject.email + ":" + body.weekStart}, ${body.status}, ${sql.json({ revision: saved.revision })})`;
        }
        return NextResponse.json({
          ok: true, revision: saved.revision, confirmation: record,
          confirmationSource: "postgres",
          standingWindows: record.status === "unavailable" ? [] : record.recurringWindows,
          standingSource: record.status === "unavailable" ? "unavailable" : "week",
          savedAt: record.confirmedAt,
          conflictedBookings: saved.conflictedBookings, publication: saved.publication,
        }, { headers: { "Cache-Control": "no-store" } });
      }
      const revision = await saveWeek(subject.email, body.weekStart, record, body.revision);
      return NextResponse.json({
        ok: true, revision, confirmation: record,
      }, { headers: { "Cache-Control": "no-store" } });
    }
    return unavailable("invalid_action", 400);
  } catch (error) {
    if (error instanceof BookingWarning) return NextResponse.json({ok:false,error:error.message,appointments:error.appointments},
      {status:409,headers:{"Cache-Control":"no-store"}});
    if (error instanceof Error && error.message === "empty_availability_windows") {
      return unavailable("empty_availability_windows", 400);
    }
    if (error instanceof Error && error.message === "founder_managed_week") return unavailable("founder_managed_week", 409);
    if (error instanceof InterviewWeekConflict) {
      return unavailable("availability_modified_elsewhere", 409);
    }
    if (error instanceof SyntaxError || error instanceof TypeError ||
        (error instanceof Error && /^(invalid_|missing_|duplicate_|overlapping_|override_)/.test(error.message))) {
      return unavailable("invalid_availability", 400);
    }
    if (error instanceof Error && /Precondition|already exists|exists|conflict/i.test(error.message)) {
      return unavailable("availability_modified_elsewhere", 409);
    }
    return unavailable("availability_save_unavailable", 503);
  }
}
