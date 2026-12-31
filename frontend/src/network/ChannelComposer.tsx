import {useId, useLayoutEffect, useMemo, useReducer, useRef, useState} from "react";
import {AtSign, FileText, ImagePlus, Paperclip, Send, X} from "lucide-react";
import {useStation} from "./station";
import {formatBytes, readUploads} from "./shared";
import {ChannelDraft,channelWriter,chatDrafts} from "./channelDraft";
import {ChannelDrafts} from "./ChannelDrafts";
import {byteLength, isDM, label, mentionAt, statusLabels, uploadSize} from "./channelTools";
import {PhotoPicker} from "./ChannelPhoto";
import {AttachWeather} from "./WeatherAttachment";
import {photoRoom} from "./channelPhotoTools";

export interface ComposerProps {
  room: string;
  parent?: string;
  people: string[];
  writers: Map<string,ChannelDraft>;
  sent: () => void;
}

export function ChannelComposer(props: ComposerProps) {
  const api = useStation();
  const {room,parent="",writers,people} = props;
  const [writer] = useState(() => channelWriter(writers,api,room,parent));
  const [,render] = useReducer((n:number)=>n+1,0);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const photos = useRef<HTMLInputElement>(null);
  const [photo,setPhoto] = useState<File>();
  const [review,setReview] = useState(false);
  const drafts = useMemo(()=>chatDrafts(api.station.drafts,room,parent),[api.station.drafts,room,parent]);
  const [uploading,setUploading] = useState(false);
  const [error,setError] = useState("");
  const [cursor,setCursor] = useState(-1);
  const [highlight,setHighlight] = useState(0);
  const listId = useId();
  const busy = uploading || writer.sending || writer.copying || !!photo || review;
  const bytes = byteLength(writer.body);
  const tooLong = bytes > 32768;
  const sendable = !tooLong && !busy && !writer.conflict && (!!writer.body.trim() || !!writer.files.length);
  const canReview = !busy && !writer.saving && (!writer.dirty || writer.conflict);
  const otherDrafts = drafts.some(d=>d.id!==writer.id || d.version!==writer.version);
  const draft = writer.body || writer.files.length;
  const token = !isDM(room) && cursor >= 0 ? mentionAt(writer.body,cursor) : null;
  const suggestions = token ? people.filter(c=>c.startsWith(token.prefix)).slice(0,6) : [];
  const selected = Math.min(suggestions.length-1,highlight);
  const placeholder = parent ? "Write a reply" : "Message " + label(room);

  useLayoutEffect(()=>writer.watch(render),[writer]);
  useLayoutEffect(()=>{
    const confirmed=writer.pendingMessage && api.station.messages.find(m=>m.id===writer.pendingMessage &&
      m.sender===api.station.callsign)?.id;
    writer.observe(drafts,confirmed);
  },[writer,drafts,api.station,writer.saving,writer.sending,writer.copying,writer.dirty,writer.version,writer.id]);
  useLayoutEffect(()=>{
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = el.scrollHeight + "px";
  },[writer.body]);

  function selectCall(call: string) {
    if (!token) return;
    const before = writer.body.slice(0,token.start) + "@" + call + " ";
    writer.edit(before + writer.body.slice(token.end));
    setCursor(-1);
    requestAnimationFrame(()=>{
      input.current?.focus();
      input.current?.setSelectionRange(before.length,before.length);
    });
  }

  function addMention() {
    const el = input.current!;
    const before = writer.body.slice(0,el.selectionStart);
    const text = before + (before && !/\s$/.test(before) ? " @" : "@");
    writer.edit(text + writer.body.slice(el.selectionEnd));
    el.focus();
    requestAnimationFrame(()=>{
      input.current?.setSelectionRange(text.length,text.length);
      setCursor(text.length);
    });
  }

  async function attach(list: FileList | null) {
    if (!list?.length || busy) return;
    const incoming = Array.from(list);
    if (picker.current) picker.current.value = "";
    setUploading(true); setError("");
    try {
      const size = incoming.reduce((n,f)=>n+f.size,0);
      if (writer.files.length + incoming.length > 4 || size > photoRoom(writer.files))
        throw Error("Attach up to four files totaling 1 MiB.");
      const files = await readUploads(incoming);
      writer.edit(writer.body,[...writer.files,...files]);
    } catch (e) { setError((e as Error).message); }
    finally { setUploading(false); }
  }

  async function send() {
    if (!sendable) return;
    setError(""); setCursor(-1);
    try {
      const message = await writer.submit();
      if (!message) return;
      if (input.current) {
        props.sent();
        requestAnimationFrame(()=>input.current?.focus());
      }
      api.notify(statusLabels[message.status]+" · "+label(room), "ok");
    } catch (e) { api.notify((e as Error).message,"err"); }
  }

  return <div className="ch-compose" onDragOver={e=>e.preventDefault()}
    onDrop={e=>{e.preventDefault(); void attach(e.dataTransfer.files);}}>
    {writer.conflict && <div className="ch-conflict" role="alert">
      <span>Draft changed elsewhere. Autosave paused.</span>
      <button className="ch-subtle" disabled={!canReview} onClick={()=>setReview(true)}>Review drafts</button>
    </div>}
    {(error || (!writer.conflict && writer.error) || tooLong) && <div role="alert" className="ch-error">
      {error || (tooLong ? "Message exceeds 32 KiB. Shorten it before sending." : writer.error)}
      {!writer.conflict && writer.error && writer.dirty && !tooLong &&
        <button disabled={busy} onClick={()=>void writer.save().catch(()=>{})}>Retry save</button>}
    </div>}
    <div className="ch-write">
      {writer.files.length > 0 && <div className="ch-files">{writer.files.map((f,i)=>
        <button key={i} disabled={busy} title={"Remove "+f.name} aria-label={"Remove "+f.name}
          onClick={()=>{writer.edit(writer.body,writer.files.filter((_,n)=>n!==i));setError("");}}>
          <FileText size={15}/><span>{f.name}</span><small>{formatBytes(uploadSize(f.data))}</small><X size={13}/>
        </button>)}</div>}
      {suggestions.length > 0 && <div className="ch-suggest" id={listId} role="listbox" aria-label="Mention a station">
        {suggestions.map((call,i)=><button key={call} id={listId+i} type="button" role="option" aria-selected={selected===i}
          onMouseDown={e=>e.preventDefault()} onClick={()=>selectCall(call)}>@{call}</button>)}
      </div>}
      <div className="ch-input">
        <input type="file" hidden multiple ref={picker} onChange={e=>void attach(e.currentTarget.files)}/>
        <input type="file" hidden accept="image/jpeg,image/png" ref={photos} onChange={e=>{
          setPhoto(e.currentTarget.files?.[0]);setError("");e.currentTarget.value="";
        }}/>
        <button className="ch-icon" aria-label="Attach files" disabled={busy || writer.files.length>=4}
          title="Attach unchanged files · four files, 1 MiB total" onClick={()=>picker.current?.click()}><Paperclip size={18}/></button>
        <button className="ch-icon" aria-label="Attach photo" disabled={busy || !photoRoom(writer.files)}
          title="Attach photo · preview, HF photo or original" onClick={()=>photos.current?.click()}><ImagePlus size={18}/></button>
        <AttachWeather compact disabled={busy || writer.files.length>=4} add={file=>{
          if(uploadSize(file.data)>photoRoom(writer.files)) {setError("Attachments must total 1 MiB or less.");return;}
          writer.edit(writer.body,[...writer.files,file]);setError("");
        }}/>
        {!isDM(room) && <button className="ch-icon" aria-label="Mention a callsign" title="Mention a callsign"
          disabled={busy} onClick={addMention}><AtSign size={18}/></button>}
        <textarea ref={input} rows={1} aria-label={placeholder} placeholder={placeholder} readOnly={writer.sending || writer.copying}
          aria-controls={suggestions.length ? listId : undefined} aria-activedescendant={selected>=0 ? listId+selected : undefined}
          value={writer.body} onChange={e=>{writer.edit(e.target.value);setCursor(e.target.selectionStart);setHighlight(0);}}
          onClick={e=>setCursor(e.currentTarget.selectionStart)}
          onBlur={e=>{if (e.relatedTarget?.getAttribute("role")!=="option") setCursor(-1);}}
          onPaste={e=>{if (e.clipboardData.files.length) {e.preventDefault(); void attach(e.clipboardData.files);}}}
          onKeyDown={e=>{
            if (e.nativeEvent.isComposing) return;
            if (suggestions.length && ["ArrowDown","ArrowUp","Escape","Enter","Tab"].includes(e.key) && !e.shiftKey) {
              e.preventDefault();
              if (e.key==="Escape") setCursor(-1);
              else if (e.key==="Enter" || e.key==="Tab") selectCall(suggestions[selected]);
              else setHighlight((selected+(e.key==="ArrowUp"?-1:1)+suggestions.length)%suggestions.length);
            } else if (e.key==="Enter" && !e.shiftKey) {
              e.preventDefault();
              if (writer.conflict && canReview) setReview(true);
              else void send();
            }
            else if (["ArrowLeft","ArrowRight","Home","End"].includes(e.key)) setCursor(-1);
          }}/>
        <button className="ch-send" aria-label={parent?"Send reply":"Send message"} title="Send · Enter" disabled={!sendable}
          onClick={()=>void send()}><Send size={16}/></button>
      </div>
    </div>
    <div className="ch-foot">
      <span>{writer.sending ? "Sending…" : uploading ? "Reading files…" : writer.conflict ? "Review before sending" : writer.error ? "Check draft" :
        writer.dirty || writer.saving ? "Saving…" : draft ? "Draft saved" : isDM(room) ? "Direct · no encryption" : "Channel post"}</span>
      {!writer.conflict && !writer.saving && !writer.sending && otherDrafts && <button disabled={!canReview} onClick={()=>setReview(true)}>
        Saved drafts ({drafts.length})
      </button>}
      {bytes > 0 && <span>{formatBytes(bytes)}</span>}<span>Shift + Enter for a new line</span>
    </div>
    {review && <ChannelDrafts writer={writer} drafts={drafts} close={()=>{
      setReview(false);setCursor(-1);setError("");
      requestAnimationFrame(()=>input.current?.focus());
    }}/>}
    {photo && <PhotoPicker file={photo} draft={{room,parent,body:writer.body,files:writer.files}}
      close={()=>setPhoto(undefined)} attach={upload=>{
        writer.edit(writer.body,[...writer.files,upload]);
        setPhoto(undefined);
        requestAnimationFrame(()=>input.current?.focus());
      }}/>}
  </div>;
}
