import { boundedAbortSignal } from "./interview-abort-timeout";
import { googleProviderAccessToken } from "./interview-google-provider-auth";
import { hasRequiredInterviewTeam } from "./interview-teams";

import { createHash } from "node:crypto";
import { productionCanaryConfig, assertProductionCanaryIdentity } from "./interview-production-canary";
import {
  assertCampusPipelineParent, confirmedInterviewNotionProperties,
  evaluateInitialInterviewEligibility, canceledInterviewNotionProperties,
  missedInterviewRebookState, type Campus,
} from "./interview-notion-contract";
import { renderInterviewMessage, safeApplicantFirstName } from "./interview-email";

import { productionRealEnabled, productionRealConfig, assertProductionBookingIdentity } from "./interview-production-launch";

// Production-real mode is a separate explicit release. Canary-only routes
// retain their original canary guards and cannot be widened by this adapter.
const productionServiceConfig = () => productionRealEnabled()
  ? productionRealConfig() : productionCanaryConfig();
const requireProductionIdentity = (...args: Parameters<typeof assertProductionCanaryIdentity>) =>
  productionRealEnabled()
    ? assertProductionBookingIdentity(args[0],args[1],args[2])
    : assertProductionCanaryIdentity(...args);


export class ProductionProviderError extends Error {
  constructor(
    public readonly code: string,
    public readonly disposition: "retry" | "reconcile_required" | "failed",
    public readonly httpStatus: number | null = null,
  ) {
    super(code);
    this.name = "ProductionProviderError";
  }
}
export type ProductionCalendarEvent = {
  id: string; meetUrl: string | null; status: string;
  conferenceStatus?: string | null; invitesSent?: boolean;
};
type Transport = typeof fetch;
const CALENDAR = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const uuid = (v: string) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v);
const normalize = (v: string) => v.toLowerCase().replaceAll("-", "");
const safeEmail = (v: string) => /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(v);
const digest = (v: string) => createHash("sha256").update(v).digest("hex");

async function send(transport: Transport, url: string, init: RequestInit): Promise<Response> {
  try {
    return await transport(url, { ...init, cache: "no-store", signal: boundedAbortSignal(10000) });
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    console.error("production_provider_outcome_unknown", { name });
    throw new ProductionProviderError("production_provider_outcome_unknown", "reconcile_required");
  }
}
async function json(response: Response): Promise<Record<string, unknown>> {
  try {
    const body = await response.json();
    if (!body || typeof body !== "object") throw Error("invalid");
    return body as Record<string, unknown>;
  } catch { throw new ProductionProviderError("production_provider_response_invalid", "reconcile_required"); }
}

/** OAuth grants belong to the organization-owned provider accounts, not the staff sign-in. */
export async function productionGoogleAccessToken(
  provider: "calendar" | "gmail", transport: Transport = fetch,
): Promise<string> {
  productionServiceConfig();
  const refresh = provider === "calendar"
    ? process.env["INTERVIEW_PRODUCTION_CALENDAR_REFRESH_TOKEN"]
    : process.env["INTERVIEW_PRODUCTION_GMAIL_REFRESH_TOKEN"];
  const clientId = process.env["INTERVIEW_GOOGLE_CLIENT_ID"] ?? "";
  const secret = process.env["INTERVIEW_GOOGLE_CLIENT_SECRET"] ?? "";
  if (!refresh) return googleProviderAccessToken(provider, transport);
  if (refresh.length < 20 || clientId.length < 10 || secret.length < 10) {
    throw new ProductionProviderError("production_google_oauth_not_configured", "failed");
  }
  const result = await send(transport, "https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId, client_secret: secret, refresh_token: refresh, grant_type: "refresh_token",
    }),
  });
  if (!result.ok) throw new ProductionProviderError("production_google_oauth_unavailable", "retry", result.status);
  const payload = await json(result);
  const token = payload.access_token;
  if (typeof token !== "string" || token.length < 20) {
    throw new ProductionProviderError("production_google_oauth_invalid", "failed");
  }
  const identityResult = await send(transport, "https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: "Bearer " + token },
  });
  if (!identityResult.ok) throw new ProductionProviderError("production_google_identity_unavailable", "retry", identityResult.status);
  const account = await json(identityResult);
  const expected = provider === "calendar" ? "interviews@campus2care.org" : "contact@campus2care.org";
  if (account.email !== expected || account.email_verified !== true) {
    throw new ProductionProviderError("production_google_wrong_account", "failed");
  }
  return token;
}

