import test from "node:test";
import assert from "node:assert/strict";
import {loadInterviewModule} from "./interview-test-loader.mjs";

// Ryan Daves has the same founder powers as Andrew Makar. Sessions are real.
// Databases, Notion, Gmail and Calendar are stubs. Unauthorized staff stay blocked.
process.env.INTERVIEW_AUTH_SECRET="test-only-auth-secret-very-long-not-a-real-password";
process.env.INTERVIEW_BASE_URL="https://www.campus2care.org";
process.env.VERCEL_ENV="production";
delete process.env.INTERVIEW_CHAPTER_ADMINS;
delete process.env.INTERVIEW_FOUNDER_EMAILS;

const ANDREW="president@campus2care.org", RYAN="ryan.daves@campus2care.org";
const MEGHAN="meghan.kelly@campus2care.org", CAYLA="cayla.mckay@campus2care.org";
const auth=loadInterviewModule("interview-auth");
const json=(body,options)=>({body,status:options?.status??200,headers:options?.headers});
const nextServer={"next/server":{NextResponse:{json}}};

function request(path,email,method="GET",body){
  const value=email?auth.makeSession(email,Date.now(),{roster:true}):null;
  const raw=JSON.stringify(body??{});
  return {method,nextUrl:new URL("https://www.campus2care.org"+path),
    cookies:{get(name){return name==="c2c_interview_session"&&value?{value}:undefined;}},
    headers:new Headers(method==="GET"?{}:{"origin":"https://www.campus2care.org","content-type":"application/json"}),
    text:async()=>raw,json:async()=>JSON.parse(raw)};
}

const commits=[];
const approval=loadInterviewModule("../app/api/interview/admin/production-applicant-approval/route",{
  ...nextServer,
  "../../../../../lib/interview-production-campaign-approval":{
    CampaignApprovalError:class extends Error{constructor(code){super(code);this.code=code;}},
    prepareProductionCampaign:async()=>{throw Error("unused");},
    cancelProductionCampaign:async()=>{throw Error("unused");},
    commitProductionCampaign:async(body,deps)=>{commits.push(deps.actor);return {manifestId:"m",runKey:body.runKey,recipientCount:1,approvalDigest:"a".repeat(64),expiresAt:"2099-01-01T00:00:00.000Z",canSend:false};},
  },
  "../../../../../lib/interview-production-applicant-review":{
    scanProductionApplicantPipelines:async()=>[],
    reviewProductionApplicantAudience:()=>({entries:[],scanned:0,countsByDecision:{}}),
    productionApplicantHolds:()=>[],
  },
  "../../../../../lib/interview-production-audience-facts":{
    loadProductionAudienceFacts:async()=>({}),
    productionAudienceReviewDatabase:()=>{throw Error("live database forbidden");},
  },
});

let manifestApprover=RYAN;
const sendNow=loadInterviewModule("../app/api/interview/admin/production-applicant-send-now/route",{
  ...nextServer,
  "../../../../../lib/interview-production-db":{productionInterviewDatabase:()=>({
    unsafe:async(sql)=>{
      if(sql.includes("approved_by FROM interview.applicant_campaign_manifest"))
        return [{state:"approved",expires_at:new Date("2099-01-01T00:00:00Z"),approved_by:manifestApprover}];
      if(sql.includes("GROUP BY r.state")) return [{state:"queued",count:1}];
      return [];
    },
  })},
  "../../../../../lib/interview-production-campaign-queue":{
    applicantCampaignSendingAuthorized:()=>{},
    queueApprovedApplicantCampaign:async()=>({queued:1,skipped:0,blocked:[]}),
  },
  "../../../../../lib/interview-production-campaign-mail":{
    campaignSendLog:()=>{},
    processProductionCampaignOutbox:async()=>({claimed:1,sent:1,suppressed:0,reconciliation:0,statuses:[]}),
  },
});

