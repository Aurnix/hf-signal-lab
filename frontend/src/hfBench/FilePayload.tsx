import { useRef } from "react";
import { Download, FileUp } from "lucide-react";
import type { Runner } from "./Bench";
import { saveData } from "./audio";
import { fmt, NumberField } from "./Controls";
import type { Capture, Mode } from "./model";
import { capacity, fileFrames, hasVerifiedFile, readLocalFile, verifiedDownload, type Payload } from "./payload";
import { maxWavFrames } from "./timer";

interface Props {
  source:Payload;select:(p:Payload)=>void;
  frames:number;setFrames:(n:number)=>void;
  mode:Mode;reply:boolean;run:Runner;enabled:boolean;
}

export function PayloadPicker({source,select,frames,setFrames,mode,reply,run,enabled}:Props) {
  const input=useRef<HTMLInputElement>(null);
  const local=source.kind==="file";
  const limit=capacity(mode);
  const file=local?source.file:undefined;
  function read(selected?:File) {
    if (!selected) return;
    run(async(signal,update)=>{
      update("Checking file size");
      select({kind:"file"});
      const file=await readLocalFile(selected,mode);
      if (!signal.aborted) select({kind:"file",file});
    });
  }
  return <>
    <div className="hb-switch" role="group" aria-label={reply?"Original payload":"Payload"}>
      <button aria-pressed={!local} onClick={()=>local && select({kind:"synthetic"})}>Synthetic</button>
      <button aria-pressed={local} onClick={()=>!local && select({kind:"file"})}>Local file</button>
    </div>
    {local ? <>
      <p className="hb-warning">Unencrypted. Use non-private test files only. Anyone with the WAV can recover the contents.</p>
      <input type="file" hidden ref={input} onChange={e=>{read(e.target.files?.[0]);e.target.value="";}}/>
      <button disabled={!enabled} onClick={()=>input.current?.click()}>
        <FileUp size={15}/>{file?"Change file":reply?"Choose original file":"Choose test file"}</button>
      <p>{file && <><b>{file.name}</b><br/>{fmt(file.bytes.length)} B · {file.bytes.length>limit ?
        <span className="hb-warning">Over capacity</span> : fileFrames(mode,file.bytes.length)===1 ?
          "1 frame" : fileFrames(mode,file.bytes.length)+" frames"}<br/></>}
        {fmt(limit)} B max · {reply?"Use the exact original bytes.":"No filename or compression added."}</p>
    </> : <NumberField n={frames} min={1} max={maxWavFrames} label="Frames (1–64)" change={setFrames}/>}
  </>;
}

export function VerifiedFile({r,run}:{r:Capture;run:Runner}) {
  if (!hasVerifiedFile(r)) return null;
  function download() {
    run(async()=>{
      const {name,blob}=verifiedDownload(r);
      saveData(name,blob);
    });
  }
  return <div className="hb-section">
    <div className="hb-between"><b>Verified file · {fmt(r.file_bytes!)} B</b>
      <button onClick={download}><Download size={15}/>Save verified bytes (.bin)</button></div>
    <p>BLAKE2s-128 · <code>{r.file_tag}</code></p>
    <p>The digest verifies content integrity. It cannot identify the sender. Nothing opens or imports automatically.</p>
  </div>;
}
