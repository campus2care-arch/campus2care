import test from "node:test";
import assert from "node:assert/strict";
import { loadInterviewModule } from "./interview-test-loader.mjs";

const leadId = "d753e036-a79f-4fdc-a589-c006970762f7";
const start = "2026-12-16T20:20:00.000Z";
const page = "a".repeat(32);
const token = "A".repeat(43);
const inviteId = "33333333-3333-3333-3333-333333333333";
const team = {
  id: "44444444-4444-4444-4444-444444444444",
  revision: "1",
  approvedBy: "ryan.daves@campus2care.org",
  campus: "BC",
  leadId,
  startsAt: start,
  participants: [{
    id: leadId, email: "ryan.daves@campus2care.org", name: "Ryan Daves",
    role: "lead", available: true,
  }],
};

function teamForSlot(all, lead, instant, campus) {
  const matches = all.filter(x => x.leadId === lead && x.startsAt === instant);
  if (campus) {
    const exact = matches.find(x => x.campus === campus);
    if (exact) return exact;
  }
  return matches.length === 1 ? matches[0] : undefined;
}

const launch = { productionRealConfig: () => ({}) };

test("a BU invitation lists an approved BC-stamped slot when the lead is open to BU", async () => {
  const publicApi = loadInterviewModule("interview-production-public", {
    "./interview-production-launch": launch,
    "./interview-production-db": { productionInterviewDatabase: () => { throw Error("live database forbidden"); } },
    "./interview-teams": {
      readInterviewTeams: async () => [team],
      teamForSlot,
    },
    "./interview-production-notion": { verifyLiveCanaryApplicant: async () => ({}) },
  });
  const queries = [];
  const db = async (parts, ...args) => {
    const sql = parts.join("?");
    queries.push({ sql, args });
    if (sql.includes("FROM interview.invitation i")) {
      return [{
        id: inviteId, campus: "BU", can_book: true, notion_page_id: page,
        email: "bob@campus2care.org", email_verified_at: new Date("2026-12-07T12:00:00Z"),
        opted_out_at: null,
      }];
    }
    if (sql.includes("FROM interview.schedule_slot s JOIN interview.interviewer i")) {
      assert.ok(sql.includes("=ANY(i.allowed_campuses)"));
      assert.ok(!/WHERE s\.campus=\?/.test(sql));
      return [{
        id: team.id, lead_id: leadId, starts_at: new Date(start), campus: "BC",
        display_name: "Ryan Daves", weekly_capacity_limit: 10,
      }];
    }
    if (sql.includes("count(*)::int AS total")) return [{ total: 0 }];
    if (sql.includes("FROM interview.reservation")) return [];
    return [];
  };
  const slots = await publicApi.readLiveInterviewSlots(token, undefined, {
    db, now: new Date("2026-12-07T18:00:00Z"), verify: async () => ({}),
  });
  assert.equal(slots.length, 1);
  assert.equal(slots[0].interviewerId, leadId);
  assert.equal(slots[0].interviewerName, "Ryan Daves");
  assert.equal(slots[0].startsAt, start);
});

test("a BU invitation does not list a slot when the lead is not open to BU", async () => {
  const publicApi = loadInterviewModule("interview-production-public", {
    "./interview-production-launch": launch,
    "./interview-production-db": { productionInterviewDatabase: () => { throw Error("live database forbidden"); } },
    "./interview-teams": {
      readInterviewTeams: async () => [team],
      teamForSlot,
    },
    "./interview-production-notion": { verifyLiveCanaryApplicant: async () => ({}) },
  });
  const db = async (parts) => {
    const sql = parts.join("?");
    if (sql.includes("FROM interview.invitation i")) {
      return [{
        id: inviteId, campus: "BU", can_book: true, notion_page_id: page,
        email: "bob@campus2care.org", email_verified_at: new Date("2026-12-07T12:00:00Z"),
        opted_out_at: null,
      }];
    }
    if (sql.includes("FROM interview.schedule_slot s JOIN interview.interviewer i")) {
      assert.ok(sql.includes("=ANY(i.allowed_campuses)"));
      return [];
    }
    if (sql.includes("FROM interview.reservation")) return [];
    return [];
  };
  const slots = await publicApi.readLiveInterviewSlots(token, undefined, {
    db, now: new Date("2026-12-07T18:00:00Z"), verify: async () => ({}),
  });
  assert.equal(slots.length, 0);
});