export function productionCalendarEventId(operationKey: string): string {
  if (!/^interview-calendar:(?:create|reschedule):[0-9a-f-]{36}$/i.test(operationKey)) {
    throw new ProductionProviderError("production_calendar_invalid_operation", "failed");
  }
  return "c2c" + digest(operationKey);
}
function parsedCalendarEvent(value: Record<string, unknown>, operationKey: string): ProductionCalendarEvent {
  const expectedId = productionCalendarEventId(operationKey);
  const fields = value.extendedProperties as { private?: Record<string, unknown> } | undefined;
  if (value.id !== expectedId || !["confirmed", "cancelled"].includes(String(value.status)) ||
      fields?.private?.c2cOperationKey !== operationKey) {
    throw new ProductionProviderError("production_calendar_event_mismatch", "reconcile_required");
  }
  const data = value.conferenceData as {
    entryPoints?: Array<{entryPointType?: string; uri?: string}>;
    createRequest?: { status?: string };
  } | undefined;
  const url = data?.entryPoints?.find(x => x.entryPointType === "video")?.uri ?? null;
  if (url && !/^https:\/\/meet\.google\.com\/[a-z0-9-]+$/i.test(url)) {
    throw new ProductionProviderError("production_calendar_invalid_meet", "reconcile_required");
  }
  const conferenceStatus = data?.createRequest?.status ?? null;
  const invitesSent = fields?.private?.c2cInvitesSent === "true";
  return { id: expectedId, status: String(value.status), meetUrl: url, conferenceStatus, invitesSent };
}
export type ProductionCalendarInput = {
  operationKey: string; reservationId: string; campus: Campus; pageId: string;
  rescheduleId?: string;
  applicantEmail: string; participants: Array<{email: string; role: "lead" | "shadow"}>;
  startsAt: string; endsAt: string;
};

/** GET-before-POST with deterministic event ID: retries cannot create two meetings. */
export async function createOrReadProductionInterviewEvent(
  input: ProductionCalendarInput, transport: Transport = fetch,
): Promise<ProductionCalendarEvent> {
  productionServiceConfig();
  requireProductionIdentity(input.campus, input.applicantEmail, input.pageId);
  // Calendar's sendUpdates=all notifies real staff attendees; require separate approval.
  if (process.env["INTERVIEW_PRODUCTION_CALENDAR_INVITES_APPROVED"] !== "true") {
    throw new ProductionProviderError("production_staff_invitations_not_approved", "failed");
  }
  const start = Date.parse(input.startsAt), end = Date.parse(input.endsAt);
  const expectedKey = input.rescheduleId && uuid(input.rescheduleId)
    ? "interview-calendar:reschedule:" + input.rescheduleId : "interview-calendar:create:" + input.reservationId;
  if (!uuid(input.reservationId) || input.operationKey !== expectedKey ||
      !Number.isFinite(start) || !Number.isFinite(end) || end - start !== 20 * 60000 ||
      new Date(start).toISOString() !== input.startsAt || new Date(end).toISOString() !== input.endsAt ||
      input.participants.length < 1 || input.participants.length > 12 ||
      !hasRequiredInterviewTeam(input.campus,input.participants) ||
      input.participants.some(p => !/^[a-z0-9._%+-]+@campus2care\.org$/i.test(p.email))) {
    throw new ProductionProviderError("production_calendar_invalid_input", "failed");
  }
  const attendees = [...new Set([...input.participants.map(x => x.email.toLowerCase()), input.applicantEmail])];
  if (attendees.length !== input.participants.length + 1) {
    throw new ProductionProviderError("production_calendar_duplicate_attendee", "failed");
  }
  const token = await productionGoogleAccessToken("calendar", transport);
  const id = productionCalendarEventId(input.operationKey);
  const auth = { Authorization: "Bearer " + token };
  const ready = (event: ProductionCalendarEvent) => finishCalendarEvent(transport, auth, input.operationKey, event);
  const existing = await send(transport, CALENDAR + "/" + encodeURIComponent(id), { headers: auth });
  if (existing.ok) return ready(parsedCalendarEvent(await json(existing), input.operationKey));
  if (existing.status !== 404) {
    throw new ProductionProviderError("production_calendar_lookup_failed", "reconcile_required");
  }
  // Do not email attendees until the Meet link exists. sendUpdates=all on the
  // insert races conference creation and delivers an invite with no link.
  const response = await send(transport, CALENDAR + "?conferenceDataVersion=1&sendUpdates=none", {
    method: "POST", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({
      id, summary: "Campus2Care Volunteer Interview",
      description: "Campus2Care volunteer interview. Please join using the unique Google Meet link in this invitation.",
      visibility: "private", guestsCanInviteOthers: false, guestsCanModify: false,
      attendees: attendees.map(email => ({ email, responseStatus: "needsAction" })),
      start: { dateTime: input.startsAt, timeZone: "America/New_York" },
      end: { dateTime: input.endsAt, timeZone: "America/New_York" },
      extendedProperties: { private: { c2cOperationKey: input.operationKey, c2cReservationId: input.reservationId } },
      conferenceData: { createRequest: {
        requestId: digest("meet:" + input.operationKey).slice(0, 40),
        conferenceSolutionKey: { type: "hangoutsMeet" },
      } },
    }),
  });
  if (response.status === 409) {
    const raced = await send(transport, CALENDAR + "/" + encodeURIComponent(id), { headers: auth });
    if (!raced.ok) throw new ProductionProviderError("production_calendar_conflict_unresolved", "reconcile_required");
    return ready(parsedCalendarEvent(await json(raced), input.operationKey));
  }
  if (!response.ok) throw new ProductionProviderError("production_calendar_create_unknown", "reconcile_required");
  return ready(parsedCalendarEvent(await json(response), input.operationKey));
}

