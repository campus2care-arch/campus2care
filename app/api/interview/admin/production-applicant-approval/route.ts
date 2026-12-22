import {NextRequest,NextResponse} from "next/server";
import {staffFromRequest,interviewBaseOrigin} from "../../../../../lib/interview-auth";
import {isFounderIdentity} from "../../../../../lib/interview-founder";
import {prepareProductionCampaign,commitProductionCampaign,cancelProductionCampaign,CampaignApprovalError,
 type CampaignApprovalRequest} from "../../../../../lib/interview-production-campaign-approval";
import {scanProductionApplicantPipelines,reviewProductionApplicantAudience,productionApplicantHolds} from "../../../../../lib/interview-production-applicant-review";
import {loadProductionAudienceFacts,productionAudienceReviewDatabase} from "../../../../../lib/interview-production-audience-facts";
export const runtime="nodejs";
export const dynamic="force-dynamic";
export const maxDuration=60;
const headers={"Cache-Control":"no-store, private","Referrer-Policy":"no-referrer",
 "X-Content-Type-Options":"nosniff"};
const reply=(body:object,status=200)=>NextResponse.json(body,{status,headers});
/** Founder-only two-step exact-audience review, NO sending and OFF by default. */
export async function POST(request:NextRequest){
 if(process.env.VERCEL_ENV!=="production")return reply({ok:false,error:"not_found"},404);
 const identity=staffFromRequest(request);
 if(!identity||!isFounderIdentity(identity))
   return reply({ok:false,error:"founder_access_required"},403);
 if(request.headers.get("origin")!==interviewBaseOrigin(request)||
    !request.headers.get("content-type")?.startsWith("application/json"))
   return reply({ok:false,error:"invalid_request_origin"},403);
 const deadline=Date.now()+50_000;
 try{
   const raw=await request.text();
   if(raw.length>30000)return reply({ok:false,error:"request_too_large"},413);
   const body=JSON.parse(raw) as CampaignApprovalRequest & {action?:string};
   if(!body||typeof body!=="object"||Array.isArray(body)||
      !["candidates","preview","approve","cancel"].includes(body.action??""))
     return reply({ok:false,error:"invalid_request"},400);
   if(body.action==="candidates"){
     const applicants=await scanProductionApplicantPipelines(fetch,process.env,deadline);
     const facts=await loadProductionAudienceFacts(productionAudienceReviewDatabase());
     const checked=reviewProductionApplicantAudience({
       applicants,facts,authSecret:process.env.INTERVIEW_AUTH_SECRET??"",now:new Date()});
     const byPage=new Map(applicants.map(x=>[x.campus+":"+x.pageId,x]));
     // Applicants held back only by the follow-up limits are listed too, flagged, so the
     // founder can grant a per-recipient exception; every other block still excludes them.
     const frequencyLimited=new Set(["spacing_48_hours","rolling_week_limit"]);
     const candidates=checked.entries.filter(x=>x.decision==="manual_outreach_not_reconciled"||
       frequencyLimited.has(x.decision))
       .map(x=>({campus:x.campus,pageId:x.pageId,recipientHmac:x.recipientHmac,
         name:byPage.get(x.campus+":"+x.pageId)?.name??"",
         email:byPage.get(x.campus+":"+x.pageId)?.email??"",manualReconciliationRequired:true,
         frequencyLimited:frequencyLimited.has(x.decision)}));
     const held=productionApplicantHolds(applicants,checked.entries);
     // Identifying details shown ONLY to the authenticated founder for manual review.
     return reply({ok:true,action:"candidates",canSend:false,
       scanned:checked.scanned,countsByDecision:checked.countsByDecision,
       candidates,held});
   }
   if(body.action==="cancel"){
     const canceled=await cancelProductionCampaign(body.runKey);
     return reply({ok:true,action:"cancel",...canceled});
   }
   if(body.action==="preview"){
     const review=await prepareProductionCampaign(body,{deadline});
     return reply({ok:true,action:"preview",canSend:false,runKey:review.runKey,
       approvalDigest:review.approvalDigest,recipientCount:review.recipientCount,
       campusCounts:review.campusCounts});
   }
   const created=await commitProductionCampaign(body,{deadline,actor:identity.email});
   return reply({ok:true,action:"approved",...created});
 }catch(error){
   const code=error instanceof CampaignApprovalError?error.code:"campaign_approval_unavailable";
   return reply({ok:false,error:code},409);
 }
}