let heldApprover=RYAN;
const sendHeld=loadInterviewModule("../app/api/interview/admin/production-applicant-send-held/route",{
  ...nextServer,
  "../../../../../lib/interview-production-db":{productionInterviewDatabase:()=>{
    const row=()=>({
      manifest_id:"m",manifest_state:"running",approved_by:heldApprover,
      expires_at:new Date("2099-01-01T00:00:00Z"),email:"applicant@example.edu",
      recipient_state:"queued",invitation_id:"i",message_id:"msg",message_state:"queued",
      outbox_id:"o",outbox_state:"queued",error_code:null,external_id:null,
      gmail_message_id:null,attempt_state:"queued",
    });
    const db={unsafe:async(sql)=>{
      if(sql.includes("FOR UPDATE OF m,r,i,msg,j,o")) return [row()];
      if(sql.includes("GROUP BY r.state")) return [{state:"queued",count:1}];
      return [];
    }};
    db.begin=fn=>fn(db); return db;
  }},
  "../../../../../lib/interview-production-campaign-queue":{
    applicantCampaignRunKey:/^applicant_(?:manual:\d{4}-\d{2}-\d{2}:[1-9]\d?|(?:friday|sunday|monday):\d{4}-\d{2}-\d{2})$/,
    applicantCampaignSendingAuthorized:()=>{},
  },
  "../../../../../lib/interview-production-campaign-mail":{
    CAMPAIGN_HELD_RETRY_AUTHORIZED:"held",
    campaignSendLog:()=>{},
    processProductionCampaignOutbox:async()=>({claimed:0,sent:0,suppressed:0,reconciliation:0,statuses:[]}),
  },
});

const review=loadInterviewModule("../app/api/interview/admin/production-applicant-review/route",{
  ...nextServer,
  "../../../../../lib/interview-production-applicant-review":{
    scanProductionApplicantPipelines:async()=>[],
    reviewProductionApplicantAudience:()=>({scanned:0,countsByDecision:{},readyForFounderReview:0,manifestSha256:"ab".repeat(32)}),
    ProductionAudienceReviewError:class extends Error{constructor(code){super(code);this.code=code;}},
  },
  "../../../../../lib/interview-production-audience-facts":{
    loadProductionAudienceFacts:async()=>({}),
    productionAudienceReviewDatabase:()=>({}),
  },
});

const status=loadInterviewModule("../app/api/interview/admin/production-applicant-status/route",{
  ...nextServer,
  "../../../../../lib/interview-production-applicant-review":{
    requireProductionAudienceReview:()=>{},
    scanProductionApplicantPipelines:async()=>[],
  },
  "../../../../../lib/interview-production-audience-facts":{
    productionAudienceReviewDatabase:()=>({unsafe:async()=>[]}),
  },
});

const health=loadInterviewModule("../app/api/interview/admin/production-gmail-health/route",{
  ...nextServer,
  "../../../../../lib/interview-production-gmail-health":{
    readProductionContactGmailHealth:async()=>({ok:true,readOnly:true,gmailSend:true}),
  },
});

let reconcileActor=null;
const reconcile=loadInterviewModule("../app/api/interview/admin/production-applicant-reconcile/route",{
  ...nextServer,
  "../../../../../lib/interview-production-applicant-review":{requireProductionAudienceReview:()=>{}},
  "../../../../../lib/interview-production-audience-facts":{productionAudienceReviewDatabase:()=>{
    const db={unsafe:async(sql,args)=>{
      if(sql.includes("INSERT INTO interview.audit_event")){reconcileActor=args[0];return [];}
      if(sql.includes("gmail_message_id=$1")) return [];
      if(sql.includes("SELECT m.id AS manifest_id")) return [{
        manifest_id:"m",recipient_hmac:"h".repeat(64),invitation_id:"i",message_id:"msg",outbox_id:"o",
      }];
      if(sql.startsWith("UPDATE")) return sql.includes("recipient_hmac")?[{recipient_hmac:"h".repeat(64)}]:[{id:"row"}];
      return [];
    }};
    db.begin=fn=>fn(db); db.json=v=>v; return db;
  }},
});

