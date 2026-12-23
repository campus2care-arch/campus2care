import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadInterviewModule } from "./interview-test-loader.mjs";

const rule = loadInterviewModule("interview-weekly-confirmation");
const teams = loadInterviewModule("interview-teams");
const WEEK = "2026-12-28";
const SLOT = new Date("2026-12-29T15:00:00Z"); // Tuesday 10:00 AM Eastern
const HOURS = [{ weekday: 1, windows: [{ startMinute: 600, endMinute: 620 }] }];
const inWindow = new Date("2026-12-23T20:30:00Z");
const copied = new Date("2026-12-09T20:30:00Z");

const person = (fields = {}) => ({
  id: "slot", revision: "1", approved_by: "lead@campus2care.org", campus: "BU", lead_id: "lead", starts_at: SLOT,
  participant_id: "lead", lead_interviewer_id: null, workspace_email: "lead@campus2care.org", display_name: "Lead",
  role: "lead", removed_at: null, staff_access: true, status: "confirmed", confirmed_at: inWindow, approval_source: "ea",
  effective_windows: HOURS, date_overrides: [], template_windows: HOURS, ...fields,
});
const read = async (rows, options) => (await teams.readInterviewTeams(async () => rows, options))[0];
const offered = async (rows, options) => teams.bookableInterviewParticipants(await read(rows, options));

test("the confirmation window opens Monday and the deadline is Thursday 5 PM Eastern", () => {
  assert.equal(rule.confirmationOpensAt(WEEK).toISOString(), "2026-12-21T05:00:00.000Z");
  assert.equal(rule.confirmationCutoffAt(WEEK).toISOString(), "2026-12-24T22:00:00.000Z");
  assert.equal(rule.confirmationCutoffAt("2026-11-02").toISOString(), "2026-10-29T21:00:00.000Z");
});

test("only an answer for this exact week counts", () => {
  const answer = (status, confirmedAt, approvalSource = "ea") => ({ status, confirmedAt, approvalSource });
  assert.equal(rule.isWeekConfirmed(WEEK, answer("confirmed", inWindow)), true);
  assert.equal(rule.isWeekConfirmed(WEEK, answer("confirmed", copied)), false);
  assert.equal(rule.isWeekConfirmed(WEEK, answer("confirmed", copied, "founder")), true);
  assert.equal(rule.isWeekConfirmed(WEEK, answer("pending", null)), false);
  assert.equal(rule.isWeekConfirmed(WEEK, answer(null, null)), false);
  assert.equal(rule.owesWeekAnswer(WEEK, answer("unavailable", copied)), false);
  assert.equal(rule.owesWeekAnswer(WEEK, answer("confirmed", copied)), true);
  assert.equal(rule.owesWeekAnswer(WEEK, answer(null, null)), true);
});

test("a lead is offered only after confirming, with or without a shadower", async () => {
  assert.equal((await offered([person()])).length, 1);
  assert.equal(await offered([person({ status: null, confirmed_at: null, effective_windows: null, date_overrides: null })]), null);
  assert.equal(await offered([person({ confirmed_at: copied })]), null);
  assert.equal(await offered([person({ status: "unavailable" })]), null);
  const shadow = person({ participant_id: "shadow", role: "shadow", workspace_email: "shadow@campus2care.org", confirmed_at: copied });
  assert.deepEqual((await offered([person(), shadow])).map((p) => p.role), ["lead"]);
});

test("a founder who leads interviews also has to confirm each week", async () => {
  const founder = { approved_by: "president@campus2care.org", workspace_email: "president@campus2care.org" };
  assert.equal((await offered([person(founder)])).length, 1);
  assert.equal(await offered([person({ ...founder, confirmed_at: copied })]), null);
});

test("a late confirmation puts the lead back for the remaining times", async () => {
  const late = new Date("2026-12-25T15:00:00Z");
  assert.ok(late > rule.confirmationCutoffAt(WEEK));
  assert.equal((await offered([person({ confirmed_at: late })])).length, 1);
});

test("an interview that is already booked never depends on the weekly confirmation", async () => {
  const unconfirmed = person({ status: null, confirmed_at: null, effective_windows: null, date_overrides: null });
  assert.equal((await offered([unconfirmed], { acceptedBooking: true })).length, 1);
  assert.equal((await offered([person({ confirmed_at: copied })], { acceptedBooking: true })).length, 1);
  for (const file of ["interview-production-worker", "interview-production-reschedule-worker"]) {
    const source = readFileSync(new URL("../lib/" + file + ".ts", import.meta.url), "utf8");
    assert.doesNotMatch(source, /readInterviewTeams\((db|tx)\)/);
    assert.match(source, /readInterviewTeams\(db,\{acceptedBooking:true\}\)/);
  }
  const hold = readFileSync(new URL("../lib/interview-production-booking.ts", import.meta.url), "utf8");
  assert.doesNotMatch(hold, /acceptedBooking/);
});

test("the applicant list, the reason and the invitation count share one SQL rule", () => {
  const flat = (text) => text.replace(/\s+/g, "");
  const listing = flat(readFileSync(new URL("../lib/interview-production-public.ts", import.meta.url), "utf8"));
  assert.equal(listing.split(flat(rule.slotWeekConfirmedSql)).length - 1, 2);
  const facts = loadInterviewModule("interview-production-audience-facts");
  assert.ok(facts.bookableSlotCapacitySql.includes(rule.slotWeekConfirmedSql));
});

test("an empty list says whether hours are unconfirmed or every time is taken", async () => {
  const service = loadInterviewModule("interview-production-public", {
    "./interview-production-launch": { productionRealConfig: () => ({}) },
    "./interview-production-db": { productionInterviewDatabase: () => { throw Error("live database forbidden"); } },
    "./interview-production-notion": { verifyLiveCanaryApplicant: async () => ({}) },
  });
  const reason = (confirmed) => service.explainNoInterviewSlots("A".repeat(43), undefined, {
    now: new Date("2026-12-22T15:00:00Z"),
    db: async (parts) => parts.join("?").includes("AS confirmed") ? [{ confirmed }] : [{
      id: "invite", campus: "BU", can_book: true, notion_page_id: "a".repeat(32), email: "volunteer@example.org",
      email_verified_at: new Date(), opted_out_at: null }],
  });
  assert.equal(await reason(0), "awaiting_confirmation");
  assert.equal(await reason(3), "all_times_taken");
});

test("the staff page asks for a weekly confirmation and no longer promises carry-forward", () => {
  const page = readFileSync(new URL("../app/interview/staff/availability/page.tsx", import.meta.url), "utf8");
  assert.match(page, /Confirm my hours for this week/);
  assert.match(page, /Thursday at 5:00 PM Eastern Time/);
  assert.doesNotMatch(page, /repeat every week|do not need to confirm|do not confirm again/);
});
