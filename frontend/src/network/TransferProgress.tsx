import { useEffect, useState } from "react";
import { type PartialTransfers, type TransferState, stationRequest } from "./api";
import { formatBytes } from "./shared";

function Meter({label,value}:{label:string;value:TransferState}) {
  if (!value.files || !value.total) return null;
  return <div>
    <p><b>{label}</b> · {formatBytes(value.bytes)} of {formatBytes(value.total)}
      {" · "}{value.files} transfer{value.files===1?"":"s"}</p>
    <progress max={value.total} value={value.bytes} aria-label={label}/>
  </div>;
}

export function TransferMeters({outgoing,incoming}:PartialTransfers) {
  return <>
    <Meter label="Outgoing confirmed by peer" value={outgoing}/>
    <Meter label="Incoming stored here" value={incoming}/>
  </>;
}

// Progress also lives in the station database, so the operator can return
// to a partial exchange from another device or a later application session.
export function TransferProgress({station,peer,revision,update,resume}:{
  station:string;peer:string;revision:number;update:unknown;resume?:()=>void;
}) {
  const [state,setState]=useState<PartialTransfers>();
  useEffect(()=>{
    let active=true;
    setState(undefined);
    const timer = window.setTimeout(()=>{
      void stationRequest<PartialTransfers>(station,"progress",{peer}).then(data=>{
        if (active) setState(data);
      }).catch(()=>{ /* A new offer may still succeed without a progress preview. */ });
    },140);
    return ()=>{active=false;window.clearTimeout(timer);};
  },[station,peer,revision,update]);
  if (!state || !(state.incoming.files || state.outgoing.files)) return null;
  return <div className="fn-plan" role="status">
    <p><b>Saved progress · {peer}</b></p>
    <TransferMeters {...state}/>
    {resume && <p>Switch to <button onClick={resume}>HF resume</button> to continue from this offset.
      Other local links send the full message.</p>}
  </div>;
}
