import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadInterviewModule } from "./interview-test-loader.mjs";

const poll = loadInterviewModule("interview-booking-status-poll");

test("a pending booking is rechecked every 2s for the first minute, then every 10s", () => {
  for (let attempt = 0; attempt < 30; attempt++) assert.equal(poll.pendingBookingPollDelay(attempt), 2000);
  assert.equal(poll.pendingBookingPollDelay(30), 10000);
  assert.equal(poll.pendingBookingPollDelay(100), 10000);
});

test("the booking page keeps polling a pending appointment and wakes when the tab returns", () => {
  const source = readFileSync(new URL("../app/interview/booking-client.tsx", import.meta.url), "utf8");
  assert.match(source, /pendingBookingPollDelay/);
  assert.match(source, /calendar_pending/);
  assert.match(source, /cancel_pending/);
  assert.match(source, /visibilitychange/);
  assert.match(source, /addEventListener\("focus",wake\)/);
  assert.doesNotMatch(source, /attempts\+\+>=30/);
  assert.match(source, /Refresh appointment status/);
});
