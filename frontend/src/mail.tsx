import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ArrowUpRight, ChevronRight, FlaskConical, Hash, Mail, Search, X } from "lucide-react";
import "./base.css";
import { ShortcutSetting, useStationShortcuts } from "./shortcuts";
import { ErrorBoundary } from "./ErrorBoundary";
import { InboxContext } from "./inboxContext";
import { WorkspaceProvider } from "./workspace";
import { HFBenchHost, useHFBench } from "./hfBench/Host";
import { findTools, networkPages, type NetworkPage } from "./tools";
import type { UnitSystem } from "./types";
import NetworkView from "./network/NetworkView";
import { stationRequest, errorText } from "./network/api";
import { useNetwork } from "./network/useNetwork";
import type { StationActions } from "./network/types";
import "./network/desk.css";

type Desk = { callsign:string; units:UnitSystem; practice:boolean; hub:boolean };
type View = "mail" | "channels";
type Notice = {text:string; tone?:"ok"|"err"|"info"};
const noop=()=>{};

function Guide({config,close,open,ready,focusSearch}:{
  config:Desk; close:()=>void;open:(page:NetworkPage)=>void;ready:boolean;focusSearch:boolean;
}) {
  const [query,search]=useState("");
  const ref=useRef<HTMLDialogElement>(null);
  const field=useRef<HTMLInputElement>(null);
  const openBench=useHFBench();
  const matches=findTools(query).filter(([key, ,group])=>key==="hf-bench" || (ready && group==="Network"));
  function choose(key:string) {
    if (key==="hf-bench") { close(); openBench(); }
    else open(networkPages[key as keyof typeof networkPages]);
  }
  useEffect(()=>{
    const dialog=ref.current!;
    dialog.showModal();
    if (focusSearch) field.current?.focus();
    return ()=>dialog.close();
  },[focusSearch]);
  return <dialog ref={ref} className="sd-guide" aria-labelledby="sd-help-title"
    onCancel={event=>{event.preventDefault(); close();}}>
    <header><h2 id="sd-help-title">Station tools</h2>
      <button aria-label="Close station tools" onClick={close}><X size={18}/></button>
    </header>
    <label><Search size={17}/><input ref={field} type="search" aria-label="Find a network tool" placeholder="Find a tool…"
      value={query} onChange={e=>search(e.target.value)} onKeyDown={e=>{
        if (e.key==="Enter" && matches.length) { e.preventDefault(); choose(matches[0][0]); }
      }}/></label>
    {!query && <section>
      {config.practice ? <>
        <b>Practice with temporary stations</b>
        <p>From FIELD1, open Mail to read the sample check-in. Queue a reply to FIELD2, choose Exchange, then open FIELD2 to see it arrive.</p>
        {config.hub ? <p>For live chat, open Trusted IP mailbox at FIELD1. Review HUB, select Keep linked and start the link. Post in #general to get a threaded reply from the practice node.</p>
          : <p>Local pairs are ready. Install the OpenSSL command-line tool and restart practice for the optional loopback IP node.</p>}
        <p>Closing the practice server clears its temporary mailboxes. Files you download remain on your device.</p>
      </> : <>
        <b>Your station on this computer</b>
        {!ready && <p>Open your station with a callsign to use the network tools. For a disposable pair, launch Skywave with <code>--network-lab</code>.</p>}
        <p>Queue mail or DMs by callsign. Two local profiles can exchange directly or through the simulated modem. For separate computers, carry an exchange file or choose a trusted IP node.</p>
        <p>Local profiles can issue receipts. Check each message’s last hop. Radio and file traffic are readable, and a relay can read forwarded mail.</p>
      </>}
      <ShortcutSetting/>
      <p>With shortcuts on, press 5 for Mail, 6 for Channels or K for tools.</p>
    </section>}
    <nav aria-label="Matching network tools">{matches.map(([key,title])=>
      <button key={key} onClick={()=>choose(key)}>{title}<ChevronRight size={15}/></button>)}
      {!matches.length && <p>No network tools match your search.</p>}
    </nav>
  </dialog>;
}