const transientCalendarStatus = (status: number) =>
  status === 409 || status === 412 || status === 429 || status >= 500;
let calendarSettleMs = 1500;
/** Test hook: lets unit tests skip the real settle delay. */
export function setCalendarSettleDelayForTests(ms: number) { calendarSettleMs = Math.max(0, ms); }
const calendarSettleDelay = () => new Promise<void>(resolve => setTimeout(resolve, calendarSettleMs));

/** Email the event only after a Meet link exists. A failed conference is re-requested. */
async function finishCalendarEvent(
  transport: Transport, auth: { Authorization: string }, operationKey: string, event: ProductionCalendarEvent,
): Promise<ProductionCalendarEvent> {
  if (event.status !== "confirmed") return event;
  if (!event.meetUrl && event.conferenceStatus !== "pending") {
    const repaired = await send(transport, CALENDAR + "/" + encodeURIComponent(event.id) + "?conferenceDataVersion=1&sendUpdates=none", {
      method: "PATCH", headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ conferenceData: { createRequest: {
        requestId: digest("meet-repair:" + operationKey).slice(0, 40),
        conferenceSolutionKey: { type: "hangoutsMeet" },
      } } }),
    });
    if (!repaired.ok) throw new ProductionProviderError("production_calendar_meet_repair_unknown", "retry");
    const next = parsedCalendarEvent(await json(repaired), operationKey);
    if (!next.meetUrl) return next;
    event = next;
  }
  if (!event.meetUrl || event.invitesSent) return event;
  const notify = () => send(transport, CALENDAR + "/" + encodeURIComponent(event.id) + "?conferenceDataVersion=1&sendUpdates=all", {
    method: "PATCH", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ extendedProperties: { private: {
      c2cOperationKey: operationKey, c2cInvitesSent: "true",
    } } }),
  });
  let notified = await notify();
  // Google often rejects a PATCH issued right after the insert (409/412/429/5xx)
  // while the new event and its conference settle. Retry once in-process so the
  // applicant is not left on "being processed" until the next scheduler run.
  if (!notified.ok && transientCalendarStatus(notified.status)) {
    await calendarSettleDelay();
    notified = await notify();
  }
  if (!notified.ok) {
    console.error("production_calendar_invite_failed", { httpStatus: notified.status });
    // The event and its Meet link already exist. A failed attendee notification
    // must not block confirmation: the Campus2Care email carries the Meet link.
    // Return without another Google call so a rejected PATCH cannot send a second invite.
    if (event.meetUrl) return event;
    throw new ProductionProviderError("production_calendar_invite_unknown", "retry", notified.status);
  }
  const sent = parsedCalendarEvent(await json(notified), operationKey);
  return sent.meetUrl ? sent : { ...event, invitesSent: true };
}