const issued=[];
const canary=loadInterviewModule("../app/api/interview/admin/booking-provider-canary/route",{
  ...nextServer,
  "../../../../../lib/interview-booking-provider-canary":{
    bookingProviderCanaryConfig:()=>{throw Error("prelaunch canary must not run");},
    bookingProviderCanaryStatus:async()=>({}),
    runBookingProviderCanary:async()=>({}),
    cleanupBookingProviderCanary:async()=>({}),
    BookingProviderCanaryError:class extends Error{constructor(code,status=409){super(code);this.code=code;this.status=status;}},
  },
  "../../../../../lib/interview-production-launch":{productionRealEnabled:()=>true},
  "../../../../../lib/interview-live-booking-check":{
    liveBookingStatus:async()=>({mode:"live"}),
    issueLiveTestBookingLink:async(campus,origin,actor)=>{issued.push({campus,origin,actor});return {campus,actor};},
  },
  "../../../../../lib/interview-production-canary-invitation":{
    ProductionCanaryInvitationError:class extends Error{constructor(code,status=409){super(code);this.status=status;}},
  },
});

const inviteActors=[];
const invitation=loadInterviewModule("../app/api/interview/admin/production-canary-invitation/route",{
  ...nextServer,
  "../../../../../lib/interview-production-launch":{productionRealEnabled:()=>true},
  "../../../../../lib/interview-production-verification-gate":{productionVerificationCanaryConfig:()=>({})},
  "../../../../../lib/interview-production-canary-invitation":{
    issueProductionCanaryInvitation:async(input,deps)=>{inviteActors.push(deps.actor);return {
      invitationId:"i",invitationToken:"t".repeat(43),campus:input.campus,expiresAt:"2099-01-01T00:00:00.000Z",emailVerified:false};},
    ProductionCanaryInvitationError:class extends Error{constructor(code,status=409){super(code);this.status=status;}},
  },
});

const founders=[ANDREW,RYAN];
const blocked=[MEGHAN,CAYLA,null];

test("batch approval records the signed-in founder and refuses everyone else",async()=>{
  commits.length=0;
  const body={action:"approve",runKey:"applicant_manual:2026-11-16:1",recipients:[]};
  for(const who of founders){
    const response=await approval.POST(request("/api/interview/admin/production-applicant-approval",who,"POST",body));
    assert.equal(response.status,200,who);
    assert.equal(response.body.action,"approved",who);
  }
  assert.deepEqual(commits,[ANDREW,RYAN],"approval metadata keeps each founder's own email");
  for(const who of blocked){
    const response=await approval.POST(request("/api/interview/admin/production-applicant-approval",who,"POST",body));
    assert.equal(response.status,403,String(who));
    assert.equal(response.body.error,"founder_access_required");
  }
  assert.deepEqual(commits,[ANDREW,RYAN]);
});

test("send-now accepts a batch approved by either founder and refuses other staff",async()=>{
  const body={runKey:"applicant_manual:2026-11-16:1"};
  for(const approver of founders){
    manifestApprover=approver;
    for(const who of founders){
      const response=await sendNow.POST(request("/api/interview/admin/production-applicant-send-now",who,"POST",body));
      assert.equal(response.status,200,who+" sending "+approver);
      assert.equal(response.body.sent,1);
    }
  }
  manifestApprover="stranger@campus2care.org";
  const rejected=await sendNow.POST(request("/api/interview/admin/production-applicant-send-now",RYAN,"POST",body));
  assert.equal(rejected.status,409);
  assert.equal(rejected.body.error,"campaign_not_approved_or_expired");
  manifestApprover=RYAN;
  for(const who of blocked){
    const response=await sendNow.POST(request("/api/interview/admin/production-applicant-send-now",who,"POST",body));
    assert.equal(response.status,403,String(who));
    assert.equal(response.body.error,"founder_access_required");
  }
});

