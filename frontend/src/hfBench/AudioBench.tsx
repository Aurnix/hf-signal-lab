import { useEffect, useRef, useState } from "react";
import { ArrowRight, Download, FileAudio2, ScanLine, Upload } from "lucide-react";
import { base64 } from "../network/shared";
import { benchRequest } from "./api";
import { decodeAudio, inspectWav, maxEarlier, readRecordings, saveAudio, saveReport, wavFormat, type Recording } from "./audio";
import { fmt, ImpulseRepair, Measures, NumberField, Observations, Signal, Trace, Waveform } from "./Controls";
import { maxSeed, modes, type Capture, type Generated, type Plan, type Receipt } from "./model";
import { ReceiptGuide, ReceiptReport, ReplyPanel } from "./Receipt";
import { OperatorTimer, TimerStart } from "./OperatorTimer";
import { finishTimer, startTimer, type OperatorRun } from "./timer";
import { PayloadPicker, VerifiedFile } from "./FilePayload";
import { payloadFields, sameSource, validPayload, type Payload } from "./payload";
import type { Runner, Tab } from "./Bench";

interface Props {
  plan:Plan;
  setPlan:(options:Plan)=>void;
  tab:Tab;
  choose:(tab:Tab)=>void;
  enabled:boolean;
  run:Runner;
}
type Clip = Recording & {reference?:Generated; cleanReply?:boolean; selectedAt?:number};
type Reference = Clip & {reference:Generated;payload:Payload};
const wavTypes=".wav,audio/wav,audio/x-wav";

function Earlier({recordings,add,remove}:{
  recordings:Recording[]; add:(files:File[])=>void; remove:(index:number)=>void;
}) {
  const input=useRef<HTMLInputElement>(null);
  return <details className="hb-details hb-prior" key={recordings.length} open={!!recordings.length}>
    <summary>Earlier recordings · {recordings.length} / {maxEarlier}</summary>
    <p>Combine matching captures from one transfer, up to 32 MiB and 180 seconds in total.</p>
    {recordings.map((item,index)=><div key={index}>
      <span>{item.name} · {item.view.seconds.toFixed(1)} s</span>
      <button className="hb-link" onClick={()=>remove(index)}>Remove</button>
    </div>)}
    <input ref={input} hidden type="file" accept={wavTypes} multiple={recordings.length===0}
      onChange={e=>{add(Array.from(e.target.files??[]));e.target.value="";}}/>
    {recordings.length<maxEarlier && <button onClick={()=>input.current?.click()}>Add earlier WAV</button>}
  </details>;
}

function Guide({creating}:{creating:boolean}) {
  return <div className="hb-readout">
    <div className="hb-hero">
      <small className="hb-kicker">{creating?"Reference signal":"Receive check"}</small>
      <h3>{creating?"48":"2.7"} <span>kHz {creating?"mono PCM":"audio channel"}</span></h3>
      <p>{creating?"Generate reproducible synthetic data or carry the exact bytes of a non-private local test file. Keep the original WAV as a clean reference.":
        "Check which frames survived the audio path. The recording alone cannot measure two-way throughput."}</p>
    </div>
    <div className="hb-section">
      <b>Bench checklist</b>
      <ol>
        <li>Create a reference and inspect it directly. Verify that every frame decodes and the content ID matches.</li>
        <li>Record the receive audio separately on an isolated bench setup. Preserve 300–3,000 Hz and leave silence at both ends.</li>
        <li>Choose the original waveform in Inspect WAV. Compare the recording with the clean reference before trying a longer run.</li>
      </ol>
      <p>Skywave never plays the file, monitors a microphone or keys a radio. Closing the bench clears the audio.</p>
    </div>
  </div>;
}

