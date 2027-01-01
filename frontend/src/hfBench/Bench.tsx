import { useEffect, useRef, useState } from "react";
import { AudioLines, BookOpen, CircleAlert, FlaskConical, LoaderCircle, ScanLine, SlidersHorizontal, Timer, X } from "lucide-react";
import { benchRequest } from "./api";
import { defaultPlan, type Plan } from "./model";
import { Simulation } from "./Simulation";
import { Endurance } from "./EnduranceTab";
import { AudioBench } from "./AudioBench";
import { Calibration } from "./CalibrationTab";
import "./bench.css";

const tabs = [
  ["trial","Simulate",FlaskConical],
  ["endurance","Endurance",Timer],
  ["generate","Create WAV",AudioLines],
  ["analyze","Inspect WAV",ScanLine],
  ["calibrate","Calibrate",SlidersHorizontal],
] as const;
export type Tab = typeof tabs[number][0];
export type Runner = (work:(signal:AbortSignal, update:(label:string)=>void)=>Promise<void>)=>void;

interface Props {open:boolean;close:()=>void;initialTab?:Tab;fieldLog?:boolean}

export default function Bench({open,close,initialTab="trial",fieldLog=false}:Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const pending = useRef<AbortController|null>(null);
  const [tab,setTab] = useState<Tab>(initialTab);
  const [plan,setPlan] = useState<Plan>(defaultPlan);
  const [busy,setBusy] = useState("");
  const [failure,setFailure] = useState("");
  const [configured,setConfigured] = useState<boolean|null>(null);
  const [refresh,checkAgain] = useState(0);

  useEffect(()=>{
    const dialog=ref.current!;
    if (!open) return;
    dialog.showModal();
    return ()=>{pending.current?.abort(); dialog.close();};
  },[open]);
  useEffect(()=>{
    if (open && fieldLog) {
      setTab(initialTab);
      scroller.current?.scrollTo(0,0);
    }
  },[open,initialTab,fieldLog]);
  useEffect(()=>{
    if (!open) return;
    const controller=new AbortController();
    setConfigured(null);
    setFailure("");
    benchRequest("status",{},controller.signal)
      .then(data=>{if (!controller.signal.aborted) setConfigured(data.configured);})
      .catch(err=>{
        if (!controller.signal.aborted) {
          setConfigured(false);
          setFailure(err.message);
        }
      });
    return ()=>controller.abort();
  },[open,refresh]);
  function choose(id:Tab) {
    if (pending.current) return;
    setTab(id);
    setFailure("");
    scroller.current?.scrollTo(0,0);
  }
  function cancel() {
    pending.current?.abort();
    pending.current=null;
    setBusy("");
  }
  function dismiss() {cancel(); close();}
  const run:Runner=work=>{
    if (!configured || pending.current) return;
    const current=new AbortController();
    pending.current=current;
    setFailure("");
    setBusy("Starting Fireball");
    void work(current.signal,label=>{if (!current.signal.aborted) setBusy(label);})
      .catch(err=>{
        if (!current.signal.aborted) setFailure(err instanceof Error ? err.message : "The test failed. Try again.");
      })
      .finally(()=>{
        if (pending.current===current) {pending.current=null; setBusy("");}
      });
  };

  return <dialog aria-labelledby="hb-title" data-help="hf-bench" ref={ref}
    className="hb-dialog" onCancel={e=>{e.preventDefault();dismiss();}}>
    <header>
      <span className="hb-badge" aria-hidden><AudioLines size={23}/></span>
      <div><b className="hb-kicker">Fireball</b><h2 id="hb-title">2.7 kHz HF bench</h2></div>
      <span className="hb-local">Local only · No PTT</span>
      {fieldLog ? <button className="hb-logback" title={busy?"Stop and return to the field log":"Return to the field log"}
        onClick={dismiss}><BookOpen size={16} aria-hidden/>Field log</button> :
        <button aria-label="Close HF bench" title={busy?"Stop and close":"Close"} onClick={dismiss}><X size={18}/></button>}
    </header>
    <nav aria-label="HF bench">
      {tabs.map(([id,name,Icon])=><button key={id} aria-current={id===tab?"page":undefined}
        disabled={!!busy} onClick={()=>choose(id)}><Icon size={16}/>{name}</button>)}
    </nav>
    <div className="hb-scroll" ref={scroller}>
      {configured===false && <aside className="hb-setup">
        <b>Connect a local Fireball installation</b>
        <p>Set <code>HF_FIREBALL_PYTHON</code> to the full path of the Python executable in a Fireball environment with <code>hfbench</code>. Then restart Skywave.</p>
        <button onClick={()=>checkAgain(n=>n+1)}>Check again</button>
      </aside>}
      <fieldset disabled={!!busy}>
        <div hidden={tab!=="trial"}>
          <Simulation {...{plan,setPlan,run}} enabled={!!configured} visible={open && tab==="trial"}/>
        </div>
        <Endurance visible={open && tab==="endurance"} run={run} enabled={!!configured}/>
        {open && <AudioBench {...{tab,choose,plan,setPlan,run}} enabled={!!configured}/>}
        {open && <Calibration active={tab==="calibrate"} run={run} enabled={!!configured}/>}
      </fieldset>
    </div>
    <footer>
      {busy ? <><span className="hb-inline" role="status"><LoaderCircle size={17}/>{busy}</span>
        <button onClick={cancel}>Stop</button></>
      : failure ? <p role="alert"><CircleAlert size={16}/>{failure}</p>
      : <p>{tab==="trial" ? "Simulated channel · Raw bytes · No L4 compression" :
        tab==="endurance" ? "Simulated HF · Synthetic bytes · No playback or radio access" :
        "Files stay on this computer · No playback or device access"}</p>}
    </footer>
  </dialog>;
}