test("held-send retries a batch approved by either founder and refuses other staff",async()=>{
  const body={runKey:"applicant_manual:2026-11-16:1",emails:["applicant@example.edu"],confirmedNotSent:true};
  for(const approver of founders){
    heldApprover=approver;
    for(const who of founders){
      const response=await sendHeld.POST(request("/api/interview/admin/production-applicant-send-held",who,"POST",body));
      assert.equal(response.status,200,who+" retrying "+approver);
    }
  }
  heldApprover=MEGHAN;
  const rejected=await sendHeld.POST(request("/api/interview/admin/production-applicant-send-held",RYAN,"POST",body));
  assert.equal(rejected.status,409);
  assert.equal(rejected.body.error,"held_invitation_not_retryable");
  heldApprover=RYAN;
  for(const who of blocked){
    const response=await sendHeld.POST(request("/api/interview/admin/production-applicant-send-held",who,"POST",body));
    assert.equal(response.status,403,String(who));
    assert.equal(response.body.error,"founder_access_required");
  }
});

test("audience review, campaign status and Gmail health are founder-only",async()=>{
  for(const who of founders){
    assert.equal((await review.GET(request("/api/interview/admin/production-applicant-review",who))).status,200,who);
    assert.equal((await status.GET(request("/api/interview/admin/production-applicant-status",who))).status,200,who);
    assert.equal((await health.GET(request("/api/interview/admin/production-gmail-health",who))).status,200,who);
  }
  for(const who of blocked){
    assert.equal((await review.GET(request("/api/interview/admin/production-applicant-review",who))).status,403,String(who));
    assert.equal((await status.GET(request("/api/interview/admin/production-applicant-status",who))).status,403,String(who));
    assert.equal((await health.GET(request("/api/interview/admin/production-gmail-health",who))).status,403,String(who));
  }
});

test("reconciliation records Ryan's email as the actor",async()=>{
  reconcileActor=null;
  const body={runKey:"applicant_manual:2026-11-16:1",email:"applicant@example.edu",gmailMessageId:"abc_DEF-123",confirmed:true};
  const ryan=await reconcile.POST(request("/api/interview/admin/production-applicant-reconcile",RYAN,"POST",body));
  assert.equal(ryan.status,200);
  assert.equal(reconcileActor,RYAN);
  reconcileActor=null;
  const andrew=await reconcile.POST(request("/api/interview/admin/production-applicant-reconcile",ANDREW,"POST",body));
  assert.equal(andrew.status,200);
  assert.equal(reconcileActor,ANDREW);
  for(const who of blocked){
    assert.equal((await reconcile.POST(request("/api/interview/admin/production-applicant-reconcile",who,"POST",body))).status,403,String(who));
  }
  assert.equal(reconcileActor,ANDREW,"a denied caller does not overwrite the actor");
});

test("live-test links and canary invitations are founder tools and keep the caller's email",async()=>{
  issued.length=0; inviteActors.length=0;
  for(const who of founders){
    const link=await canary.POST(request("/api/interview/admin/booking-provider-canary",who,"POST",{action:"live_test_link",campus:"BU"}));
    assert.equal(link.status,200,who);
    const statusResponse=await canary.GET(request("/api/interview/admin/booking-provider-canary",who));
    assert.equal(statusResponse.status,200,who);
    const invite=await invitation.POST(request("/api/interview/admin/production-canary-invitation",who,"POST",{
      campus:"BC",email:"contact+interview-canary-bc@campus2care.org",pageId:"408d6c55a9de8164b8faf8d438c8fa71"}));
    assert.equal(invite.status,201,who);
  }
  assert.deepEqual(issued.map(item=>item.actor),[ANDREW,RYAN]);
  assert.deepEqual(inviteActors,[ANDREW,RYAN]);
  for(const who of blocked){
    assert.equal((await canary.POST(request("/api/interview/admin/booking-provider-canary",who,"POST",{action:"live_test_link",campus:"BC"}))).status,403,String(who));
    assert.equal((await invitation.POST(request("/api/interview/admin/production-canary-invitation",who,"POST",{
      campus:"BC",email:"contact+interview-canary-bc@campus2care.org",pageId:"408d6c55a9de8164b8faf8d438c8fa71"}))).status,403,String(who));
  }
  assert.deepEqual(issued.map(item=>item.actor),[ANDREW,RYAN]);
  assert.deepEqual(inviteActors,[ANDREW,RYAN]);
});

