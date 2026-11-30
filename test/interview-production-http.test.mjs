import test from "node:test";
import assert from "node:assert/strict";
import {loadInterviewModule} from "./interview-test-loader.mjs";

class LiveInterviewError extends Error {
  constructor(code, status=409){ super(code); this.code=code; this.status=status; }
}
class ProductionBookingError extends Error {
  constructor(code, status=409){ super(code); this.code=code; this.status=status; this.name="ProductionBookingError"; }
}
class ProductionRealVerificationError extends Error {
  constructor(code, status=409){ super(code); this.code=code; this.status=status; this.name="ProductionRealVerificationError"; }
}
class ProductionCalendarCheckError extends Error {
  constructor(code){ super(code); this.code=code; }
}
class ProductionProviderError extends Error {
  constructor(code, disposition="retry", httpStatus=null){
    super(code); this.name="ProductionProviderError"; this.code=code;
    this.disposition=disposition; this.httpStatus=httpStatus;
  }
}

function loadHttp(enabled=true){
  return loadInterviewModule("interview-production-http",{
    "next/server":{
      NextResponse:{
        json(body, init={}){ return {body, status:init.status??200, headers:init.headers??{}}; },
      },
    },
    "./interview-auth":{ interviewBaseOrigin:()=> "https://www.campus2care.org" },
    "./interview-production-launch":{
      productionRealConfig:()=>{ if(!enabled) throw Error("interview_production_real_disabled"); return {mode:"live"}; },
    },
    "./interview-production-public":{ LiveInterviewError },
    "./interview-production-booking":{ ProductionBookingError },
    "./interview-production-calendar":{ ProductionCalendarCheckError },
    "./interview-production-providers":{ ProductionProviderError },
    "./interview-production-real-verification":{ ProductionRealVerificationError },
  });
}

function request(body, {origin="https://www.campus2care.org", type="application/json"}={}){
  return {
    headers:{ get(name){
      const key=name.toLowerCase();
      if(key==="origin") return origin;
      if(key==="content-type") return type;
      return null;
    }},
    text: async()=> typeof body==="string" ? body : JSON.stringify(body),
  };
}

test("calendar and provider errors return their real codes instead of a generic 503", async()=>{
  const http=loadHttp();
  const hold=request({invitationToken:"x",interviewerId:"y",startsAt:"2026-12-02T16:20:00.000Z"});
  const unreachable=await http.handleLiveInterviewRequest(hold, async()=>{
    throw new ProductionCalendarCheckError("production_calendar_unreachable");
  });
  assert.equal(unreachable.status,503);
  assert.deepEqual(unreachable.body,{ok:false,error:"production_calendar_unreachable"});

  const busy=await http.handleLiveInterviewRequest(hold, async()=>{
    throw new ProductionCalendarCheckError("production_calendar_participant_busy");
  });
  assert.equal(busy.status,409);
  assert.deepEqual(busy.body,{ok:false,error:"production_calendar_participant_busy"});

  const invalid=await http.handleLiveInterviewRequest(hold, async()=>{
    throw new ProductionCalendarCheckError("production_calendar_input_invalid");
  });
  assert.equal(invalid.status,400);
  assert.deepEqual(invalid.body,{ok:false,error:"production_calendar_input_invalid"});

  const oauth=await http.handleLiveInterviewRequest(hold, async()=>{
    throw new ProductionProviderError("production_google_oauth_unavailable","retry",503);
  });
  assert.equal(oauth.status,503);
  assert.deepEqual(oauth.body,{ok:false,error:"production_google_oauth_unavailable"});
});

test("existing live and booking errors keep their codes, unknown errors stay unavailable", async()=>{
  const http=loadHttp();
  const hold=request({invitationToken:"x"});
  const booking=await http.handleLiveInterviewRequest(hold, async()=>{
    throw new ProductionBookingError("founder_team_unavailable");
  });
  assert.equal(booking.status,409);
  assert.deepEqual(booking.body,{ok:false,error:"founder_team_unavailable"});

  const unknown=await http.handleLiveInterviewRequest(hold, async()=>{
    throw new Error("socket hang up");
  });
  assert.equal(unknown.status,503);
  assert.deepEqual(unknown.body,{ok:false,error:"interview_booking_unavailable"});
});

test("calendar freeBusy and token fetches use a live bounded abort signal", async()=>{
  const seen=[];
  const original=AbortSignal.timeout;
  AbortSignal.timeout=function(ms){ seen.push(ms); return original.call(AbortSignal,ms); };
  try{
    const calendar=loadInterviewModule("interview-production-calendar",{
      "./interview-production-canary":{productionCanaryConfig:()=>({})},
    });
    Object.assign(process.env,{
      INTERVIEW_PRODUCTION_CALENDAR_READS_ENABLED:"true",
      INTERVIEW_PRODUCTION_CALENDAR_REFRESH_TOKEN:"r".repeat(40),
      INTERVIEW_GOOGLE_CLIENT_ID:"client-id-testing",
      INTERVIEW_GOOGLE_CLIENT_SECRET:"client-secret-testing",
    });
    const people=[
      {id:"a",email:"cori.miller@campus2care.org",name:"Cori",role:"lead",available:true},
      {id:"b",email:"sarah@campus2care.org",name:"Sarah",role:"shadow",available:true},
    ];
    const start="2026-11-02T18:00:00.000Z", end="2026-11-02T18:20:00.000Z";
    const fetch=async(url)=>{
      if(url.includes("oauth2.googleapis.com/token")) return Response.json({access_token:"t".repeat(40)});
      if(url.includes("openidconnect.googleapis.com")) return Response.json({
        email:"interviews@campus2care.org",email_verified:true,
      });
      if(url.includes("/freeBusy")) return Response.json({calendars:{
        "cori.miller@campus2care.org":{busy:[]},
        "sarah@campus2care.org":{busy:[]},
      }});
      throw Error("unexpected URL");
    };
    await calendar.checkProductionCanaryCalendars(people,start,end,fetch);
    assert.ok(seen.includes(10000), "token refresh uses a 10s bounded timeout");
    assert.ok(seen.includes(8000), "freeBusy uses an 8s bounded timeout");
    assert.ok(seen.every(ms=>ms>0), "no negative timeout reaches AbortSignal.timeout");
  }finally{
    AbortSignal.timeout=original;
  }
});