export type ProductionNotionWrite = {
  campus: Campus; pageId: string; applicantEmail: string; reservationId: string;
  startsAt: string; interviewerEmail: string; meetUrl: string;
  previous?: { startsAt: string; interviewerEmail: string; meetUrl: string };
};

/** Idempotent interview-field-only update. Any differing booking is quarantined. */
export type NotionSyncResult = {
  status: "written" | "already_synced";
  applicantFirstName: string | null;
};
export async function syncProductionInterviewNotion(
  input: ProductionNotionWrite, transport: Transport = fetch,
): Promise<NotionSyncResult> {
  productionServiceConfig();
  requireProductionIdentity(input.campus, input.applicantEmail, input.pageId);
  const token = process.env["INTERVIEW_NOTION_LIVE_TOKEN"] ?? "";
  if (token.length < 20) throw new ProductionProviderError("production_notion_oauth_missing", "failed");
  const api = "https://api.notion.com/v1/pages/" + normalize(input.pageId);
  const headers = {
    Authorization: "Bearer " + token, "Notion-Version": "2022-06-28",
    "Content-Type": "application/json",
  };
  const lookup = await send(transport, api, { headers });
  if (!lookup.ok) {
    throw new ProductionProviderError("production_notion_lookup_unavailable", lookup.status === 429 ? "retry" : "reconcile_required");
  }
  const page = await json(lookup);
  const parent = page.parent as { database_id?: unknown; type?: unknown } | undefined;
  const properties = page.properties as Record<string, {email?: string; rich_text?: Array<{plain_text?: string}>; url?: string; date?: {start?: string}; select?: {name?: string}; title?: Array<{plain_text?: string}>}> | undefined;
  if (normalize(String(page.id ?? "")) !== normalize(input.pageId) || page.archived || page.in_trash ||
      parent?.type !== "database_id" || !parent.database_id || !properties ||
      properties.Email?.email?.toLowerCase() !== input.applicantEmail.toLowerCase()) {
    throw new ProductionProviderError("production_notion_identity_mismatch", "failed");
  }
  try { assertCampusPipelineParent(input.campus, String(parent.database_id)); }
  catch { throw new ProductionProviderError("production_notion_campus_mismatch", "failed"); }
  const applicantFirstName = safeApplicantFirstName(
    (properties.Volunteer?.title ?? []).map(part => part.plain_text ?? "").join(" "),
  );
  const existing = properties["Scheduling Reservation ID"]?.rich_text?.map(x => x.plain_text ?? "").join("") ?? "";
  const pageState = {
    email: input.applicantEmail,
    stage: properties.Stage?.select?.name ?? null,
    nextStep: properties["Next Step"]?.select?.name ?? null,
    interviewStatus: properties["Interview Status"]?.select?.name ?? null,
    workflowStatus: properties["Workflow Status"]?.select?.name ?? null,
  };
  const missed = missedInterviewRebookState(pageState);
  // Rebooking a missed interview replaces the stale reservation id. Any other id is a conflict.
  if (existing && existing !== input.reservationId && !missed) {
    throw new ProductionProviderError("production_notion_other_booking", "reconcile_required");
  }
  if (existing === input.reservationId) {
    const scheduled = properties["Interview Status"]?.select?.name === "Scheduled";
    const currentInterviewer = properties["Interviewed By"]?.rich_text?.map(x=>x.plain_text??"").join("")??"";
    const dateMatches = (value: string) => Date.parse(properties["Interview Date"]?.date?.start??"") === Date.parse(value);
    if (scheduled && properties["Google Meet URL"]?.url === input.meetUrl && dateMatches(input.startsAt) && currentInterviewer === input.interviewerEmail) {
      return {status:"already_synced", applicantFirstName};
    }
    if (!input.previous || !scheduled || properties["Google Meet URL"]?.url !== input.previous.meetUrl ||
        !dateMatches(input.previous.startsAt) || currentInterviewer !== input.previous.interviewerEmail ||
        properties.Stage?.select?.name !== "Needs Interview" || properties["Next Step"]?.select?.name !== "Schedule interview" ||
        properties["Workflow Status"]?.select?.name !== (input.campus === "BU" ? "Interview Scheduled" : "Application Received")) {
      throw new ProductionProviderError("production_notion_partial_update", "reconcile_required");
    }
  }
  if (!existing && !missed && properties["Interview Status"]?.select?.name !== "Not Scheduled") {
    throw new ProductionProviderError("production_notion_status_changed", "reconcile_required");
  }
  // A previously eligible applicant can withdraw before the Notion write.
  const decision = evaluateInitialInterviewEligibility(input.campus, pageState);
  if ((!existing || missed) && !decision.eligible) {
    throw new ProductionProviderError("production_notion_eligibility_changed", "reconcile_required");
  }
  const patch = confirmedInterviewNotionProperties({
    campus: input.campus, utcStart: input.startsAt, reservationId: input.reservationId,
    interviewerEmail: input.interviewerEmail, meetUrl: input.meetUrl,
  });
  const updated = await send(transport, api, {
    method: "PATCH", headers, body: JSON.stringify({properties:patch}),
  });
  if (!updated.ok) {
    throw new ProductionProviderError("production_notion_write_unknown", "reconcile_required");
  }
  return {status:"written", applicantFirstName};
}

