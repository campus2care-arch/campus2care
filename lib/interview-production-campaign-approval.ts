import {createHash} from "node:crypto";
import type {Sql} from "postgres";
import {scanProductionApplicantPipelines,reviewProductionApplicantAudience,
 type ProductionPipelineApplicant,type AudienceReviewFacts} from "./interview-production-applicant-review";
import {loadProductionAudienceFacts,productionAudienceReviewDatabase} from "./interview-production-audience-facts";
import {instantToEasternLocal} from "./interview-timezone";
import {isFounderEmail} from "./interview-founder";
import type {Campus} from "./interview-notion-contract";
/** frequencyException: founder waiver of the configurable follow-up limits for this recipient only. */
type Recipient={campus:Campus;pageId:string;recipientHmac:string;manualReference:string;frequencyException?:boolean};
export type CampaignApprovalRequest={runKey:string;recipients:Recipient[];approvalDigest?:string};
export type CampaignApprovalReview={runKey:string;approvalDigest:string;audienceDigest:string;
 recipientCount:number;campusCounts:{BU:number;BC:number};recipients:Recipient[]};
export class CampaignApprovalError extends Error {
 constructor(public readonly code:string){super(code);}
}
const hex32=/^[0-9a-f]{32}$/,hex64=/^[0-9a-f]{64}$/;
const normalize=(s:string)=>s.toLowerCase().replaceAll("-","");
export function validateCampaignRunKey(runKey:string,now:Date){
 const scheduled=/^applicant_(friday|sunday|monday):(\d{4}-\d{2}-\d{2})$/.exec(runKey);
 const manual=/^applicant_manual:(\d{4}-\d{2}-\d{2}):([1-9][0-9]?)$/.exec(runKey);
 if((!scheduled&&!manual)||!Number.isFinite(now.getTime()))
   throw new CampaignApprovalError("campaign_run_key_invalid");
 const dateText=manual?manual[1]:scheduled![2];
 const date=new Date(dateText+"T12:00:00Z"),day=date.getUTCDay();
 if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==dateText||
    (scheduled&&day!==({friday:5,sunday:0,monday:1}[scheduled[1] as "friday"|"sunday"|"monday"])))
   throw new CampaignApprovalError("campaign_run_key_invalid");
 const current=instantToEasternLocal(now).date;
 const distance=(Date.parse(dateText+"T12:00:00Z")-Date.parse(current+"T12:00:00Z"))/86400000;
 if(distance<0||distance>(manual?0:1))
   throw new CampaignApprovalError("campaign_outside_approval_window");
}
export function campaignApprovalFromSnapshot(request:CampaignApprovalRequest,input:{
 applicants:ProductionPipelineApplicant[];facts:AudienceReviewFacts;authSecret:string;now:Date;
}):CampaignApprovalReview{
 validateCampaignRunKey(request.runKey,input.now);
 if(!Array.isArray(request.recipients)||request.recipients.length<1||request.recipients.length>100)
   throw new CampaignApprovalError("campaign_recipient_count_invalid");
 const uniqueEmails=new Set<string>(),uniquePages=new Set<string>();
 const recipients:Recipient[]=[];
 for(const raw of request.recipients){
   if(!raw||!["BU","BC"].includes(raw.campus)||typeof raw.pageId!=="string"||
      typeof raw.recipientHmac!=="string"||typeof raw.manualReference!=="string"||
      (raw.frequencyException!==undefined&&typeof raw.frequencyException!=="boolean"))
      throw new CampaignApprovalError("campaign_recipient_invalid");
   const pageId=normalize(raw.pageId),recipientHmac=raw.recipientHmac.toLowerCase();
   if(!hex32.test(pageId)||!hex64.test(recipientHmac)||
      raw.manualReference.trim().length<8||raw.manualReference.trim().length>250)
      throw new CampaignApprovalError("campaign_recipient_invalid");
   if(uniqueEmails.has(recipientHmac)||uniquePages.has(pageId))
      throw new CampaignApprovalError("campaign_duplicate_recipient");
   uniqueEmails.add(recipientHmac);uniquePages.add(pageId);
   recipients.push({campus:raw.campus,pageId,recipientHmac,manualReference:raw.manualReference.trim(),
     frequencyException:raw.frequencyException===true});
 }
 const reviewed=reviewProductionApplicantAudience({...input,
   facts:{...input.facts,manuallyClearedHmacs:new Set(recipients.map(r=>r.recipientHmac)),
     frequencyExceptionHmacs:new Set(recipients.filter(r=>r.frequencyException).map(r=>r.recipientHmac))}});
 const entries=new Map(reviewed.entries.map(r=>[r.campus+":"+r.pageId,r]));
 for(const row of recipients){
   const found=entries.get(row.campus+":"+row.pageId);
   if(!found||found.recipientHmac!==row.recipientHmac||
      found.decision!=="eligible_for_founder_review")
     throw new CampaignApprovalError("campaign_candidate_changed_or_ineligible");
 }
 // Capacity is enforced when booking, not when requesting an interview.
 // Applicants who receive an invitation may wait for additional slots to open.
 recipients.sort((a,b)=>(a.campus+":"+a.pageId).localeCompare(b.campus+":"+b.pageId));
 const digest=createHash("sha256").update(JSON.stringify({
   version:1,runKey:request.runKey,audienceDigest:reviewed.manifestSha256,recipients,
 })).digest("hex");
 return {runKey:request.runKey,approvalDigest:digest,audienceDigest:reviewed.manifestSha256,
   recipientCount:recipients.length,
   campusCounts:{BU:recipients.filter(x=>x.campus==="BU").length,
     BC:recipients.filter(x=>x.campus==="BC").length},recipients};
}
export async function prepareProductionCampaign(request:CampaignApprovalRequest,
 deps:{scan?:()=>Promise<ProductionPipelineApplicant[]>;facts?:()=>Promise<AudienceReviewFacts>;now?:Date;deadline?:number}={}){
 const applicants=await (deps.scan??(()=>scanProductionApplicantPipelines(fetch,process.env,deps.deadline)))();
 const facts=await (deps.facts??(()=>loadProductionAudienceFacts(productionAudienceReviewDatabase())))();
 return campaignApprovalFromSnapshot(request,{
   applicants,facts,authSecret:process.env.INTERVIEW_AUTH_SECRET??"",now:deps.now??new Date()});
}
export async function commitProductionCampaign(request:CampaignApprovalRequest,
 deps:{db?:Sql;prepare?:typeof prepareProductionCampaign;now?:Date;deadline?:number;actor?:string}={}){
 if(process.env.VERCEL_ENV!=="production"||
    process.env.INTERVIEW_PRODUCTION_APPLICANT_APPROVAL_ENABLED!=="true")
   throw new CampaignApprovalError("campaign_approval_disabled");
 const actor=deps.actor?.trim().toLowerCase()??"";
 if(!isFounderEmail(actor))throw new CampaignApprovalError("founder_access_required");
 const now=deps.now??new Date(),review=await (deps.prepare??prepareProductionCampaign)(request,{now,deadline:deps.deadline});
 if(!hex64.test(request.approvalDigest??"")||review.approvalDigest!==request.approvalDigest)
   throw new CampaignApprovalError("campaign_approval_digest_mismatch");
 const db=deps.db??productionAudienceReviewDatabase();
 const expiresAt=new Date(now.getTime()+24*60*60*1000);
 return db.begin(async tx=>{
   const added=await tx.unsafe<{id:string}[]>(
     "INSERT INTO interview.applicant_campaign_manifest (run_key,digest,audience_digest,approved_by,expected_count,expires_at) "+
     "VALUES($1,$2,$3,$4,$5,$6::timestamptz) "+
     "ON CONFLICT(run_key) DO NOTHING RETURNING id",
     [request.runKey,review.approvalDigest,review.audienceDigest,actor,review.recipientCount,expiresAt.toISOString()]);
   if(!added.length)throw new CampaignApprovalError("campaign_run_already_approved");
   for(const row of review.recipients){
     await tx.unsafe("INSERT INTO interview.applicant_campaign_recipient "+
       "(manifest_id,campus,page_id,recipient_hmac,manual_reference,frequency_exception) VALUES($1,$2,$3,$4,$5,$6)",
       [added[0].id,row.campus,row.pageId,row.recipientHmac,row.manualReference,row.frequencyException===true]);
   }
   return {manifestId:added[0].id,runKey:request.runKey,recipientCount:review.recipientCount,
     approvalDigest:review.approvalDigest,expiresAt:expiresAt.toISOString(),canSend:false};
 });
}

