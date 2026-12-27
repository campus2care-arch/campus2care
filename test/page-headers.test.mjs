import assert from "node:assert/strict";
import { test } from "node:test";
import config from "../next.config.ts";

const [rule, ...rest] = await config.headers();
const covers = (path) => new RegExp(`^${rule.source}$`).test(path);

test("public and interview pages are covered, API routes keep their own headers", () => {
  assert.equal(rest.length, 0);
  for (const path of ["/", "/application", "/availability", "/interview", "/interview/admin", "/interview/staff/availability"]) assert.ok(covers(path), path);
  for (const path of ["/api/jarvis/banner", "/api/availability-dashboard/banner", "/api/interview/live/slots"]) assert.ok(!covers(path), path);
});

test("only this site and Notion may frame a page", () => {
  const value = Object.fromEntries(rule.headers.map((h) => [h.key, h.value]));
  assert.equal(value["X-Content-Type-Options"], "nosniff");
  assert.match(value["Content-Security-Policy"], /^frame-ancestors 'self' https:\/\/app\.notion\.com https:\/\/www\.notion\.so https:\/\/\*\.notion\.so https:\/\/\*\.notion\.site$/);
  assert.equal(value["X-Frame-Options"], undefined);
});
