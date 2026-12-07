import test from "node:test";
import assert from "node:assert/strict";
import { loadInterviewModule } from "./interview-test-loader.mjs";

const teams = loadInterviewModule("interview-teams");
const lead = "11111111-1111-1111-1111-111111111111";
const start = "2026-12-09T20:20:00.000Z";
const bcTeam = {id:"slot-bc",leadId:lead,startsAt:start,campus:"BC",participants:[]};
const buTeam = {id:"slot-bu",leadId:lead,startsAt:start,campus:"BU",participants:[]};

test("teamForSlot prefers the exact campus and falls back to the one slot at that time",()=>{
  assert.equal(teams.teamForSlot([bcTeam],lead,start,"BC"),bcTeam);
  assert.equal(teams.teamForSlot([bcTeam],lead,start,"BU"),bcTeam);
  assert.equal(teams.teamForSlot([bcTeam],lead,start),bcTeam);
  assert.equal(teams.teamForSlot([bcTeam,buTeam],lead,start,"BU"),buTeam);
  assert.equal(teams.teamForSlot([bcTeam,buTeam],lead,start,"BC"),bcTeam);
  assert.equal(teams.teamForSlot([bcTeam,buTeam],lead,start),undefined);
  assert.equal(teams.teamForSlot([bcTeam],lead,"2026-12-10T20:20:00.000Z","BU"),undefined);
});
