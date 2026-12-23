import {NextRequest} from "next/server";
import {handleLiveInterviewRequest} from "../../../../../lib/interview-production-http";
export const runtime="nodejs";
export const dynamic="force-dynamic";
import {explainNoInterviewSlots,readLiveInterviewSlots} from "../../../../../lib/interview-production-public";
export async function POST(request:NextRequest){
 return handleLiveInterviewRequest(request,async input=>{
    const token=String(input.invitationToken??"");
    const reservationId=typeof input.reservationId==="string"?input.reservationId:undefined;
    const slots=await readLiveInterviewSlots(token,reservationId);
    // The explanation is a courtesy. The page still works if it cannot be read.
    const emptyReason=slots.length?undefined
      :await explainNoInterviewSlots(token,reservationId).catch(()=>undefined);
    return {slots,timeZone:"America/New_York",...(emptyReason?{emptyReason}:{})};
 });
}
