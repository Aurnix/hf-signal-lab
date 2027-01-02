import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Activity, ArrowUpRight, AudioLines, BookOpen, Download, FlaskConical, FolderOpen, Layers, RotateCcw, SlidersHorizontal, Timer } from "lucide-react";
import "./base.css";
import { ErrorBoundary } from "./ErrorBoundary";
import Bench, { type Tab } from "./hfBench/Bench";
import { FieldContext } from "./hfBench/FieldButton";
import { aggregate, appendEntries, emptyLog, importLog, logReport, maxNotes, type FieldLog } from "./hfBench/fieldLog";
import { saveReport } from "./hfBench/audio";
import { modes, targetBps } from "./hfBench/model";
import "./hfPage.css";

const fmt=(n:number)=>Math.floor(n).toLocaleString("en-US");
const sessions=[
  ["endurance",Layers,"Endurance","Time one long file"],
  ["trial",FlaskConical,"Simulate","Compare waveforms"],
  ["calibrate",SlidersHorizontal,"Calibrate","Check a sound path"],
  ["generate",AudioLines,"Create WAV","Start a timed trial"],
  ["analyze",Activity,"Inspect WAV","Decode a recording"],
] as const;

function Desk() {
  const [show,setShow]=useState<Tab|null>("endurance");
  const [log,setLog]=useState<FieldLog>(emptyLog);
  const [notice,setNotice]=useState("");
  const [reading,setReading]=useState(false);
  const [clearing,setClearing]=useState(false);
  const input=useRef<HTMLInputElement>(null);
  const title=useRef<HTMLHeadingElement>(null);
  const changes=useRef(false);
  const totals=aggregate(log.entries);
  useEffect(()=>{
    function warn(e:BeforeUnloadEvent) {
      if (changes.current) {e.preventDefault();e.returnValue=true;}
    }
    window.addEventListener("beforeunload",warn);
    return ()=>window.removeEventListener("beforeunload",warn);
  },[]);
  useEffect(()=>{if (!show) title.current?.focus();},[show]);
  function edit(updated:FieldLog) {
    setLog(updated);
    changes.current=!!updated.entries.length || !!updated.notes;
    setNotice("");
    setClearing(false);
  }
  async function read(files:File[]) {
    if (!files.length || reading) return;
    setReading(true);
    try {
      if (files.length>32 || files.some(f=>f.size>256*1024)) throw Error("Select up to 32 JSON files of at most 256 KiB each.");
      const docs=await Promise.all(files.map(async f=>JSON.parse(await f.text())));
      const updated=importLog(log,docs);
      edit(updated);
      setNotice("Added "+(updated.entries.length-log.entries.length)+" timed exchange(s).");
    } catch(e) {
      setNotice(e instanceof SyntaxError ? "Select a Skywave timing or field log JSON." :
        e instanceof Error ? e.message : "Could not read these reports.");
    } finally {setReading(false);}
  }
  function save() {
    saveReport("field-log-"+log.entries[0].tag,logReport(log));
    changes.current=false;
    setNotice("Requested a JSON download. Check your downloads before clearing the log.");
  }
  return <FieldContext.Provider value={{log,add:value=>edit(appendEntries(log,[value]))}}>
    <main className="hf-field" aria-label="Field log" aria-hidden={!!show}>
      <div className="hf-wrap">
        <header>
          <div className="hf-brand"><img src="/skywave.svg" alt="" width="28" height="28"/>Skywave <span>/</span> Fireball</div>
          <span>2.7 kHz HF bench</span>
        </header>
        <nav aria-label="Open a bench tool">{sessions.map(([id,Icon,name,hint])=>
          <button key={id} disabled={reading} onClick={()=>{setClearing(false);setShow(id);}}>
            <span><Icon size={19}/><ArrowUpRight size={14}/></span>{name}<small>{hint}</small>
          </button>)}</nav>
        <section className="hf-intro">
          <div>
            <h1 ref={title} tabIndex={-1}>Field log</h1>
            <p>Operator-timed exchanges · Route unverified</p>
          </div>
          <div className="hf-controls">
            <input type="file" multiple hidden accept=".json,application/json" ref={input} onChange={e=>{
              const files=Array.from(e.currentTarget.files??[]);e.currentTarget.value="";void read(files);
            }}/>
            <button disabled={reading} onClick={()=>input.current?.click()}><FolderOpen size={15}/>{reading?"Reading…":"Import JSON"}</button>
            <button disabled={reading||!log.entries.length} onClick={save}><Download size={15}/>Save log</button>
            <button disabled={reading||!log.entries.length&&!log.notes} onClick={()=>setClearing(true)}><RotateCcw size={15}/>New log</button>
          </div>
        </section>
        {notice && <p role="status" className="hf-alert">{notice}</p>}
        {clearing && <div className="hf-alert hf-controls">
          Discard all entries and setup notes?
          <button disabled={reading} onClick={()=>edit(emptyLog)}>Discard</button>
          <button onClick={()=>setClearing(false)}>Keep log</button>
        </div>}
        <div className="hf-overview">
          <dl>
            <div><dt>Delivered</dt><dd>{totals.delivered}<small> / {totals.attempts}</small></dd></div>
            <div><dt>Confirmed bytes</dt><dd>{fmt(totals.bytes)}</dd></div>
            <div><dt>Elapsed time</dt><dd>{totals.seconds.toFixed(1)}<small> s</small></dd></div>
            <div><dt>Overall rate</dt><dd>{totals.seconds?fmt(totals.confirmed_bps):"—"}<small> bit/s</small></dd></div>
            <div><dt>At least 10 kbps</dt><dd>{totals.at_target}<small> / {totals.attempts}</small></dd></div>
          </dl>
          {!log.entries.length ? <section className="hf-instructions">
            <Timer size={24}/>
            <div><h2>Measure a two-way exchange</h2>
              <p>Choose <b>Create WAV</b>, use a fresh seed and save the test burst. Start the timer just before external playback. Check the recorded reply, then choose <b>Add to field log</b>. Use <b>End as failed</b> if no complete receipt arrives.</p>
              <p>You can also import saved timing reports or open a field log here. Start with a wired audio loopback and transmission disabled.</p>
            </div>
          </section> :
          <ol aria-label="Timed exchanges">{log.entries.map((e,i)=>
            <li key={e.tag}>
              <div><b>{i+1}. {modes[e.mode]}</b><code>{e.tag}</code></div>
              <div>{fmt(e.confirmed_bytes)} B<small>{e.frames} frames · {e.file_bytes?"file":"test"}</small></div>
              <span>{e.elapsed_s.toFixed(2)} s</span>
              <div className="hf-bar" aria-hidden="true"><i style={{width:Math.min(100,e.confirmed_bps/130)+"%"}}/></div>
              <b className={e.reason==="stopped"?"hf-fail":e.confirmed_bps>=targetBps?"hf-good":""}>
                {e.reason==="stopped"?"Failed":fmt(e.confirmed_bps)+" bit/s"}
              </b>
            </li>)}</ol>}
          <p>Overall rate counts all recorded time. Failed transfers contribute zero bytes. The marker is 10 kbps. Only the trials you add are included.</p>
        </div>
        <label htmlFor="hf-notes"><BookOpen size={17}/>Setup notes</label>
        <textarea id="hf-notes" maxLength={maxNotes} value={log.notes} disabled={reading}
          onChange={e=>edit({...log,notes:e.target.value})}
          placeholder="Record the path, equipment, filters, levels and SNR reference. Start a new log when conditions change."/>
        <footer>Entries and notes stay in this tab until you save a log. Exports include your notes, content IDs and timing. They omit audio and file contents.</footer>
      </div>
    </main>
    <Bench open={!!show} initialTab={show??"endurance"} fieldLog close={()=>setShow(null)}/>
  </FieldContext.Provider>;
}

createRoot(document.getElementById("root")!).render(<ErrorBoundary><Desk/></ErrorBoundary>);
