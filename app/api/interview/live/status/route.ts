import {NextRequest} from "next/server";
import {handleLiveInterviewRequest} from "../../../../../lib/interview-production-http";
import {processLiveBookingJobsSoon} from "../../../../../lib/interview-live-worker-kick";
export const runtime="nodejs";
export const dynamic="force-dynamic";
export const maxDuration=60;
import {readLiveInterviewStatus} from "../../../../../lib/interview-production-public";
/** A booking still waiting on Calendar/Meet (or a cancel) is nudged on each status
 * poll, so a first-attempt provider hiccup retries on its backoff instead of
 * leaving the applicant on "being processed" until the hourly scheduler. The
 * worker only claims due jobs, under leases, so polling cannot double-send. */
const PENDING=new Set(["calendar_pending","cancel_pending"]);
export async function POST(request:NextRequest){
 let pending=false;
 const response=await handleLiveInterviewRequest(request,async input=>{
    const status=await readLiveInterviewStatus(String(input.invitationToken??""));
    pending=!!status.booking && PENDING.has(status.booking.status);
    return status;
 });
 if(response.ok && pending)processLiveBookingJobsSoon();
 return response;
}
