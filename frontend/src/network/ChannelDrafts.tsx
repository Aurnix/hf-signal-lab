import {useEffect, useId, useRef, useState} from "react";
import {CopyPlus, Paperclip, X} from "lucide-react";
import {type ChannelDraft} from "./channelDraft";
import {byteLength, uploadSize, utcStamp} from "./channelTools";
import {formatBytes} from "./shared";
import type {Draft, Upload} from "./types";

function Preview({body,files=[]}:{body:string;files?:Upload[]}) {
  return <>
    {body && <p tabIndex={0}>{body}</p>}
    {files.map((f,i)=><small key={i}><Paperclip size={13}/><bdi>{f.name}</bdi> · {formatBytes(uploadSize(f.data))}</small>)}
    {!body && !files.length && <small>Empty draft</small>}
  </>;
}

export function ChannelDrafts({writer,drafts,close}:{writer:ChannelDraft;drafts:Draft[];close:()=>void}) {
  const ref=useRef<HTMLDialogElement>(null);
  const title=useId();
  const [discard,setDiscard]=useState(false);
  const [error,setError]=useState("");
  const latest=drafts.find(d=>d.id===writer.id);
  const local=!!(writer.body || writer.files.length);
  const conflict=writer.conflict;
  const stale=latest && latest.version===writer.version;
  const large=byteLength(writer.body)>32768;
  useEffect(()=>{
    const dialog=ref.current!;
    dialog.showModal();
    return ()=>dialog.close();
  },[]);
  useEffect(()=>setDiscard(false),[latest?.id,latest?.version]);

  function open(saved?:Draft) {
    try {
      writer.open(saved,discard || (conflict && !local));
      close();
    } catch (e) {setError((e as Error).message);}
  }

  async function keepBoth() {
    setError("");
    try {
      await writer.keepBoth();
      close();
    } catch (e) {setError((e as Error).message);}
  }

  return <dialog className="ch-dialog ch-drafts" ref={ref} aria-labelledby={title}
    onKeyDown={e=>e.stopPropagation()} onCancel={e=>{e.preventDefault();if (!writer.copying) close();}}>
    <header>
      <h2 id={title}>{conflict?"Review draft changes":"Saved drafts"}</h2>
      <button className="ch-icon" aria-label="Close drafts" onClick={close} disabled={writer.copying}><X size={17}/></button>
    </header>
    {conflict ? <>
      <p>{stale ? "Waiting for the latest station draft. You can still save a separate copy." :
        latest ? "Another editor changed this draft. Save your version separately to keep both."
        : "This draft may have been sent or deleted elsewhere. Check the conversation before sending another copy."}</p>
      <div className="ch-draft-card" data-active="true">
        <b>This editor</b><Preview body={writer.body} files={writer.files}/>
      </div>
      {latest && !stale && <div className="ch-draft-card">
        <b>Station draft · {utcStamp(latest.updated)}</b>
        <Preview body={latest.body} files={latest.files}/>
      </div>}
      {large && <p role="alert" className="ch-error">Shorten your text to 32 KiB before saving a separate copy.</p>}
      {discard && <p role="alert">Discard the text and files in this editor? The station draft stays unchanged.</p>}
      {error && <p role="alert" className="ch-error">{error}</p>}
      <footer>
        {discard ? <>
          <button className="ch-subtle" onClick={()=>setDiscard(false)}>Go back</button>
          <button className="ch-primary" onClick={()=>open(latest)}>Discard local changes</button>
        </> : <>
          <button className="ch-subtle" disabled={writer.copying || stale}
            onClick={()=>local ? setDiscard(true) : open(latest)}>{latest?"Use station draft":"Clear local copy"}</button>
          {local && <button className="ch-primary" disabled={writer.copying || large} onClick={()=>void keepBoth()}>
            <CopyPlus size={15}/>{writer.copying?"Saving…":latest?"Keep both":"Save as new"}
          </button>}
        </>}
      </footer>
    </> : <>
      <p>Open one draft at a time. Sending it leaves the others saved here.</p>
      {drafts.map(d=>{
        const active=writer.id===d.id && writer.version===d.version;
        return <div key={d.id} className="ch-draft-card" data-active={active}>
          <header><b>{utcStamp(d.updated)}</b>
            {active ? <small>Editing</small> : <button className="ch-subtle" onClick={()=>open(d)}>Open draft</button>}
          </header>
          <Preview body={d.body} files={d.files}/>
        </div>;
      })}
      {!drafts.length && <p>No saved drafts left in this conversation.</p>}
      {error && <p role="alert" className="ch-error">{error}</p>}
    </>}
  </dialog>;
}
