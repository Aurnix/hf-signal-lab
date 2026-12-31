import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { stationRequest, errorText } from "./api";
import { formatBytes } from "./shared";

interface Props {
  station: string; peer: string; revision: number; mode: string; batch: boolean;
  snr: number; turnaround: number; useFiles: () => void; useRouting: () => void; resume: () => void;
}
interface Plan {
  outgoing: number; wire_bytes: number; transport_bytes: number; chunks: number; transit: number;
  counts: {mail:number; dm:number; post:number; reaction:number; receipt:number};
  seconds: number|null; saved_seconds: number|null; topics: string[]; more: boolean;
  oversize_bytes: number; relay_blocked: boolean; mcs: number|null;
}

export function ExchangePlan({station,peer,revision,mode,batch,snr,turnaround,useFiles,useRouting,resume}: Props) {
  const [plan,setPlan] = useState<Plan>();
  const [failure,setFailure] = useState("");
  useEffect(()=>{
    let cancelled = false;
    setPlan(undefined);setFailure("");
    const timer = window.setTimeout(()=>{
      void stationRequest<Plan>(station,"preview",{peer,mode,batch,snr_db:snr,turnaround_ms:turnaround})
        .then(data=>{ if (!cancelled) setPlan(data); })
        .catch(e=>{ if (!cancelled) setFailure(errorText(e)); });
    },170);
    return ()=>{cancelled=true;window.clearTimeout(timer);};
  },[station,peer,revision,mode,batch,snr,turnaround]);

  if (failure) return <p className="fn-warning">Preview unavailable · {failure}</p>;
  if (!plan) return <p role="status">Checking the outgoing queue…</p>;
  const {mail,dm,post,reaction,receipt} = plan.counts;
  const counts = [mail && mail+" mail",dm && dm+" DM"+(dm===1?"":"s"),post && post+" post"+(post===1?"":"s"),
    reaction && reaction+" reaction"+(reaction===1?"":"s"),receipt && receipt+" receipt"+(receipt===1?"":"s")].filter(Boolean);
  return <div className="fn-plan" role="status">
    {!!plan.outgoing && <>
      <p><b>To {peer}</b> · {counts.join(" · ")} · {formatBytes(plan.transport_bytes)}
        {plan.more && !plan.relay_blocked && !plan.oversize_bytes ? " · More queued" : ""}</p>
      {plan.topics.length>0 && <p>Channels · {plan.topics.join(", ")}</p>}
      {!!plan.transit && <p>{plan.transit} for forwarding by {peer}.</p>}
      {plan.seconds!=null ? <p><b>~{plan.seconds.toFixed(2)} s outbound</b> · {plan.chunks} packet{plan.chunks===1?"":"s"} · MCS {plan.mcs}
        {!!plan.saved_seconds && plan.saved_seconds>0 && " · Saves ~"+plan.saved_seconds.toFixed(2)+" s by batching"}
        <br/>Includes first-attempt link acknowledgments. Return traffic is extra.</p> :
        !!plan.chunks && <p>{plan.chunks} outgoing IQ packet{plan.chunks===1?"":"s"}. Return traffic is extra.</p>}
    </>}
    {!!plan.oversize_bytes && <p className="fn-warning">
      A {formatBytes(plan.oversize_bytes)} envelope exceeds this link’s budget.
      {" "}<button onClick={resume}>Use HF resume<ChevronRight size={13}/></button>{" "}or choose wideband, local copy or
      {" "}<button onClick={useFiles}>Files<ChevronRight size={13}/></button>
    </p>}
    {plan.relay_blocked && <p className="fn-warning">
      {peer} has forwarding turned off. Select a different peer or review
      {" "}<button onClick={useRouting}>Routing<ChevronRight size={13}/></button>
    </p>}
    {!plan.outgoing && !plan.more && <p>No outgoing traffic for {peer}. Exchange to collect any replies or channel updates.</p>}
  </div>;
}
