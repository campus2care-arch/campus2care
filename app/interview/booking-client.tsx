"use client";

import { pendingBookingPollDelay } from "../../lib/interview-booking-status-poll";
import { interviewSessionToken } from "../../lib/interview-booking-session";
import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import logo from "../../public/images/C2C-logo.png";

type Slot = { interviewerId: string; interviewerName: string; shadowNames: string[]; startsAt: string; endsAt: string; timeZone: string };
type Booking = { id: string; status: string; startsAt: string; endsAt: string; meetUrl?: string|null };
type Reschedule = {id:string;state:string;startsAt:string};
type ResponseShape = { ok?: boolean; error?: string; slots?: Slot[]; emptyReason?: string; booking?: Booking;reschedule?:Reschedule|null; optedOut?:boolean; canBook?:boolean; rebookable?: boolean };

const eastern = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", weekday: "short", month: "short",
  day: "numeric", hour: "numeric", minute: "2-digit",
});

export default function InterviewBookingClient({mode="synthetic"}:{mode?:"synthetic"|"production"}) {
  const api=useCallback((path:string)=>"/api/interview/"+(mode==="production"?"live":"booking")+"/"+path,[mode]);
  const [token, setToken] = useState("");
  const initialToken = useRef<string | null>(null);
  const [slots, setSlots] = useState<Slot[]>([]);
  const [emptyReason, setEmptyReason] = useState("");
  const [loading, setLoading] = useState(true);
  const [booking, setBooking] = useState<Booking | null>(null);
  const [choosingReplacement,setChoosingReplacement]=useState(false);
  const [reschedule,setReschedule]=useState<Reschedule|null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [canceledNotice,setCanceledNotice]=useState(false);
  const [rebookNotice,setRebookNotice]=useState(false);
  const [completedNotice,setCompletedNotice]=useState(false);
  const [optedOut,setOptedOut]=useState(false);
  const [confirmOptOut,setConfirmOptOut]=useState(false);
  const [verificationCode,setVerificationCode]=useState("");
  const [verificationNotice,setVerificationNotice]=useState("");

  // The invitation secret is removed from browser history immediately. A
  // fragment is preferred in emailed URLs, since it is not sent to the server.
  useEffect(() => {
    if (initialToken.current === null) {
      let storage: Storage | null = null;
      try { storage = window.sessionStorage; } catch { /* Private browsing may deny storage. */ }
      initialToken.current = interviewSessionToken(window.location.search, window.location.hash, storage, mode);
      window.history.replaceState(null, "", "/interview");
    }
    // The ref also survives React Strict Mode's development effect replay,
    // where reading the URL for a second time would otherwise lose the token.
    queueMicrotask(() => {
      setToken(initialToken.current ?? "");
      if (!initialToken.current) setLoading(false);
    });
  }, [mode]);

  const refresh = useCallback(async (value: string) => {
    setLoading(true);
    try {
      const statusResponse=await fetch(api("status"),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({invitationToken:value}),cache:"no-store"});
      const status=await statusResponse.json() as ResponseShape;
      if(!statusResponse.ok||!status.ok)throw new Error(status.error??"booking_status_unavailable");
      setReschedule(status.reschedule??null);
      setOptedOut(status.optedOut===true);
      setCanceledNotice(status.booking?.status==="canceled");
      const ended=!!status.booking && Date.parse(status.booking.endsAt)<=Date.now();
      const rebookable=typeof status.rebookable==="boolean"
        ? status.rebookable
        : status.booking?.status==="no_show" || (status.booking?.status==="confirmed" && ended);
      setRebookNotice(rebookable);
      setCompletedNotice(status.booking?.status==="completed" || (!!status.booking && ended && !rebookable && status.booking.status==="confirmed"));
      if(status.ok&&status.booking&&!rebookable&&!["canceled","failed","expired","no_show"].includes(status.booking.status)){
        setBooking(status.booking);setError("");return;
      }
      setBooking(null);
      if(status.booking?.status==="canceled" && status.canBook===false){
        setSlots([]);setError("");return;
      }
      const response = await fetch(api("slots"), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invitationToken: value }), cache: "no-store",
      });
      const data = await response.json() as ResponseShape;
      if (!response.ok || !data.ok) throw new Error(data.error ?? "slots_unavailable");
      setSlots(data.slots ?? []);setEmptyReason(data.emptyReason ?? "");setError("");
    } catch (err) {
      // Times that could not be rechecked are not offered under the error.
      setSlots([]);setChoosingReplacement(false);
      setError(err instanceof Error ? err.message : "slots_unavailable");
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    if (token) queueMicrotask(() => { void refresh(token); });
  }, [refresh, token]);

  useEffect(()=>{
    const pendingBooking=["calendar_pending","cancel_pending"].includes(booking?.status??"");
    if(!token||(!pendingBooking&&!reschedule?.state))return;
    let completed=0,polling=false,stopped=false,timer=0;
    const schedule=(delay:number)=>{
      window.clearTimeout(timer);
      timer=window.setTimeout(()=>{void run();},delay);
    };
    const run=()=>{
      if(stopped||polling)return;
      polling=true;
      void refresh(token).finally(()=>{
        polling=false;
        if(stopped)return;
        completed+=1;
        schedule(pendingBookingPollDelay(completed));
      });
    };
    const wake=()=>{
      if(stopped||document.visibilityState==="hidden")return;
      window.clearTimeout(timer);
      run();
    };
    schedule(pendingBookingPollDelay(0));
    document.addEventListener("visibilitychange",wake);
    window.addEventListener("focus",wake);
    return ()=>{
      stopped=true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange",wake);
      window.removeEventListener("focus",wake);
    };
  },[token,booking?.status,reschedule?.state,refresh]);

  const abortReplacement=async()=>{
    if(!booking)return;
    setBusy("abort");
    try{
      const response=await fetch(api("reschedule"),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"abort",invitationToken:token,reservationId:booking.id})});
      const data=await response.json();await refresh(token);if(!response.ok||!data.ok)setError(data.error??"reschedule_unavailable");
    }catch{setError("reschedule_unavailable");}finally{setBusy("");}
  };
  const chooseReplacement=async()=>{
    setBusy("slots");setError("");
    try{
      const response=await fetch(api("slots"),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({invitationToken:token,reservationId:booking?.id}),cache:"no-store"});
      const data=await response.json() as ResponseShape;if(!response.ok||!data.ok)throw new Error(data.error);
      setSlots(data.slots??[]);setEmptyReason(data.emptyReason??"");setChoosingReplacement(true);
    }catch{setError("slots_unavailable");}finally{setBusy("");}
  };
  const book = async (slot: Slot) => {
    setBusy(slot.startsAt); setError("");
    try {
      const response = await fetch(choosingReplacement?api("reschedule"):api("hold"), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          invitationToken: token, reservationId:choosingReplacement?booking?.id:undefined, interviewerId: slot.interviewerId,
          startsAt: slot.startsAt,
        }), cache: "no-store",
      });
      const data = await response.json() as ResponseShape;
      if (!response.ok || !data.ok || (!data.booking&&!data.reschedule)) {
        throw new Error(data.error ?? "booking_unavailable");
      }
      if(data.reschedule){setReschedule(data.reschedule);setChoosingReplacement(false);await refresh(token);}else setBooking(data.booking??null);
    } catch (err) {
      const message=err instanceof Error ? err.message : "booking_unavailable";
      await refresh(token);
      if(choosingReplacement)await chooseReplacement();
      setError(message);
    } finally {
      setBusy("");
    }
  };

  const [optOutNotice,setOptOutNotice]=useState("");
  async function optOut(){
    setBusy("optout");
    try{
      const response=await fetch(api("opt-out"),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({invitationToken:token})});
      if(!response.ok)throw new Error();
      setOptedOut(true);setConfirmOptOut(false);
      setOptOutNotice("Future interview invitation emails stopped. You can still book or manage an interview using this link.");
    }catch{setOptOutNotice("Could not save your preference. Please reply to the invitation email.");}finally{setBusy("");}
  }

  async function resumeInvitationEmails(){
    setBusy("resume");setOptOutNotice("");
    try{
      const response=await fetch(api("opt-out"),{
        method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({invitationToken:token,action:"resume"}),cache:"no-store",
      });
      const result=await response.json() as ResponseShape;
      if(!response.ok||!result.ok)throw new Error("Could not resume invitation emails. Please contact Campus2Care.");
      setOptedOut(false);setConfirmOptOut(false);
      setOptOutNotice("Future invitation emails resumed. Your existing interview link remains valid until its expiration.");
      await refresh(token);
    }catch(err){setOptOutNotice(err instanceof Error?err.message:"Could not update email preference.");}
    finally{setBusy("");}
  }

  const verifyEmail=async(action:"request"|"verify")=>{
    setBusy("verify");setVerificationNotice("");
    try{
      const response=await fetch(api("verify"),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action,invitationToken:token,code:verificationCode})});
      const data=await response.json();if(!response.ok||!data.ok)throw new Error("Verification could not finish. Check the code or request a new one later.");
      if(action==="verify"){setError("");await refresh(token);}else setVerificationNotice("A verification code has been requested. Check your email.");
    }catch(err){setVerificationNotice(err instanceof Error?err.message:"Verification failed.");}finally{setBusy("");}
  };

  const cancelHold = async () => {
    if (!booking) return;
    setBusy("cancel"); setError("");
    try {
      const response = await fetch(api("cancel"), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invitationToken: token, reservationId: booking.id }),
        cache: "no-store",
      });
      const data = await response.json() as ResponseShape;
      if (!response.ok || !data.ok) throw new Error(data.error ?? "cancel_unavailable");
      setBooking(null);
      await refresh(token);
    } catch (err) {
      setError(err instanceof Error ? err.message : "cancel_unavailable");
    } finally {
      setBusy("");
    }
  };

  // Independent leads may offer the same start. Preserve both choices.
  const unique = new Map<string, Slot>();
  for (const slot of slots) unique.set(slot.interviewerId + ":" + slot.startsAt, slot);

  return (
    <main className="min-h-screen bg-[#f7f7f4] px-4 py-8 text-[#20201d] sm:px-8">
      <div className="mx-auto max-w-3xl">
        <header className="mb-8 flex items-center gap-3 border-b border-black/10 pb-6">
          <Link href="/"><Image src={logo} alt="Campus2Care" width={58} height={58} /></Link>
          <div>
            <p className="text-xs font-black uppercase tracking-widest text-[#b3131b]">Campus2Care</p>
            <h1 className="text-xl font-black">Volunteer interview scheduling</h1>
          </div>
        </header>
        <section className="rounded-3xl border border-black/10 bg-white p-6 shadow-sm sm:p-9">
          <p className="text-xs font-black uppercase tracking-widest text-[#b3131b]">Interview appointments</p>
          <h2 className="mt-2 text-3xl font-black">Choose your interview time</h2>
          <p className="mt-3 text-sm leading-relaxed text-stone-600">
            Interviews last 20 minutes and take place on Google Meet.
            All times are displayed in Eastern Time (Boston). Same-day booking is not available; the earliest appointment is tomorrow.
          </p>

          {!token && !booking && <div className="mt-8 rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900">
            An individual interview invitation link is required to access scheduling.
          </div>}
          {canceledNotice && <p role="status" className="mt-6 text-sm">Your interview has been canceled. If you need a new invitation, reply to your Campus2Care email.</p>}
          {rebookNotice && <p role="status" className="mt-6 text-sm">Your previous interview time has passed. Choose a new time below.</p>}
          {completedNotice && <p role="status" className="mt-6 text-sm">This interview is already marked complete, so a new time cannot be booked from this link.</p>}
          {loading && token && <p className="mt-8 text-sm" role="status">Checking available appointments…</p>}

          {error && <div role="alert" className="mt-7 rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm">
            {error === "interview_booking_disabled"
              ? "Interview self-scheduling is not open yet. Please use the instructions in your Campus2Care email."
              : error === "invalid_or_unverified_invitation"
              ? "This invitation is invalid, expired, or still needs email verification."
              : error === "same_day_booking_not_allowed"
              ? "Interviews must be booked at least one calendar day in advance. Please choose a time starting tomorrow (Eastern Time)."
              : error === "slot_taken" || error === "already_booked" || error === "slot_conflicts_with_calendar"
              ? "That time is no longer available, or an interview is already booked."
              : error === "founder_team_unavailable" || error === "invalid_booking_time"
              ? "That time is no longer open. Please choose another time."
              : error === "invitation_unavailable"
              ? "This invitation is invalid or expired."
              : "We could not complete that request. Please contact the Campus2Care team for assistance."}
          </div>}

          {error==="invalid_or_unverified_invitation"&&token&&<div className="mt-5 space-y-3">
            <button className="rounded-lg border px-4 py-2 text-sm" disabled={!!busy} onClick={()=>void verifyEmail("request")}>Send email verification code</button>
            <label className="block text-sm">Verification code<input className="ml-3 rounded border p-2" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={verificationCode} onChange={(event)=>setVerificationCode(event.target.value)}/></label>
            <button className="rounded-lg border px-4 py-2 text-sm" disabled={!!busy||!/^\d{6}$/.test(verificationCode)} onClick={()=>void verifyEmail("verify")}>Verify email</button>
            {verificationNotice&&<p role="status" className="text-sm">{verificationNotice}</p>}
          </div>}

          {booking ? <div className="mt-8 rounded-xl border border-stone-200 bg-stone-50 p-6" role="status">
            <p className="font-bold">{booking.status==="confirmed" ? "Your interview is confirmed." : booking.status==="completed" ? "This interview is already complete." : booking.status==="cancel_pending" ? "Cancellation is being processed." : "Your requested time is being processed."}</p>
            <p className="mt-2 text-sm text-stone-700">{eastern.format(new Date(booking.startsAt))} ET</p>
            <p className="mt-2 text-xs text-stone-600">
              {booking.status==="confirmed"?"This appointment has a unique Google Meet link. You can choose a replacement while keeping this appointment until the new time is confirmed.":"Please wait for Calendar processing before treating this as a confirmed appointment."}
            </p>
            {reschedule&&<p className="mt-3 text-sm">Replacement requested: {eastern.format(new Date(reschedule.startsAt))} ET. Your original appointment remains in place until the replacement is confirmed.</p>}
            {mode!=="production"&&reschedule?.state==="pending"&&<button type="button" disabled={!!busy} onClick={()=>void abortReplacement()} className="mt-4 mr-3 rounded-lg border px-4 py-2 text-sm">Keep original appointment</button>}
            {booking.status==="confirmed"&&!reschedule&&!completedNotice&&<button type="button" disabled={!!busy} onClick={()=>void chooseReplacement()} className="mt-4 mr-3 rounded-lg border px-4 py-2 text-sm">Choose replacement time</button>}
            {choosingReplacement&&<button type="button" disabled={!!busy} onClick={()=>setChoosingReplacement(false)} className="mt-4 rounded-lg border px-4 py-2 text-sm">Keep current appointment</button>}
            {booking.meetUrl&&<a className="mt-3 block underline" href={booking.meetUrl} rel="noreferrer" target="_blank">Open Google Meet</a>}
            <button type="button" className="mt-4 mr-3 rounded-lg border px-4 py-2 text-sm" disabled={!!busy} onClick={()=>void refresh(token)}>Refresh appointment status</button>
            {booking.status!=="completed" && !completedNotice ? <button type="button" disabled={!!busy||booking.status==="cancel_pending"} onClick={() => void cancelHold()}
              className="mt-5 rounded-lg border border-stone-300 px-4 py-2 text-sm font-semibold disabled:opacity-50">
              {busy === "cancel" ? "Canceling…" : "Cancel this appointment"}
            </button> : null}
          </div> : null}
          {(!booking||choosingReplacement) && !loading && (!error || unique.size>0) && token && <div className="mt-8">
            {unique.size ? <>
              <h3 className="mb-4 text-lg font-bold">{choosingReplacement?"Choose a replacement time":"Available times"}</h3>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {[...unique.values()].map((slot) => <button
                  key={slot.interviewerId + ":" + slot.startsAt} type="button"
                  disabled={!!busy} onClick={() => void book(slot)}
                  className="rounded-xl border border-stone-200 bg-white p-4 text-left font-semibold hover:border-[#b3131b] hover:bg-red-50 disabled:opacity-50">
                  {eastern.format(new Date(slot.startsAt))} with {slot.interviewerName} ET{slot.shadowNames?.length ? ` (shadowing: ${slot.shadowNames.join(", ")})` : ""}
                  {busy === slot.startsAt && <span className="ml-2 text-xs">Reserving…</span>}
                </button>)}
              </div>
            </> : <p className="text-sm text-stone-600">
              {emptyReason === "awaiting_confirmation"
                ? "No interview times are open yet. Our interviewers confirm their hours for the following week by Thursday at 5:00 PM Eastern Time. Please check this same link again after that, or contact contact@campus2care.org for help."
                : emptyReason === "all_times_taken"
                ? "All open interview times are booked right now. Times can open up when someone reschedules, and more are added each week. Please check this same link again, or contact contact@campus2care.org for help."
                : "No interview times are available right now. Please check this same link again later, or contact contact@campus2care.org for help."}
            </p>}
          </div>}
          {token&&<div className="mt-6 border-t border-black/10 pt-4 text-sm">
            {optedOut ? <>
              <p className="text-stone-700">You stopped future invitation emails, but your existing link can still be used to book an appointment. This preference does not cancel an interview.</p>
              <button type="button" className="mt-2 underline" disabled={Boolean(busy)}
                onClick={()=>void resumeInvitationEmails()}>Resume future invitation emails</button>
            </> : confirmOptOut ? <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
              <p>Stop future Campus2Care interview invitation emails? This will not cancel a booking or prevent you from using this invitation link.</p>
              <button type="button" className="mt-3 mr-4 font-semibold underline" disabled={Boolean(busy)}
                onClick={()=>void optOut()}>Yes, stop future invitations</button>
              <button type="button" className="underline" disabled={Boolean(busy)}
                onClick={()=>setConfirmOptOut(false)}>Keep receiving invitations</button>
            </div> : <button type="button" className="underline" disabled={Boolean(busy)}
              onClick={()=>setConfirmOptOut(true)}>Stop future interview invitation emails</button>}
            {optOutNotice&&<p role="status" className="mt-2 text-stone-700">{optOutNotice}</p>}
          </div>}
        </section>
      </div>
    </main>
  );
}