function bookingEnv() {
  Object.assign(process.env, {
    VERCEL_ENV: "production", INTERVIEW_DATA_ENV: "production",
    INTERVIEW_PRODUCTION_ENABLED: "true", INTERVIEW_BOOKING_ENABLED: "true",
    INTERVIEW_PRODUCTION_CANARY_ENABLED: "true", INTERVIEW_PRODUCTION_WORKER_ADAPTER_READY: "true",
    INTERVIEW_OUTREACH_ENABLED: "false", INTERVIEW_PRODUCTION_ENROLLMENT_ENABLED: "false",
    INTERVIEW_CALENDAR_WRITES_ENABLED: "true", INTERVIEW_GMAIL_SENDS_ENABLED: "true",
    INTERVIEW_NOTION_WRITES_ENABLED: "true", INTERVIEW_OUTBOX_WORKER_ENABLED: "true",
    INTERVIEW_DATABASE_URL: "postgres://test:secret@ep-prod.us-east-1.aws.neon.tech/c2c?sslmode=require",
    INTERVIEW_DATABASE_HOST: "ep-prod.us-east-1.aws.neon.tech",
    INTERVIEW_PRODUCTION_CANARY_EMAILS: "bob@campus2care.org",
    INTERVIEW_PRODUCTION_CANARY_PAGE_IDS: page,
  });
}

function bookingService() {
  bookingEnv();
  return loadInterviewModule("interview-production-booking", {
    "./interview-production-launch": {
      productionRealEnabled: () => true,
      productionRealConfig: () => ({ mode: "live", databaseUrl: "mock" }),
      assertProductionBookingIdentity: () => ({ campus: "BU", pageId: page, email: "bob@campus2care.org" }),
    },
    "./interview-teams": {
      readInterviewTeams: async () => [team],
      teamForSlot,
      lockInterviewTeamWeeks: async () => {},
    },
    "./interview-production-notion": { verifyLiveCanaryApplicant: async () => ({}) },
    "./interview-production-db": { productionInterviewDatabase: () => { throw Error("real DB must not be touched"); } },
  });
}

function bookingFixture({ campuses = ["BC", "BU"], conflict = false } = {}) {
  bookingEnv();
  const queries = [];
  const sql = async (strings, ...args) => {
    const statement = strings.join("?");
    queries.push({ statement, args });
    if (statement.includes("FROM interview.invitation i")) {
      return [{
        id: inviteId, campus: "BU", notion_page_id: page,
        recipient_hmac: "f".repeat(64), email: "bob@campus2care.org",
      }];
    }
    if (statement.includes("FROM interview.interviewer WHERE")) {
      return [{
        id: leadId, active: true, allowed_campuses: campuses,
        weekly_capacity_limit: 10, workspace_email: "ryan.daves@campus2care.org",
      }];
    }
    if (statement.includes("FROM interview.schedule_slot")) {
      assert.ok(!/AND campus=\?/.test(statement));
      return campuses.includes("BU") ? [{ id: team.id }] : [];
    }
    if (statement.includes("count(*)::int AS total")) return [{ total: 0 }];
    if (statement.includes("AS attendance")) return [];
    if (statement.includes("INSERT INTO interview.reservation") && conflict) {
      throw Object.assign(Error("overlap"), { code: "23P01" });
    }
    return [];
  };
  sql.begin = async (callback) => callback(sql);
  return {
    queries,
    deps: {
      database: sql, now: Date.parse("2026-12-07T18:00:00Z"),
      verifyApplicant: async () => ({}),
      checkCalendars: async () => {},
    },
    input: { invitationToken: token, interviewerId: leadId, startsAt: start },
  };
}

test("a BU applicant can hold a BC-stamped Ryan slot and the reservation stays BU", async () => {
  const service = bookingService();
  const f = bookingFixture();
  const hold = await service.createProductionCanaryHold(f.input, f.deps);
  assert.equal(hold.status, "calendar_pending");
  assert.equal(hold.startsAt, start);
  const inserted = f.queries.find(q => q.statement.includes("INSERT INTO interview.reservation"));
  assert.ok(inserted);
  assert.equal(inserted.args[2], "BU");
  assert.equal(inserted.args[5], leadId);
});

test("a BU applicant cannot hold a slot when the lead is not open to BU", async () => {
  const service = bookingService();
  const f = bookingFixture({ campuses: ["BC"] });
  await assert.rejects(service.createProductionCanaryHold(f.input, f.deps), /interviewer_unavailable/);
  assert.equal(f.queries.some(q => q.statement.includes("INSERT INTO interview.reservation")), false);
});

test("the same Ryan time cannot be held twice", async () => {
  const service = bookingService();
  const f = bookingFixture({ conflict: true });
  await assert.rejects(service.createProductionCanaryHold(f.input, f.deps), /slot_taken/);
  assert.equal(f.queries.some(q => q.statement.includes("INSERT INTO interview.integration_outbox")), false);
});
