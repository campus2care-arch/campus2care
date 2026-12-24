// Runs the weekly-confirmation queries on a real, empty Postgres with invented people.
// Skipped unless INTERVIEW_TEST_DATABASE_URL is set. Only a local throwaway database is accepted.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import postgres from "postgres";
import { loadInterviewModule } from "./interview-test-loader.mjs";

/** Returns explicit connection fields, so nothing in the URL can redirect to another host. */
function localDatabase(raw) {
  const url = new URL(raw);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !["localhost", "127.0.0.1"].includes(url.hostname) ||
      url.search || url.hash) throw new Error("test_database_must_be_local");
  return { host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1),
    username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) };
}

test("the database test refuses anything but a local database", () => {
  assert.equal(localDatabase("postgres://u@127.0.0.1:5432/t").host, "127.0.0.1");
  assert.equal(localDatabase("postgresql://u@localhost/t").port, 5432);
  for (const raw of ["postgres://u@db.example.neon.tech/t", "postgres://u@localhost.example.com/t",
    "postgres://u@localhost,db.example.com/t", "postgres://localhost@db.example.com/t",
    "postgres://u@localhost/t?host=db.example.com", "https://localhost/t"]) {
    assert.throws(() => localDatabase(raw), /test_database_must_be_local|Invalid URL/, raw);
  }
});

const databaseUrl = process.env.INTERVIEW_TEST_DATABASE_URL;

