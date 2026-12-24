import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../app/interview/booking-client.tsx", import.meta.url), "utf8");

test("each refusal an applicant can hit has a plain message", () => {
  const expression = source.match(/<div role="alert"[^>]*>\s*\{([\s\S]*?)\}\s*<\/div>/)[1];
  const message = new Function("error", "return (" + expression + ")");
  const generic = message("something_unexpected");
  for (const code of ["founder_team_unavailable", "invalid_booking_time", "invitation_unavailable"]) {
    assert.notEqual(message(code), generic, code);
  }
});

test("rechecked times stay on screen under an error, unchecked ones are dropped", () => {
  assert.match(source, /!loading && \(!error \|\| unique\.size>0\) && token/);
  assert.match(source, /catch \(err\) \{[^}]*?setSlots\(\[\]\)/);
});