function Created({clip,useClip,start}:{clip:Reference;useClip:()=>void;start?:(r:Generated)=>void}) {
  const r=clip.reference;
  return <div className="hb-readout">
    <div className="hb-section">
      <div className="hb-between"><h3>Reference ready</h3><code>{r.tag}</code></div>
      <p>{modes[r.mode]} · Seed {r.seed} · {r.frames} {r.frames===1?"frame":"frames"} · {fmt(r.payload_bytes)} frame bytes</p>
      {r.file_bytes && <p className="hb-warning">{fmt(r.file_bytes)} file bytes · Unencrypted</p>}
      <Trace clip={clip}/>
      <div className="hb-actions">
        <button className="hb-primary" onClick={()=>saveAudio(clip.name,clip.bytes)}>
          <Download size={15}/>Save WAV</button>
        <button onClick={useClip}>Inspect reference<ArrowRight size={14}/></button>
      </div>
    </div>
    {start && <TimerStart target={r} start={()=>start(r)}/>}
    <div className="hb-section">
      <div className="hb-between"><b>Transmit audio</b><button className="hb-link"
        onClick={()=>saveReport("reference-"+r.tag,r)}><Download size={14}/>Save JSON</button></div>
      <Signal r={r}/>
      <p>Run a clean decode first. The WAV contains one group of frames without a return acknowledgment.</p>
    </div>
  </div>;
}

function Decoded({r,reference,source,inspectReply,addRetry,run}:{
  r:Capture;reference?:Reference;source:Clip;inspectReply:(raw:string)=>void;addRetry:(file:File)=>void;run:Runner;
}) {
  const retry=useRef<HTMLInputElement>(null);
  const ref=reference?.reference;
  const mismatch=!!(ref && r.tag && r.tag!==ref.tag);
  return <div className="hb-readout">
    <div className="hb-hero" data-outcome={r.complete&&!mismatch?"pass":"loss"}>
      <small className="hb-kicker">{source.reference?"Reference check":"Recording"} · {modes[r.mode]}</small>
      <h3>{r.recovered_frames}{!!r.frames && " / "+r.frames} <span>frames</span></h3>
      <b>{r.complete?"Full payload verified":r.frames?"Incomplete transfer":"No valid frames"}</b>
      {r.impulse_repair && <p>Frames recovered by impulse repair in this recording · {r.impulse_repaired_frames}</p>}
      {!!r.prior_captures && <p>Combined across {r.prior_captures+1} recordings. Audio statistics and detections refer to the latest file.</p>}
      {r.tag && <p>Content ID <code>{r.tag}</code></p>}
      {!!(ref && r.tag) && <p className={mismatch?"hb-warning":undefined}>{mismatch?
        "Different content from the current reference ("+ref.tag+").": "Content ID matches the current reference."}</p>}
      <Measures items={[
        ["Frame data",fmt(r.recovered_bytes)+" B"],[r.prior_captures?"Latest file":"Recording",r.seconds.toFixed(2)+" s"],
        ["Input channel",String(r.input_channel)],["Decode time",r.cpu_s.toFixed(2)+" s"],
      ]}/>
    </div>
    <VerifiedFile r={r} run={run}/>
    <ReplyPanel r={r} inspect={ref && ref.mode===r.mode && ref.tag===r.tag && ref.frames===r.frames ? inspectReply : undefined}/>
    {!r.complete && r.reply_b64 && r.prior_captures<maxEarlier && <div className="hb-section">
      <b>Have a retry recording?</b>
      <p>Add the next capture and run Analyze WAV again. The receiver will keep only unique frames verified for this transfer.</p>
      <input ref={retry} hidden type="file" accept={wavTypes} onChange={e=>{
        const file=e.target.files?.[0];
        if (file) addRetry(file);
        e.target.value="";
      }}/>
      <div className="hb-actions"><button onClick={()=>retry.current?.click()}><Upload size={15}/>Add retry WAV</button></div>
    </div>}
    <div className="hb-section">
      <div className="hb-between"><b>Receive audio</b>
        <button className="hb-link" onClick={()=>saveReport("receive-"+(r.tag||"unknown"),{
          ...r, source:source.reference?"reference":"recording",reference_tag:ref?.tag,
        })}><Download size={14}/>Save JSON</button>
      </div>
      <Signal r={r}/>
      {r.transfer_count>1 && <p>{r.transfer_count} transfers detected. Totals refer to the selected transfer.</p>}
      {r.rejected_transfers>0 && <p className="hb-warning">{r.rejected_transfers} candidate transfers rejected.</p>}
      <p>{r.complete?"A complete decode confirms the recovered content. This one-way check excludes radio switching and replies.":
        "Check the waveform, level and recording length. Try inspecting the unmodified reference to isolate recording problems."}</p>
    </div>
    <Observations r={r}/>
  </div>;
}