test("slot publishing accepts either founder and stores that founder's email",async()=>{
  const slots=loadInterviewModule("interview-founder-slots",{
    "./interview-staff-db":{interviewStaffDatabase:()=>{throw Error("live database forbidden");}},
  });
  const id="12345678-1234-4234-8234-123456789abc";
  const recorded=[];
  const db=async(strings,...values)=>{recorded.push({sql:strings.join("?"),values});
    if(strings.join("?").includes("FROM interview.schedule_slot WHERE id")) return [];
    return [];};
  db.begin=fn=>fn(db); db.json=v=>v;
  await assert.rejects(slots.removeOpenSlot(id,RYAN,db),e=>e.code==="slot_not_found");
  await assert.rejects(slots.removeOpenSlot(id,ANDREW,db),e=>e.code==="slot_not_found");
  await assert.rejects(slots.removeOpenSlot(id,MEGHAN,db),e=>e.code==="founder_access_required");
  await assert.rejects(slots.removeOpenSlot(id,CAYLA,db),e=>e.code==="founder_access_required");
  recorded.length=0;
  assert.deepEqual(await slots.generateSlotsFromAvailability("BU","2026-11-16",RYAN,db),{created:0,withShadow:0,skipped:0});
  assert.ok(recorded.some(query=>query.values.includes(RYAN)));
  assert.equal(recorded.some(query=>query.values.includes(ANDREW)),false);
  recorded.length=0;
  await slots.generateSlotsFromAvailability("BC","2026-11-16",ANDREW,db);
  assert.ok(recorded.some(query=>query.values.includes(ANDREW)));
  await assert.rejects(slots.generateSlotsFromAvailability("BU","2026-11-16",MEGHAN,db),e=>e.code==="founder_access_required");
});

test("queueing accepts a manifest approved by Ryan or Andrew and rejects any other approver",async()=>{
  const queue=loadInterviewModule("interview-production-campaign-queue");
  const previous=globalThis.fetch;
  let fetched=0;
  globalThis.fetch=async()=>{fetched++;throw Error("network forbidden");};
  const dbFor=approver=>{
    const db=async()=>[];
    db.unsafe=async sql=>{
      if(sql.includes("JOIN interview.applicant_campaign_recipient")) return [{
        manifest_id:"11111111-1111-4111-8111-111111111111",
        run_key:"applicant_manual:2026-11-16:1",digest:"d",approved_by:approver,
        expires_at:new Date("2099-01-01T00:00:00Z"),expected_count:1,state:"approved",
        campus:"BU",page_id:"page",recipient_hmac:"h".repeat(64),recipient_state:"approved",
        frequency_exception:false,
      }];
      return [];
    };
    db.begin=async fn=>fn(db); db.json=v=>v; return db;
  };
  try{
    for(const approver of founders){
      fetched=0;
      const result=await queue.queueApprovedApplicantCampaign(new Date("2026-11-16T18:00:00Z"),{
        db:dbFor(approver),manualRunKey:"applicant_manual:2026-11-16:1",gate:()=>{},
      });
      assert.equal(result.blocked.includes("applicant_manual:manifest_invalid_or_expired"),false,approver);
      assert.equal(fetched,1,approver);
    }
    fetched=0;
    const stranger=await queue.queueApprovedApplicantCampaign(new Date("2026-11-16T18:00:00Z"),{
      db:dbFor("meghan.kelly@campus2care.org"),manualRunKey:"applicant_manual:2026-11-16:1",gate:()=>{},
    });
    assert.ok(stranger.blocked.includes("applicant_manual:manifest_invalid_or_expired"));
    assert.equal(fetched,0);
  }finally{globalThis.fetch=previous;}
});