test("weekly confirmation on a real Postgres", { skip: databaseUrl ? false : "INTERVIEW_TEST_DATABASE_URL is not set" }, async (t) => {
  const sql = postgres({ ...localDatabase(databaseUrl), ssl: false, max: 1, onnotice: () => undefined });
  let ours = false;
  t.after(async () => {
    if (ours) await sql`DROP SCHEMA interview CASCADE`;
    await sql.end({ timeout: 5 });
  });
  const [{ taken }] = await sql`SELECT to_regnamespace('interview') IS NOT NULL AS taken`;
  assert.equal(taken, false, "use an empty database: an interview schema already exists");
  ours = true;

  // Every migration in order, including the two smoke tests that roll themselves back.
  const migrations = new URL("../db/interviews/", import.meta.url);
  for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) {
    await sql.unsafe(readFileSync(new URL(file, migrations), "utf8")).simple()
      .catch((error) => { throw new Error(file + ": " + error.message, { cause: error }); });
  }

  const LEAD = "invented.lead@campus2care.org";
  process.env.INTERVIEW_EA_EMAILS = LEAD;
  process.env.INTERVIEW_REAL_STAFF_EMAILS_APPROVED = "true"; // Queues rows here. Nothing below can send.
  const forbidden = () => { throw new Error("outside service forbidden"); };
  const mocks = {
    "./interview-staff-db": { interviewStaffDatabase: () => sql, productionStaffEnabled: () => true },
    "./interview-production-db": { productionInterviewDatabase: () => sql },
    "./interview-production-launch": { productionRealEnabled: () => true, productionRealConfig: () => ({}),
      assertProductionBookingIdentity: () => ({}) },
    "./interview-production-notion": { verifyLiveCanaryApplicant: async () => ({}) },
    "./interview-production-calendar": { checkProductionCanaryCalendars: async () => undefined },
    "./interview-production-providers": { productionGoogleAccessToken: forbidden },
  };
  const load = (name) => loadInterviewModule(name, mocks);
  const rule = load("interview-weekly-confirmation");
  const weeks = load("interview-week-db");
  const applicant = load("interview-production-public");
  const booking = load("interview-production-booking");
  const teams = load("interview-teams");
  const { easternLocalToInstant } = load("interview-timezone");

  const week = load("interview-week-choice").interviewWeekChoices().next;
  const day = (offset) => new Date(Date.parse(week + "T00:00:00Z") + offset * 86400000).toISOString().slice(0, 10);
  const opens = rule.confirmationOpensAt(week), hour = 3600000;
  const [lead] = await sql`INSERT INTO interview.interviewer
    (workspace_email, display_name, active, weekly_capacity_limit, staff_access, team_role)
    VALUES (${LEAD}, 'Invented Lead', true, 5, true, 'lead') RETURNING id`;
  const invite = async (letter) => {
    const token = letter.repeat(43);
    const [row] = await sql`INSERT INTO interview.invitation
      (campus, notion_page_id, recipient_hmac, token_hash, expires_at, email_verified_at)
      VALUES ('BU', ${letter.repeat(32)}, ${letter.repeat(64)}, ${createHash("sha256").update(token).digest("hex")},
        now() + interval '30 days', now()) RETURNING id`;
    await sql`INSERT INTO interview.applicant_contact (invitation_id, email)
      VALUES (${row.id}, ${"invented-" + letter + "@example.invalid"})`;
    return token;
  };
  const first = await invite("a"), second = await invite("b");
  const confirm = async (at) => weeks.saveAuthoritativeInterviewWeek(LEAD, week, { eaId: LEAD, weekStart: week,
    status: "confirmed", confirmedAt: at.toISOString(), overrides: [],
    recurringWindows: [{ weekday: 1, windows: [{ startMinute: 600, endMinute: 660 }] }],
  }, (await weeks.getAuthoritativeInterviewWeek(LEAD, week)).revision);
  const answeredAt = (at) => sql`UPDATE interview.interviewer_week SET confirmed_at = ${at.toISOString()}
    WHERE interviewer_id = ${lead.id}`;
  const times = async (token) => (await applicant.readLiveInterviewSlots(token)).map((slot) => slot.startsAt);
  const capacity = async () => (await sql.unsafe(load("interview-production-audience-facts").bookableSlotCapacitySql))
    .find((row) => row.campus === "BU")?.open ?? 0;
  const timetable = async () => (await load("interview-founder-slots").readSlotTimetable("BU", week)).map((s) => s.reason ?? s.status);
  const rosterStatus = async () => (await load("interview-staff-roster").readRosterWeek(week, "BU"))[0].weekStatus;
  const staffMail = (offset, minute) => load("interview-production-staff-mail")
    .queueDueProductionStaffEmails(sql, easternLocalToInstant(day(offset), minute));

  await confirm(new Date(opens.getTime() + hour));
  const all = await times(first);

  await t.test("a confirmed week shows its times", async () => {
    assert.ok(all.length >= 2);
    assert.equal(all[0], easternLocalToInstant(day(1), 600).toISOString());
    assert.equal(await capacity(), all.length);
    assert.deepEqual(await timetable(), all.map(() => "open"));
    assert.equal(await rosterStatus(), "confirmed");
  });

  await t.test("an unconfirmed week hides every time and asks the lead again", async () => {
    await answeredAt(new Date(opens.getTime() - 1)); // Copied forward: one millisecond before the window.
    assert.deepEqual(await times(first), []);
    assert.equal(await applicant.explainNoInterviewSlots(first), "awaiting_confirmation");
    assert.equal(await capacity(), 0);
    assert.deepEqual(await timetable(), all.map(() => "lead has not confirmed this week"));
    assert.equal(await rosterStatus(), "pending");
    await assert.rejects(booking.createProductionCanaryHold({ invitationToken: first, interviewerId: lead.id, startsAt: all[0] }),
      { code: "founder_team_unavailable" });
    assert.equal(await staffMail(-5, 15 * 60), 1);
    await answeredAt(opens); // The window's first instant counts, in SQL and in code.
    assert.deepEqual(await times(first), all);
    assert.equal(await staffMail(-4, 9 * 60), 0);
  });

  await t.test("a booked interview survives an unconfirmed week", async () => {
    const held = await booking.createProductionCanaryHold({ invitationToken: first, interviewerId: lead.id, startsAt: all[0] });
    await sql`UPDATE interview.reservation SET status = 'confirmed' WHERE id = ${held.id}`;
    await answeredAt(new Date(opens.getTime() - 1));
    assert.deepEqual(await times(second), []);
    const { booking: kept } = await applicant.readLiveInterviewStatus(first);
    assert.deepEqual([kept.id, kept.status, kept.startsAt], [held.id, "confirmed", all[0]]);
    assert.equal((await sql`SELECT 1 FROM interview.slot_claim WHERE claim_key = ${"reservation:" + held.id}`).length, 1);
    const team = async (options) => teams.bookableInterviewParticipants(
      teams.teamForSlot(await teams.readInterviewTeams(sql, options), lead.id, all[0], "BU"));
    assert.equal(await team(), null);
    assert.equal((await team({ acceptedBooking: true })).length, 1); // What the calendar worker reads.
  });

  await t.test("a late confirmation reopens only the remaining times", async () => {
    await confirm(new Date(rule.confirmationCutoffAt(week).getTime() + hour));
    assert.deepEqual(await times(second), all.slice(1));
    assert.equal(await capacity(), all.length - 1);
    assert.deepEqual(await timetable(), ["booked", ...all.slice(1).map(() => "open")]);
    const { booking: kept } = await applicant.readLiveInterviewStatus(first);
    assert.deepEqual([kept.status, kept.startsAt], ["confirmed", all[0]]);
  });

  // The later subtests share one extra set of fakes. Nothing here reaches a provider.
  Object.assign(process.env, { VERCEL_ENV: "production", INTERVIEW_DATA_ENV: "production",
    INTERVIEW_BASE_URL: "https://www.campus2care.org", INTERVIEW_AUTH_SECRET: "invented-test-secret-0123456789-abcdefgh",
    INTERVIEW_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    INTERVIEW_PRODUCTION_APPLICANT_CAMPAIGNS_ENABLED: "true", INTERVIEW_REAL_APPLICANT_SENDS_APPROVED: "true",
    INTERVIEW_PRODUCTION_APPLICANT_REVIEW_ENABLED: "true", INTERVIEW_NOTION_LIVE_TOKEN: "invented-not-a-real-token" });
  const providers = loadInterviewModule("interview-production-providers", mocks);
  const live = (name) => loadInterviewModule(name, { ...mocks, "./interview-production-providers": providers });
  const worker = live("interview-production-worker");
  const fakes = { db: sql, verifyApplicant: async () => ({}), syncNotion: async () => ({}),
    createEvent: async () => ({ id: "invented-event", status: "confirmed", meetUrl: "https://meet.google.com/abc-defg-hij" }) };
  const failure = async (key) => (await sql`SELECT state, last_error_code, jsonb_typeof(payload_ref) AS type,
    payload_ref->>'errorClass' AS error_class FROM interview.integration_outbox WHERE operation_key = ${key}`)[0];
  let pending;

  await t.test("a pending booking is still finished after the lead changes hours or withdraws", async () => {
    pending = await booking.createProductionCanaryHold({ invitationToken: second, interviewerId: lead.id, startsAt: all[1] });
    const [job] = await sql`SELECT * FROM interview.integration_outbox WHERE object_id = ${pending.id} AND action = 'create_event'`;
    // No Meet link yet, so the job asks to retry and nothing is written past the team check.
    const run = () => worker.handleProductionCanaryJob(job, { ...fakes,
      createEvent: async () => ({ id: "invented-event", status: "confirmed" }) });
    const finishes = async () => assert.equal((await run()).code, "production_calendar_meet_pending");
    await sql`UPDATE interview.interviewer_week SET effective_windows = ${sql.json(
      [{ weekday: 3, windows: [{ startMinute: 600, endMinute: 660 }] }])} WHERE interviewer_id = ${lead.id}`;
    await finishes();
    await sql`UPDATE interview.interviewer_week SET status = 'unavailable' WHERE interviewer_id = ${lead.id}`;
    await finishes();
    assert.deepEqual(await times(await invite("9")), []);
    await sql`UPDATE interview.interviewer SET staff_access = false WHERE id = ${lead.id}`;
    assert.equal((await run()).code, "production_calendar_team_changed");
    await sql`UPDATE interview.interviewer SET staff_access = true WHERE id = ${lead.id}`;
  });

  await t.test("a failed confirmation send is recorded by the worker", async () => {
    await sql`UPDATE interview.integration_outbox SET state = 'done' WHERE object_id <> ${pending.id}`;
    const deps = { ...fakes, sendGmail: async () => {
      throw new providers.ProductionProviderError("invented_gmail_failure", "reconcile_required", 500);
    } };
    for (let run = 0; run < 5; run++) await worker.processProductionCanaryOutbox(5, deps);
    assert.deepEqual({ ...await failure("interview-mail:confirmation:" + pending.id) },
      { state: "reconcile_required", last_error_code: "invented_gmail_failure", type: "object", error_class: "provider_http" });
  });

  await t.test("a failed invitation send is recorded as held, requeued or failed", async () => {
    const mail = live("interview-production-campaign-mail");
    const seal = live("interview-production-campaign-crypto").sealProductionCampaignToken;
    const cases = [
      ["c", new Error("socket hang up"), "reconcile_required"],
      ["d", new providers.ProductionProviderError("production_gmail_rejected", "retry", 429), "queued"],
      ["e", new providers.ProductionProviderError("production_gmail_rejected", "failed", 400), "failed"],
    ];
    for (const [index, [letter, error, state]] of cases.entries()) {
      const token = await invite(letter), run = "applicant_monday:2026-11-0" + (index + 1);
      const [inv] = await sql`SELECT id, recipient_hmac, notion_page_id FROM interview.invitation
        WHERE token_hash = ${createHash("sha256").update(token).digest("hex")}`;
      const key = "campaign-invite:" + run + ":" + inv.id, id = "00000000-0000-4000-8000-00000000000" + index;
      const [manifest] = await sql`INSERT INTO interview.applicant_campaign_manifest
        (run_key, digest, audience_digest, approved_by, expires_at, expected_count, state)
        VALUES (${run}, ${letter.repeat(64)}, ${letter.repeat(64)}, 'president@campus2care.org',
          now() + interval '1 hour', 1, 'running') RETURNING id`;
      await sql`INSERT INTO interview.applicant_campaign_recipient
        (manifest_id, campus, page_id, recipient_hmac, manual_reference, state, invitation_id)
        VALUES (${manifest.id}, 'BU', ${inv.notion_page_id}, ${inv.recipient_hmac}, 'invented reference', 'queued', ${inv.id})`;
      await sql`INSERT INTO interview.outreach_attempt (id, campus, notion_page_id, recipient_hmac, campaign_type, run_key)
        VALUES (${id}, 'BU', ${inv.notion_page_id}, ${inv.recipient_hmac}, 'initial_invite', ${run})`;
      await sql`INSERT INTO interview.message (id, operation_key, recipient_ref, kind, campus, object_id, payload)
        VALUES (${id}, ${key}, ${"invented-" + letter + "@example.invalid"}, 'invitation', 'BU', ${inv.id},
          ${sql.json({ token: seal(token, key) })})`;
      await sql`INSERT INTO interview.integration_outbox (operation_key, provider, action, object_id)
        VALUES (${key}, 'gmail', 'send_message', ${id})`;
      await mail.processProductionCampaignOutbox(sql, 1, { verify: async () => ({}),
        deliver: async () => { throw error; } });
      const row = await failure(key);
      assert.deepEqual([row.state, row.type, typeof row.error_class], [state, "object", "string"], letter);
    }
  });

  await t.test("capacity and dashboard counts match what an applicant can book", async () => {
    await sql`UPDATE interview.reservation SET status = 'canceled' WHERE id = ${pending.id}`;
    await confirm(new Date(opens.getTime() + hour));
    const free = await invite("7"), open = (await times(free)).length;
    assert.ok(open > 0);
    const review = load("interview-production-applicant-review");
    const dashboard = async () => (await loadInterviewModule("interview-founder-dashboard", { ...mocks,
      "./interview-production-applicant-review": { ...review, scanProductionApplicantPipelines: async () => [] },
    }).loadFounderDashboard(sql)).openSlots.BU;
    assert.equal(await dashboard(), open);
    await sql`UPDATE interview.interviewer SET weekly_capacity_limit = 1 WHERE id = ${lead.id}`;
    assert.deepEqual(await times(free), []);
    assert.equal(await capacity(), 0);
    await sql`UPDATE interview.interviewer SET weekly_capacity_limit = 5 WHERE id = ${lead.id}`;
    assert.equal(await capacity(), open);
    await answeredAt(new Date(opens.getTime() - 1));
    assert.equal(await dashboard(), 0);
    await answeredAt(opens);
  });

  await t.test("one malformed stored week hides only that lead", async () => {
    const OTHER = "invented.other@campus2care.org";
    process.env.INTERVIEW_EA_EMAILS = LEAD + "," + OTHER;
    const [other] = await sql`INSERT INTO interview.interviewer
      (workspace_email, display_name, active, weekly_capacity_limit, staff_access, team_role)
      VALUES (${OTHER}, 'Invented Other', true, 5, true, 'lead') RETURNING id`;
    await weeks.saveAuthoritativeInterviewWeek(OTHER, week, { eaId: OTHER, weekStart: week, status: "confirmed",
      confirmedAt: new Date().toISOString(), overrides: [],
      recurringWindows: [{ weekday: 2, windows: [{ startMinute: 600, endMinute: 660 }] }],
    }, (await weeks.getAuthoritativeInterviewWeek(OTHER, week)).revision);
    await answeredAt(opens);
    await sql`UPDATE interview.interviewer_week SET confirmed_at = now() WHERE interviewer_id = ${other.id}`;
    const free = await invite("8");
    await sql`UPDATE interview.interviewer_week SET effective_windows = ${sql.json([{ weekday: 1, windows: "x" }])}
      WHERE interviewer_id = ${lead.id}`;
    const slots = await applicant.readLiveInterviewSlots(free);
    assert.ok(slots.length > 0);
    assert.deepEqual([...new Set(slots.map((slot) => slot.interviewerId))], [other.id]);
  });
});