/** Founder may cancel only an entirely unsent batch. Once any job is queued,
 * the only safe recovery is a controlled pause and individual reconciliation.
 */
export async function cancelProductionCampaign(runKey:string,deps:{db?:Sql}={}){
  if(process.env.VERCEL_ENV!=="production"||
     process.env.INTERVIEW_PRODUCTION_APPLICANT_APPROVAL_ENABLED!=="true")
    throw new CampaignApprovalError("campaign_approval_disabled");
  if(!/^applicant_(?:(friday|sunday|monday):\d{4}-\d{2}-\d{2}|manual:\d{4}-\d{2}-\d{2}:[1-9][0-9]?)$/.test(runKey))
    throw new CampaignApprovalError("campaign_run_key_invalid");
  const db=deps.db??productionAudienceReviewDatabase();
  const rows=await db.unsafe<{id:string}[]>(
    "UPDATE interview.applicant_campaign_manifest m SET state='canceled' "+
    "WHERE m.run_key=$1 AND m.state='approved' "+
    "AND NOT EXISTS(SELECT 1 FROM interview.applicant_campaign_recipient r "+
    "WHERE r.manifest_id=m.id AND (r.state<>'approved' OR r.invitation_id IS NOT NULL)) "+
    "RETURNING m.id",[runKey]);
  if(!rows.length)throw new CampaignApprovalError("campaign_cancel_requires_unsent_batch");
  return {runKey,canceled:true,canSend:false};
}
