import { useCallback, useEffect, useRef, useState } from "react";
import { Radio, Square } from "lucide-react";
import { LiveLink, type LinkGrant, type LinkState } from "./liveLink";
import { formatBytes } from "./shared";
import type { StationActions } from "./types";

export type LiveControl={
  state:LinkState|null;
  start:(grant:LinkGrant)=>void;
  stop:()=>void;
};

export function useLiveLink(profile:string,refresh:()=>Promise<void>,notify:StationActions["notify"]):LiveControl {
  const [state,update]=useState<LinkState|null>(null);
  const current=useRef<LiveLink|null>(null);
  const mounted=useRef(true);
  const latest=useRef(notify);
  latest.current=notify;
  const stop=useCallback(()=>current.current?.stop(),[]);

  // NetworkView is keyed by station and shared by Mail and Channels.
  // Never carry a grant to another station, page, tab, or app launch.
  useEffect(()=>{
    mounted.current=true;
    return ()=>{
      mounted.current=false;
      current.current?.stop();
    };
  },[profile]);

  const connected=state!==null;
  useEffect(()=>{
    if (!connected) return;
    const check=()=>{void current.current?.advance(!document.hidden);};
    const timer=window.setInterval(check,1000);
    document.addEventListener("visibilitychange",check);
    window.addEventListener("pagehide",stop);
    check();
    return ()=>{
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange",check);
      window.removeEventListener("pagehide",stop);
    };
  },[connected,stop]);

  const start=(grant:LinkGrant)=>{
    const control=new LiveLink(grant,{
      update,
      refresh:()=>{void refresh();},
      ended:reason=>{
        if (!mounted.current || current.current!==control) return;
        current.current=null;
        update(null);
        void refresh();
        if (reason==="failed") latest.current("IP link stopped. Check Activity and review the node before connecting again.","err");
        else latest.current(reason==="expired"?"The 15-minute IP link ended.":"IP link stopped. A poll already in flight may finish.","info");
      },
    });
    if (!mounted.current || grant.station!==profile || current.current) {
      control.stop();
      throw Error("The active station changed. Review again.");
    }
    current.current=control;
    update(control.snapshot());
  };
  return {state,start,stop};
}

export function LivePanel({state,stop}:Pick<LiveControl,"state"|"stop">) {
  const [now,draw]=useState(Date.now);
  useEffect(()=>{
    const timer=window.setInterval(()=>draw(Date.now()),1000);
    return ()=>window.clearInterval(timer);
  },[]);
  if (!state) return null;
  const left=Math.ceil(Math.max(0,state.until-now)/1000);
  const remaining=Math.floor(left/60)+":"+String(left%60).padStart(2,"0");
  return <div className="fn-live">
    <b><Radio size={16}/>{state.polls?"Live":"Linking"} · {state.peer}</b>
    <span>New traffic syncs over IP</span>
    <small>{state.polls} {state.polls===1?"poll":"polls"} · {formatBytes(state.bytes)} · {state.received} received · {state.receipts} {state.receipts===1?"receipt":"receipts"}
      {!!state.partial && " · "+state.partial+" partial"}</small>
    <time aria-label={"Link time remaining "+remaining}>{remaining}</time>
    <button type="button" onClick={stop} aria-label={"Stop IP link to "+state.peer}><Square size={13}/>Stop</button>
  </div>;
}