function StationDesk({config}:{config:Desk}) {
  const shortcuts = useStationShortcuts();
  const network=useNetwork(config.callsign,true);
  const [mode,changeView]=useState<View>(config.practice?"channels":"mail");
  const [guide,showGuide]=useState<"search"|"guide"|null>(null);
  const [notice,setNotice]=useState<Notice|null>(null);
  const notify=useCallback<StationActions["notify"]>((text,tone)=>setNotice({text,tone}),[]);
  const defaults=useContext(InboxContext);
  const inbox=useMemo(()=>({...defaults,units:config.units,standalone:true}),[config.units,defaults]);
  const home=config.practice && network.profile==="FIELD1";
  useEffect(()=>{
    if (!notice) return;
    const timer=window.setTimeout(()=>setNotice(null),notice.tone==="err"?9000:4200);
    return ()=>window.clearTimeout(timer);
  },[notice]);
  useEffect(()=>{
    const key=(event:KeyboardEvent)=>{
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
        document.querySelector("dialog[open]") ||
        (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.closest("input,textarea,select")))) return;
      const value=event.key.toLowerCase();
      if (!shortcuts && value !== "f1") return;
      if (value==="5" || value==="6") changeView(value==="5"?"mail":"channels");
      else if (value==="k" || value==="f1" || value==="?") showGuide(value==="k"?"search":"guide");
      else return;
      event.preventDefault();
    };
    window.addEventListener("keydown",key);
    return ()=>window.removeEventListener("keydown",key);
  },[shortcuts]);
  function open(page:NetworkPage) {
    showGuide(null);
    network.setDialog(page);
  }
  return <InboxContext.Provider value={inbox}>
    <main className="sd-main">
      <header className="sd-top">
        <div className="sd-brand"><img src="/skywave.svg" width="35" height="35" alt="Skywave"/><span aria-hidden>Skywave</span></div>
        <nav aria-label="Workspace">
          {(["mail","channels"] as const).map(view=>
            <button key={view} aria-current={mode===view?"page":undefined} onClick={()=>changeView(view)}>
              {view==="mail"?<Mail size={17}/>:<Hash size={17}/>}{view==="mail"?"Mail":"Channels"}
              {!!network.counts[view] && <b aria-label={network.counts[view]+" unread"}>{network.counts[view]}</b>}
            </button>)}
        </nav>
        <button className="sd-search" title={shortcuts ? "Station tools · K" : "Station tools"} aria-label="Station tools" onClick={()=>showGuide("search")}>
          <Search size={16}/><span>Station tools</span>{shortcuts && <kbd>K</kbd>}
        </button>
      </header>
      {config.practice && <aside className="sd-practice">
        <FlaskConical size={15}/><b>Practice</b><span>Temporary stations on this computer</span>
        <button onClick={()=>showGuide("guide")}>Quick guide</button>
        {home && config.hub && <button onClick={()=>open("IP node")}>Try HUB<ArrowUpRight size={14}/></button>}
      </aside>}
      <NetworkView key={network.profile} {...network} mode={mode} homeCall={config.callsign} changeView={changeView}
        notify={notify} compose={null} onComposed={noop}/>
      {guide && <Guide config={config} ready={!!network.profile} focusSearch={guide==="search"} close={()=>showGuide(null)} open={open}/>}
      {notice && <button className="sd-notice" data-tone={notice.tone} onClick={()=>setNotice(null)}>
        <span role={notice.tone==="err"?"alert":"status"}>{notice.text}</span><X size={15}/>
      </button>}
    </main>
  </InboxContext.Provider>;
}

function Start() {
  const [config,setConfig]=useState<Desk>();
  const [error,setError]=useState("");
  useEffect(()=>{
    let active=true;
    void stationRequest<Desk>("","desk").then(data=>{
      if (!active) return;
      if (data.practice) document.title="Skywave · Network practice";
      setConfig(data);
    }).catch(err=>{if (active) setError(errorText(err));});
    return ()=>{active=false;};
  },[]);
  if (config) return <WorkspaceProvider><HFBenchHost><StationDesk config={config}/></HFBenchHost></WorkspaceProvider>;
  return <div className="fn-start">{error?<><p role="alert">{error}</p>
    <button onClick={()=>location.reload()}>Retry</button></>:<p role="status">Opening Skywave…</p>}</div>;
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode><ErrorBoundary><Start/></ErrorBoundary></React.StrictMode>,
);
