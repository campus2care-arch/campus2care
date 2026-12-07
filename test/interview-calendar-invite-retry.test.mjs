import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadInterviewModule } from "./interview-test-loader.mjs";

const provider=loadInterviewModule("interview-production-providers",{
  "./interview-production-canary":{
    productionCanaryConfig:()=>({}),
    assertProductionCanaryIdentity:(campus,email,page)=>{
      if(campus!=="BU"||email!=="test@campus2care.org"||page!=="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")throw Error("not canary");
    },
  },
});
provider.setCalendarSettleDelayForTests(0);
const id="22222222-2222-2222-2222-222222222222";
const operationKey="interview-calendar:create:"+id;
const eventId=provider.productionCalendarEventId(operationKey);
const meet="https://meet.google.com/abc-defg-hij";
const input={
  operationKey,reservationId:id,campus:"BU",pageId:"a".repeat(32),applicantEmail:"test@campus2care.org",
  participants:[{email:"ryan@campus2care.org",role:"lead"},{email:"cayla@campus2care.org",role:"shadow"}],
  startsAt:"2026-12-10T16:15:00.000Z",endsAt:"2026-12-10T16:35:00.000Z",
};
function setup(){
  Object.assign(process.env,{
    INTERVIEW_PRODUCTION_CALENDAR_REFRESH_TOKEN:"r".repeat(40),
    INTERVIEW_GOOGLE_CLIENT_ID:"client-id-test",INTERVIEW_GOOGLE_CLIENT_SECRET:"client-secret-test",
    INTERVIEW_PRODUCTION_CALENDAR_INVITES_APPROVED:"true",
  });
}
const event=(sent)=>Response.json({id:eventId,status:"confirmed",
  extendedProperties:{private:{c2cOperationKey:operationKey,...(sent?{c2cInvitesSent:"true"}:{})}},
  conferenceData:{entryPoints:[{entryPointType:"video",uri:meet}]}});
function google(inviteStatuses){
  const invites=[];
  const transport=async(url,opts={})=>{
    if(url==="https://oauth2.googleapis.com/token")return Response.json({access_token:"x".repeat(40)});
    if(url.includes("/userinfo"))return Response.json({email:"interviews@campus2care.org",email_verified:true});
    if(opts.method==="PATCH"&&url.includes("sendUpdates=all")){
      const status=inviteStatuses[invites.length]??200;invites.push(status);
      return status===200?event(true):new Response("{}",{status});
    }
    if(url.includes("/events/"+eventId))return new Response(null,{status:404});
    if(url.includes("/events?"))return event(false);
    throw Error("unexpected call "+url);
  };
  return {invites,transport};
}

test("a transient invite PATCH failure right after insert is retried once in-process",async()=>{
  setup();const g=google([409,200]);
  const result=await provider.createOrReadProductionInterviewEvent(input,g.transport);
  assert.deepEqual(g.invites,[409,200]);
  assert.equal(result.meetUrl,meet);
  assert.equal(result.invitesSent,true);
});
test("a persistent invite failure still retries once, then returns the existing Meet event",async()=>{
  setup();const g=google([503,503]);
  const logs=[];
  const original=console.error;
  console.error=(...args)=>logs.push(args);
  try{
    const result=await provider.createOrReadProductionInterviewEvent(input,g.transport);
    assert.equal(result.meetUrl,meet);
    assert.equal(result.id,eventId);
    assert.equal(result.status,"confirmed");
    assert.equal(result.invitesSent,false);
  }finally{console.error=original;}
  assert.deepEqual(g.invites,[503,503]);
  assert.deepEqual(logs,[["production_calendar_invite_failed",{httpStatus:503}]]);
});
test("an invite PATCH 403 with an existing Meet link returns the event and does not throw",async()=>{
  setup();const g=google([403]);
  const logs=[];
  const original=console.error;
  console.error=(...args)=>logs.push(args);
  try{
    const result=await provider.createOrReadProductionInterviewEvent(input,g.transport);
    assert.equal(result.meetUrl,meet);
    assert.equal(result.id,eventId);
    assert.equal(result.status,"confirmed");
    assert.equal(result.invitesSent,false);
  }finally{console.error=original;}
  assert.deepEqual(g.invites,[403]);
  assert.deepEqual(logs,[["production_calendar_invite_failed",{httpStatus:403}]]);
});

// A BU applicant may hold a BC-labelled slot. (lead_id, starts_at) identifies the
// slot, so staff confirmation, staff reminders and interviewer reminders must not
// also require slot.campus = reservation.campus or those messages silently drop.
test("post-booking staff lookups do not filter the slot by the reservation campus",()=>{
  const worker=readFileSync(new URL("../lib/interview-production-worker.ts",import.meta.url),"utf8");
  const scheduler=readFileSync(new URL("../lib/interview-production-scheduler.ts",import.meta.url),"utf8");
  assert.doesNotMatch(worker,/s\.campus=\$\{res\.campus\}/);
  assert.doesNotMatch(scheduler,/s\.campus=r\.campus/);
  assert.match(scheduler,/s\.lead_id=r\.interviewer_id\s+AND s\.starts_at=r\.starts_at/);
});
test("live status nudges the worker only while a booking is pending",()=>{
  const route=readFileSync(new URL("../app/api/interview/live/status/route.ts",import.meta.url),"utf8");
  assert.match(route,/processLiveBookingJobsSoon\(\)/);
  assert.match(route,/calendar_pending/);
});