export function AudioBench({plan,setPlan,tab,choose,enabled,run}:Props) {
  const [seed,setSeed]=useState(42);
  const [frames,setFrames]=useState(6);
  const [payload,setPayload]=useState<Payload>({kind:"synthetic"});
  const [reference,setReference]=useState<Reference>();
  const [clip,setClip]=useState<Clip>();
  const [earlier,setEarlier]=useState<Recording[]>([]);
  const [capture,setCapture]=useState<Capture>();
  const [reply,setReply]=useState(false);
  const [receipt,setReceipt]=useState<Receipt>();
  const [timer,setTimer]=useState<OperatorRun>();
  const input=useRef<HTMLInputElement>(null);
  const result=useRef<HTMLDivElement>(null);
  const analyzeButton=useRef<HTMLButtonElement>(null);
  const creating=tab==="generate";
  const {mode}=plan;
  const changeMode=(value:Plan["mode"])=>setPlan({...plan,mode:value,
    impulse_repair:value==="ofdm256"?plan.impulse_repair:undefined});
  const valid=Number.isInteger(seed) && seed>=0 && seed<=maxSeed && validPayload(payload,mode,frames);
  const settingsMatch=reference && reference.reference.mode===mode && reference.reference.seed===seed &&
    sameSource(reference.payload,payload) && (payload.kind==="file" || reference.reference.frames===frames);
  const timedReply=!creating && reply && timer && timer.target.mode===mode &&
    timer.target.seed===seed && settingsMatch;
  useEffect(()=>{
    if (tab==="generate" ? reference : capture || receipt) result.current?.scrollIntoView({block:"start"});
  },[reference,capture,receipt]);
  useEffect(()=>{setReceipt(undefined);},[mode,seed,frames,payload]);
  useEffect(()=>{setCapture(undefined);},[mode,plan.impulse_repair]);
  useEffect(()=>{
    if (clip && !capture && !receipt) analyzeButton.current?.scrollIntoView({block:"nearest"});
  },[clip,earlier]);
  if (tab!=="generate" && tab!=="analyze") return null;
  function selectSource(isReply:boolean,item?:Clip) {
    setReply(isReply);
    setClip(item);
    setEarlier([]);
    setCapture(undefined);
    setReceipt(undefined);
    choose("analyze");
  }
  function generate() {
    if (!valid || timer) return;
    run(async(signal,update)=>{
      update("Creating reference WAV");
      const r=await benchRequest("generate",{mode,seed,...payloadFields(payload,mode,frames)},signal);
      if (signal.aborted) return;
      const bytes=decodeAudio(r.wav_b64);
      setReference({reference:r,payload,name:"fireball-"+mode+"-"+r.tag+".wav",bytes,view:inspectWav(bytes)});
      if (clip?.reference || clip?.cleanReply) {setClip(undefined);setCapture(undefined);setReceipt(undefined);}
    });
  }
  function inspectReference() {
    if (!reference) return;
    changeMode(reference.reference.mode);
    selectSource(false,reference);
  }
  function useOriginal() {
    if (!reference) return;
    const r=reference.reference;
    changeMode(r.mode);
    setFrames(r.frames);
    setSeed(r.seed);
    setPayload(reference.payload);
  }
  function inspectReply(raw:string) {
    if (!reference) return;
    useOriginal();
    const bytes=decodeAudio(raw);
    selectSource(true,{bytes,view:inspectWav(bytes),cleanReply:true,selectedAt:performance.now(),
      name:"fireball-reply-"+reference.reference.tag+".wav"});
  }
  function openTimedReply() {
    useOriginal();
    selectSource(true);
  }
  function begin(r:Generated) {
    setTimer(startTimer(r,performance.now()));
    openTimedReply();
  }
  function addFiles(files:File[],role:"current"|"earlier"|"retry"="current") {
    if (!files.length) return;
    const selectedAt=performance.now();
    run(async(signal,update)=>{
      update("Checking WAV format");
      const kept=role==="current" || !clip ? [] : [...earlier,clip];
      const added=await readRecordings(files,kept);
      if (signal.aborted) return;
      setCapture(undefined);
      setReceipt(undefined);
      if (role==="earlier") setEarlier([...earlier,...added]);
      else {
        setEarlier(kept);
        setClip({...added[0],selectedAt});
      }
    });
  }
  function analyze() {
    if (!clip || (reply && !valid)) return;
    run(async(signal,update)=>{
      if (reply) {
        update("Checking receipt");
        const r=await benchRequest("receipt",{mode,seed,...payloadFields(payload,mode,frames),wav_b64:base64(clip.bytes)},signal);
        if (!signal.aborted) {
          const checked=performance.now();
          setReceipt(r);
          setTimer(current=>current && finishTimer(current,r,checked,clip.selectedAt??0,!!clip.cleanReply));
        }
        return;
      }
      update(earlier.length?"Combining "+(earlier.length+1)+" recordings":"Decoding "+(clip.reference?"reference":"recording"));
      const r=await benchRequest("analyze",{mode,wav_b64:base64(clip.bytes),
        impulse_repair:plan.impulse_repair,earlier_b64:earlier.map(f=>base64(f.bytes))},signal);
      if (!signal.aborted) setCapture(r);
    });
  }
  const fields=<>
    <PayloadPicker source={payload} select={setPayload} reply={!creating} {...{frames,setFrames,mode,run,enabled}}/>
    <NumberField n={seed} min={0} max={maxSeed} label="Seed" change={setSeed}/>
  </>;
  return <div className="hb-grid">
    <div className="hb-controls">
      <h3>{creating?"Reference burst":"Receive audio"}</h3>
      {!creating && <div className="hb-switch" role="group" aria-label="Recording type">
        <button aria-pressed={!reply} onClick={()=>reply && selectSource(false)}>Data burst</button>
        <button aria-pressed={reply} onClick={()=>!reply && selectSource(true)}>Reply</button>
      </div>}
      <Waveform value={mode} change={changeMode}/>
      {!creating && !reply && mode==="ofdm256" &&
        <ImpulseRepair value={plan.impulse_repair} change={impulse_repair=>setPlan({...plan,impulse_repair})}/>}
      {creating?<>{fields}
        <button className="hb-primary" disabled={!enabled || !valid || !!timer} onClick={generate}>
          <FileAudio2 size={15}/>Create reference</button>
        {timer && <p>Reset the timer before creating another reference.</p>}
        <p>48 kHz, 16-bit mono PCM. Use a new seed for each test so an earlier reply cannot match this payload.</p>
        {reference && !settingsMatch && <p className="hb-warning">The current reference uses earlier settings.</p>}
      </>:<>
        {reply && <>{fields}{reference && <button onClick={useOriginal}>Use original settings</button>}</>}
        <input type="file" hidden accept={wavTypes} ref={input}
          onChange={e=>{addFiles(Array.from(e.target.files??[]));e.target.value="";}}/>
        <button className="hb-drop" disabled={!enabled} onClick={()=>input.current?.click()}
          onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();addFiles(Array.from(e.dataTransfer.files).slice(0,1));}}>
          <Upload size={21}/>{earlier.length?"Replace all WAVs":clip?"Replace WAV":"Choose WAV"}<small>or drop a file here</small>
        </button>
        <p>{wavFormat}</p>
        {!reply && reference && !clip?.reference && <button onClick={inspectReference}>Use clean reference</button>}
        {clip && <Trace clip={clip}/>}
        {clip && !clip.reference && !reply && <Earlier recordings={earlier} add={files=>addFiles(files,"earlier")}
          remove={index=>{setCapture(undefined);setEarlier(earlier.filter((_,i)=>i!==index));choose("analyze");}}/>}
        <button className="hb-primary" ref={analyzeButton} disabled={!enabled || !clip || (reply && !valid)} onClick={analyze}>
          <ScanLine size={15}/>{reply?"Check receipt":"Analyze WAV"}</button>
        <p>Analysis runs locally. JSON reports exclude recordings, file contents and names.</p>
      </>}
    </div>
    <div className="hb-results" ref={result}>
      {timer && <OperatorTimer timer={timer} reset={()=>setTimer(undefined)}
        route={timedReply?undefined:openTimedReply}/>}
      {creating ? reference ? <Created clip={reference} useClip={inspectReference} start={timer?undefined:begin}/> : <Guide creating/> :
        reply ? receipt && clip ? <ReceiptReport r={receipt} clean={!!clip.cleanReply}/> : <ReceiptGuide/> :
        capture && clip ? <Decoded r={capture} addRetry={file=>addFiles([file],"retry")}
          {...{reference,source:clip,inspectReply,run}}/> : <Guide creating={false}/>}
    </div>
  </div>;
}
