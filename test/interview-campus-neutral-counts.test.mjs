import test from "node:test";
import assert from "node:assert/strict";
import { loadInterviewModule } from "./interview-test-loader.mjs";

const facts=loadInterviewModule("interview-production-audience-facts",{});

test("campaign capacity counts a shared slot for every campus its lead serves",()=>{
  const sql=facts.bookableSlotCapacitySql;
  assert.match(sql,/CROSS JOIN LATERAL unnest\(i\.allowed_campuses\) AS served\(campus\)/);
  assert.match(sql,/^SELECT served\.campus,count\(\*\)::int AS open/);
  assert.match(sql,/GROUP BY served\.campus$/);
  // The stored slot campus is a generation label, not an eligibility filter.
  assert.doesNotMatch(sql,/s\.campus=ANY\(i\.allowed_campuses\)/);
  assert.doesNotMatch(sql,/GROUP BY s\.campus/);
});
