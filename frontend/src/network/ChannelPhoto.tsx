import {useEffect, useRef, useState} from "react";
import {Clock3, Download, Reply, X} from "lucide-react";
import {formatBytes} from "./shared";
import {useStation} from "./station";
import {decodePhoto, paintPhoto, photoCopy, photoModes, photoRoom, preparePhoto, storedPhoto,
  type PhotoMode} from "./channelPhotoTools";
import {isDM, targetContent} from "./channelTools";
import type {Estimate, Message, Upload} from "./types";

function usePhotoDialog() {
  const el=useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    const dialog=el.current!;
    dialog.showModal();
    return ()=>dialog.close();
  },[]);
  return el;
}

type Draft = {room:string; parent:string; body:string; files:Upload[]};
type Ready = Awaited<ReturnType<typeof preparePhoto>>;

function PhotoEstimate({draft,upload}:{draft:Draft;upload:Upload}) {
  const {estimate}=useStation();
  const [value,setValue]=useState<Estimate>();
  const [error,setError]=useState("");
  const {room,parent,body,files}=draft;
  useEffect(()=>{
    let active=true;
    setValue(undefined);
    setError("");
    const timer=setTimeout(()=>{
      estimate({kind:isDM(room)?"dm":"post",...targetContent(room,parent),body,files:[...files,upload]})
        .then(v=>{if (active) setValue(v);})
        .catch(e=>{if (active) setError(e.message || "Estimate unavailable.");});
    },250);
    return ()=>{active=false;clearTimeout(timer);};
  },[room,parent,body,files,upload,estimate]);
  return <div className="ch-airtime" role="status">
    <Clock3 size={17}/>
    <div>{value ? <>
      <b>~{value.seconds.toFixed(1)} s HF</b> · {formatBytes(value.wire_bytes)} on wire · {value.chunks} packet{value.chunks===1?"":"s"}
      <small>Whole draft · first attempt at +{value.snr_db} dB, MCS {value.mcs}, {value.turnaround_ms} ms turn.
        Includes link ACKs. Excludes retries and network receipts.</small>
      {value.wire_bytes>32768 && <small className="ch-photo-limit">
        Over the 32 KiB HF limit. Use HF resume, wideband, local copy or Files.
      </small>}
    </> : error ? "HF estimate unavailable. "+error : "Estimating this draft…"}</div>
  </div>;
}

function Selection({file,mode,draft,attach}:{file:File;mode:PhotoMode;draft:Draft;attach:(upload:Upload)=>void}) {
  const ref=useRef<HTMLCanvasElement>(null);
  const [result,setResult]=useState<Ready>();
  const [error,setError]=useState("");
  const remaining=photoRoom(draft.files);
  useEffect(()=>{
    const controller=new AbortController();
    const signal=controller.signal;
    async function render() {
      const ready=await preparePhoto(file,mode,remaining,signal);
      const {image}=await decodePhoto(ready.output,signal);
      try {
        if (signal.aborted) return;
        paintPhoto(ref.current!,image,1024);
        setResult(ready);
      } finally {image.close();}
    }
    void render().catch(e=>{if (!signal.aborted) setError(e.message);});
    return ()=>controller.abort();
  },[file,mode,remaining]);
  const saved=result ? file.size-result.output.size : 0;
  return <>
    <div className="ch-photo-image">
      <canvas hidden={!result} ref={ref} role="img" aria-label={"Selected "+photoModes[mode].label}/>
      {!result && (error ? <p role="alert" className="ch-error">{error}</p> : <p role="status">Preparing locally…</p>)}
    </div>
    {result && <>
      <div className="ch-photo-size">
        <b>{formatBytes(result.output.size)}</b> · {result.width} × {result.height} px
        {mode!=="original" && <span data-smaller={saved>0}>{saved>0 ? formatBytes(saved)+" saved" :
          saved<0 ? formatBytes(-saved)+" larger" : "Same size"}</span>}
      </div>
      <PhotoEstimate draft={draft} upload={result.upload}/>
      <small>{mode==="original" ? "Original bytes may include location and camera metadata." :
        "JPEG copy only. Transparency becomes white. Keep the original for any later requests."}</small>
    </>}
    <footer>
      <small>{formatBytes(remaining)} available · {4-draft.files.length} file slot{draft.files.length===3?"":"s"}</small>
      <button className="ch-primary" disabled={!result} onClick={()=>result && attach(result.upload)}>
        Add {mode==="hf" ? "HF photo" : photoModes[mode].label.toLowerCase()} to draft
      </button>
    </footer>
  </>;
}