export type ProductionGmailInput = {
  operationKey: string; campus: Campus; pageId: string; email: string; reservationId: string;
  startsAt: string; meetUrl: string; kind?: "confirmation" | "cancellation" | "appointment_reminder";
  rescheduleId?: string; managementLink?: string;
  staffId?: string; recipientRole?: "lead" | "shadow"; applicantEmail?: string;
};
/** Gmail has no application-level send idempotency token: ambiguous sends are quarantined. */
export async function sendProductionInterviewConfirmation(
  input: ProductionGmailInput, transport: Transport = fetch,
): Promise<string> {
  productionServiceConfig();
  requireProductionIdentity(input.campus, input.staffId ? input.applicantEmail ?? "" : input.email, input.pageId);
  const kind = input.kind ?? "confirmation";
  const expectedKey = kind === "appointment_reminder" && input.staffId
    ? "interview-staff-reminder:" + input.reservationId + ":" + input.staffId + ":" + Date.parse(input.startsAt)
    : kind === "appointment_reminder"
      ? "interview-reminder:" + input.reservationId + ":" + Date.parse(input.startsAt)
    : kind === "confirmation" && input.rescheduleId && uuid(input.rescheduleId)
      ? "interview-mail:reschedule:" + input.rescheduleId : "interview-mail:" + kind + ":" + input.reservationId;
  if (!uuid(input.reservationId) || !["confirmation", "cancellation", "appointment_reminder"].includes(kind) || input.operationKey !== expectedKey ||
      !safeEmail(input.email) || (input.recipientRole && !input.staffId) ||
      (input.staffId && kind!=="appointment_reminder") || (input.staffId && (
        !uuid(input.staffId) || !["lead", "shadow"].includes(input.recipientRole ?? "") ||
        !safeEmail(input.applicantEmail ?? "") ||
        !/^[a-z0-9._%+-]+@campus2care\.org$/i.test(input.email) ||
        input.applicantEmail?.toLowerCase() === input.email.toLowerCase()
      ))) {
    throw new ProductionProviderError("production_gmail_invalid_message", "failed");
  }
  const view = renderInterviewMessage({
    operationKey: input.operationKey, recipient: input.email, campus: input.campus,
    kind, startsAt: input.startsAt, meetUrl: input.meetUrl,
    link:input.staffId?undefined:input.managementLink,
    appointmentRole:input.recipientRole, applicantEmail:input.applicantEmail,
  });
  const token = await productionGoogleAccessToken("gmail", transport);
  const hash = digest(input.operationKey);
  const boundary = "c2c_" + hash;
  const mime = [
    "From: Campus2Care <contact@campus2care.org>", "To: " + input.email,
    "Reply-To: contact@campus2care.org", "Subject: " + view.subject,
    "Message-ID: <" + hash + "@campus2care.org>", "MIME-Version: 1.0",
    'Content-Type: multipart/alternative; boundary="' + boundary + '"',
    "", "--" + boundary, 'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64", "", Buffer.from(view.text).toString("base64"),
    "--" + boundary, 'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64", "", Buffer.from(view.html).toString("base64"),
    "--" + boundary + "--", "",
  ].join("\r\n");
  const response = await send(transport, "https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({raw: Buffer.from(mime).toString("base64url")}),
  });
  if (!response.ok) throw new ProductionProviderError("production_gmail_send_unknown", "reconcile_required");
  const result = await json(response);
  if (typeof result.id !== "string" || !result.id || result.id.length > 200) {
    throw new ProductionProviderError("production_gmail_acceptance_unknown", "reconcile_required");
  }
  return result.id;
}