export function PhotoPicker({file,draft,attach,close}:{file:File;draft:Draft;attach:(upload:Upload)=>void;close:()=>void}) {
  const [mode,setMode]=useState<PhotoMode>("preview");
  const dialog=usePhotoDialog();
  const remaining=photoRoom(draft.files);
  const tooBig=file.size>remaining;
  return <dialog className="ch-dialog ch-photo" ref={dialog} aria-label="Attach photo"
    onCancel={e=>{e.preventDefault();close();}} onKeyDown={e=>e.stopPropagation()}>
    <div className="ch-photo-grid">
      <header><h2>Attach photo</h2><button className="ch-icon" onClick={close} aria-label="Cancel"><X size={18}/></button></header>
      <p><bdi>{file.name}</bdi> · {formatBytes(file.size)}</p>
      <div className="ch-photo-modes" role="group" aria-label="Photo size">
        {(Object.keys(photoModes) as PhotoMode[]).map(key=>
          <button key={key} aria-pressed={mode===key} disabled={key==="original" && tooBig} onClick={()=>setMode(key)}>
            {photoModes[key].label}
            <small>{key==="original" ? tooBig ? "Over limit" : "Full file" : "≤ "+formatBytes(photoModes[key].bytes)}</small>
          </button>)}
      </div>
      <Selection key={mode} file={file} mode={mode} draft={draft} attach={attach}/>
    </div>
  </dialog>;
}

export type PhotoTarget = {message:Message; index:number};
export function PhotoViewer({target,request,close}:{target:PhotoTarget;request?:()=>void;close:()=>void}) {
  const {fileUrl}=useStation();
  const {message,index}=target;
  const file=message.files[index];
  const url=fileUrl(message.id,index);
  const dialog=usePhotoDialog();
  const canvas=useRef<HTMLCanvasElement>(null);
  const [size,setSize]=useState("");
  const [error,setError]=useState("");
  useEffect(()=>{
    const controller=new AbortController();
    const signal=controller.signal;
    async function preview() {
      const blob=await storedPhoto(url,file.size,signal);
      const {image}=await decodePhoto(blob,signal);
      try {
        if (signal.aborted) return;
        paintPhoto(canvas.current!,image,1920);
        setSize(image.width+" × "+image.height+" px");
      } finally { image.close(); }
    }
    void preview().catch(e=>{if (!signal.aborted) setError(e.message);});
    return ()=>controller.abort();
  },[url,file.size]);
  return <dialog className="ch-dialog ch-photo ch-photo-viewer" ref={dialog} aria-label="View photo"
    onCancel={e=>{e.preventDefault();close();}} onKeyDown={e=>e.stopPropagation()}>
    <div className="ch-photo-grid">
      <header>
        <h2>{photoCopy(file.name) || "Photo"} · {message.sender}</h2>
        <button className="ch-icon" aria-label="Close photo" onClick={close}><X size={18}/></button>
      </header>
      <div className="ch-photo-image">
        <canvas hidden={!size} ref={canvas} role="img" aria-label={file.name}/>
        {!size && (error ? <p role="alert" className="ch-error">{error}</p> : <p role="status">Opening photo…</p>)}
      </div>
      <p><bdi>{file.name}</bdi> · {formatBytes(file.size)}{size && " · "+size}</p>
      {request && size && <small>Requesting the original prepares a reply for you to review.</small>}
      <footer>
        <a href={url} download={file.name}><Download size={15}/>Download</a>
        {request && size && <button className="ch-primary" onClick={()=>{close();request();}}><Reply size={15}/>Request original</button>}
      </footer>
    </div>
  </dialog>;
}