/** Verify ownership before deleting; repeated cancellation never touches another event. */
export async function cancelProductionInterviewEvent(input: {
  campus: Campus; pageId: string; applicantEmail: string; operationKey: string;
}, transport: Transport = fetch): Promise<void> {
  productionServiceConfig();
  requireProductionIdentity(input.campus, input.applicantEmail, input.pageId);
  if (process.env["INTERVIEW_PRODUCTION_CALENDAR_INVITES_APPROVED"] !== "true") {
    throw new ProductionProviderError("production_calendar_invites_not_approved", "failed");
  }
  const id = productionCalendarEventId(input.operationKey);
  const headers = { Authorization: "Bearer " + await productionGoogleAccessToken("calendar", transport) };
  const url = CALENDAR + "/" + encodeURIComponent(id);
  const existing = await send(transport, url, { headers });
  if ([404, 410].includes(existing.status)) return;
  if (!existing.ok) throw new ProductionProviderError("production_calendar_cancel_lookup_failed", "retry");
  const stored = await json(existing);
  if (stored.id === id && stored.status === "cancelled") return;
  const event = parsedCalendarEvent(stored, input.operationKey);
  if (event.status === "cancelled") return;
  const response = await send(transport, url + "?sendUpdates=all", { method: "DELETE", headers });
  if (!response.ok && ![404, 410].includes(response.status)) {
    throw new ProductionProviderError("production_calendar_cancel_unknown", "reconcile_required");
  }
}

/** Clear only the exact canary booking after Calendar cancellation has succeeded. */
export async function clearProductionInterviewNotion(input: {
  campus: Campus; pageId: string; applicantEmail: string; reservationId: string;
}, transport: Transport = fetch): Promise<void> {
  productionServiceConfig();
  requireProductionIdentity(input.campus, input.applicantEmail, input.pageId);
  if (!uuid(input.reservationId)) throw new ProductionProviderError("production_notion_invalid_reservation", "failed");
  const token = process.env["INTERVIEW_NOTION_LIVE_TOKEN"] ?? "";
  if (token.length < 20) throw new ProductionProviderError("production_notion_oauth_missing", "failed");
  const url = "https://api.notion.com/v1/pages/" + normalize(input.pageId);
  const headers = { Authorization: "Bearer " + token, "Notion-Version": "2022-06-28", "Content-Type": "application/json" };
  const response = await send(transport, url, { headers });
  if (!response.ok) throw new ProductionProviderError("production_notion_lookup_unavailable", "retry");
  const page = await json(response);
  const parent = page.parent as {type?: string; database_id?: string} | undefined;
  const fields = page.properties as Record<string, {email?: string; rich_text?: {plain_text?: string}[]; select?: {name?: string}; date?: unknown; url?: unknown}> | undefined;
  if (normalize(String(page.id ?? "")) !== normalize(input.pageId) || page.archived || page.in_trash ||
      parent?.type !== "database_id" || !fields || fields.Email?.email?.toLowerCase() !== input.applicantEmail.toLowerCase()) {
    throw new ProductionProviderError("production_notion_identity_mismatch", "failed");
  }
  try { assertCampusPipelineParent(input.campus, parent.database_id ?? ""); }
  catch { throw new ProductionProviderError("production_notion_campus_mismatch", "failed"); }
  const reservation = fields["Scheduling Reservation ID"]?.rich_text?.map(x => x.plain_text ?? "").join("") ?? "";
  if (!reservation && fields["Interview Status"]?.select?.name === "Not Scheduled" &&
      fields["Interview Date"]?.date === null && fields["Google Meet URL"]?.url === null) return;
  if (reservation !== input.reservationId || fields["Interview Status"]?.select?.name !== "Scheduled" ||
      fields.Stage?.select?.name !== "Needs Interview" || fields["Next Step"]?.select?.name !== "Schedule interview" ||
      fields["Workflow Status"]?.select?.name !== (input.campus === "BU" ? "Interview Scheduled" : "Application Received")) {
    throw new ProductionProviderError("production_notion_cancellation_conflict", "reconcile_required");
  }
  const updated = await send(transport, url, { method: "PATCH", headers,
    body: JSON.stringify({properties: canceledInterviewNotionProperties(input.campus)}) });
  if (!updated.ok) throw new ProductionProviderError("production_notion_cancel_unknown", "reconcile_required");
}
