import {useLayoutEffect, useRef, useState} from "react";
import {ArrowDown, CheckCheck, Clock, CornerDownRight, Download, FileText, Hash, Image, MessageCircle,
  MessagesSquare, Reply, RotateCcw, SmilePlus, X} from "lucide-react";
import {formatBytes, lastLink, newId} from "./shared";
import {useStation} from "./station";
import {WeatherAttachment} from "./WeatherAttachment";
import {channelDelivery, isDM, label, mentionParts, reactions, statusLabels, targetContent, utcStamp,
  type Directory, type threadIndex} from "./channelTools";
import type {Message} from "./types";
import {PhotoViewer,type PhotoTarget} from "./ChannelPhoto";
import {photoCopy,photoName} from "./channelPhotoTools";

export function Avatar({call}: {call:string}) {
  const hash = Array.from(call).reduce((n,c)=>n*31+c.charCodeAt(0),0);
  return <span className="ch-avatar" data-color={hash%5} aria-hidden="true">{call.split("/")[0].slice(-2)}</span>;
}

type Props = {
  room:string;
  index: Directory;
  tree: ReturnType<typeof threadIndex>;
  list: Message[];
  jump: {id:string};
  canPost: boolean;
  thread?: string;
  onThread: (id:string)=>void;
  onJump: (id:string)=>void;
  onCall: (call:string)=>void;
  onRequest: (target:PhotoTarget)=>void;
};

function Delivery({message:m}: {message:Message}) {
  const {retry,notify} = useStation();
  const [busy,setBusy] = useState(false);
  const ack=(m.status==="published" || m.status==="forwarded") && m.handoff;
  const evidence=m.arrival ? lastLink(m) : ack && ack.count===1 ? lastLink({arrival:ack}) : "";
  return <span className="ch-status" data-state={m.status} title={m.delivered_at ? ["Receipt",utcStamp(m.delivered_at),lastLink(m,true)].filter(Boolean).join(" · ") :
    m.error || (ack ? "Latest handoff · "+lastLink({arrival:ack},true)+" · "+utcStamp(ack.at) :
    m.hops.length ? m.hops.join(" → ") : statusLabels[m.status])}>
    {m.status==="delivered" && <CheckCheck size={13}/>}
    {m.status==="queued" && <Clock size={11}/>}
    {channelDelivery(m)}{evidence && " · "+evidence}
    {(m.status==="failed" || m.status==="forwarded") && <button disabled={busy} onClick={async()=>{
      setBusy(true);
      try {await retry(m.id);} catch(e){notify((e as Error).message,"err");} finally {setBusy(false);}
    }}><RotateCcw size={12}/>Retry</button>}
  </span>;
}

const page = 100;
export function ChannelLog({room,index,tree,list,jump,thread,canPost,onThread,onJump,onCall,onRequest}: Props) {
  const api = useStation();
  const me = api.station.callsign;
  const log = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const previousJump = useRef<Props["jump"]>();
  const [older,setOlder] = useState(page);
  const [back,setBack] = useState(false);
  const [picker,setPicker] = useState("");
  const [photo,setPhoto] = useState<PhotoTarget>();
  const [pending,setPending] = useState("");
  const unread = list.find(m=>!m.read && m.status==="received");
  const offset = Math.max(0,list.length-older);

  useLayoutEffect(()=>{
    const box = log.current;
    if (!box) return;
    if (jump.id && previousJump.current!==jump) {
      const pos = list.findIndex(m=>m.id===jump.id);
      if (pos>=0 && pos<offset) {setOlder(list.length-pos+20);return;}
      const el = Array.from(box.querySelectorAll<HTMLElement>("[data-message]")).find(e=>e.dataset.message===jump.id);
      if (el) {
        el.scrollIntoView({block:"center"});
        el.focus({preventScroll:true});
        stick.current = false;
      }
    } else if (stick.current) box.scrollTop = box.scrollHeight;
    previousJump.current = jump;
  },[jump,list,offset]);

  async function reactTo(m:Message, emoji:string) {
    if (pending || index.reactions.get(m.id)?.get(emoji)?.has(me)) return;
    setPending(m.id);
    try {
      await api.send({kind:"reaction",...targetContent(room,m.id),body:emoji,id:newId()});
      setPicker("");
    } catch (e) {api.notify((e as Error).message,"err");}
    finally {setPending("");}
  }

  return <div className="ch-flow">
    <div ref={log} className="ch-log" role="log" tabIndex={0} aria-label={thread?"Thread messages":label(room)+" messages"}
      aria-relevant="additions" onScroll={e=>{
        const box=e.currentTarget;
        stick.current=box.scrollHeight-box.scrollTop-box.clientHeight<52;
        setBack(!stick.current);
      }} onKeyDown={e=>{if (e.key==="Escape" && picker) {e.preventDefault();setPicker("");}}}>
      {offset>0 && <button className="ch-earlier" onClick={()=>{
        const box=log.current!;
        const before=box.scrollHeight;
        stick.current=false;
        setOlder(older+page);
        requestAnimationFrame(()=>{box.scrollTop+=box.scrollHeight-before;});
      }}>Show {Math.min(page,offset)} earlier messages</button>}
      {!list.length && <div className="ch-empty">
        <div className="ch-orbit">{isDM(room) ? <MessageCircle size={32}/> : <Hash size={34}/>}</div>
        <h2>{isDM(room) ? "Message "+room.slice(1) : "Welcome to "+label(room)}</h2>
        <p>{isDM(room) ? "Messages queue at your station until an exchange. A receipt confirms delivery."
          : "No posts at this station yet. Start the conversation here or exchange messages with another station."}</p>
        <button className="ch-subtle" onClick={()=>api.sync(isDM(room)?{to:room.slice(1)}:undefined)}>Open exchange</button>
      </div>}
      {list.slice(offset).map((m,i)=>{
        const prev = i ? list[offset+i-1] : undefined;
        const day = utcStamp(m.created).slice(0,10);
        const newDay = !prev || day!==utcStamp(prev.created).slice(0,10);
        const own = m.sender === me;
        const tokens = mentionParts(m.body);
        const mentioned = !own && tokens.some(t=>t.call===me);
        const parent = tree.byId.get(m.parent);
        const group = tree.threads.get(m.id);
        const count = (group?.length ?? 1)-1;
        const draft = index.drafts.get(room)?.has(m.id);
        const marks = index.reactions.get(m.id);
        const selected = picker===m.id;
        const reply = thread ? "Reply to "+m.sender : "Open thread with "+m.sender;
        return <div key={m.id}>
          {newDay && <div className="ch-day"><span>{day} · UTC</span></div>}
          {unread===m && <div className="ch-day ch-new"><span>Unread</span></div>}
          <article className="ch-message" data-highlight={mentioned} data-message={m.id} data-jump={jump.id===m.id}
            tabIndex={-1} aria-label={"Message from "+m.sender}>
            <Avatar call={m.sender}/>
            <div className="ch-copy">
              <div className="ch-byline">
                {own ? <b>{m.sender} <small>you</small></b> :
                  <button title={"Message "+m.sender} onClick={()=>onCall(m.sender)}>{m.sender}</button>}
                <time title={utcStamp(m.created)} dateTime={new Date(m.created*1000).toISOString()}>{utcStamp(m.created).slice(11,16)}</time>
                {own && <Delivery message={m}/>}
                {!own && m.arrival && <small title={lastLink(m,true)+" · "+utcStamp(m.arrival.at)}>{lastLink(m)}</small>}
              </div>
              {m.parent && <button className="ch-quote" disabled={!parent} onClick={()=>onJump(m.parent)}>
                <CornerDownRight size={13}/><span>{parent ? parent.sender+" · "+(parent.body || parent.files[0]?.name || "Attachment")
                  : "Earlier message unavailable"}</span>
              </button>}
              {m.body && <p className="ch-body">{tokens.map((part,n)=>part.call?
                <mark key={n} data-me={part.call===me}>{part.text}</mark>:part.text)}</p>}
              {m.files.length>0 && <div className="ch-files">{m.files.map((f,n)=>
                photoName(f.name) ? <div className="ch-photo-file" key={n}>
                  <button title={"View photo · "+f.name} aria-label={"View photo "+f.name} onClick={()=>setPhoto({message:m,index:n})}>
                    <Image size={16}/><span>{photoCopy(f.name) || "View photo"} · <bdi>{f.name}</bdi></span><small>{formatBytes(f.size)}</small>
                  </button>
                  <a href={api.fileUrl(m.id,n)} download={f.name} aria-label={"Download "+f.name} title={"Download "+f.name}>
                    <Download size={14}/>
                  </a>
                </div> : <a key={n} href={api.fileUrl(m.id,n)} download={f.name} title={"Download "+f.name}>
                  <FileText size={17}/><span>{f.name}</span><small>{formatBytes(f.size)}</small><Download size={14}/>
                </a>)}
                {m.files.map((f,n)=>/\.wx2$/i.test(f.name) && <WeatherAttachment key={"wx"+n} message={m} index={n}/>)}
              </div>}
              {m.error && <small className="ch-error">{m.error}</small>}
              {marks && <div className="ch-marks">{Array.from(marks).map(([emoji,calls])=>
                <button key={emoji} title={[...calls].join(", ")} disabled={!canPost || !!pending || calls.has(me)}
                  data-own={calls.has(me)} onClick={()=>void reactTo(m,emoji)}>{emoji} <small>{calls.size}</small></button>)}</div>}
              {!thread && (count>0 || draft) && <button className="ch-thread-link" onClick={()=>onThread(m.id)}>
                <MessagesSquare size={14}/>{count>0 && count+(count===1?" reply":" replies")}{draft && " · Draft reply"}
              </button>}
              {thread && thread===m.id && <small className="ch-reply-to">Replying to {m.sender}</small>}
              {selected && <div className="ch-emojis" role="group" aria-label="Add a reaction">
                {reactions.map(emoji=><button key={emoji} disabled={!!pending || marks?.get(emoji)?.has(me)}
                  aria-label={"React "+emoji} onClick={()=>void reactTo(m,emoji)}>{emoji}</button>)}
                <button aria-label="Close reactions" onClick={()=>setPicker("")}><X size={14}/></button>
              </div>}
            </div>
            {canPost && <div className="ch-actions">
              <button className="ch-icon" aria-label={"React to "+m.sender} aria-expanded={selected} title="Add reaction"
                onClick={()=>setPicker(selected?"":m.id)}><SmilePlus size={16}/></button>
              <button className="ch-icon" aria-label={reply} title={reply}
                onClick={()=>onThread(m.id)}><Reply size={16}/></button>
            </div>}
          </article>
        </div>;
      })}
    </div>
    {back && <button className="ch-latest" onClick={()=>{
      log.current!.scrollTop=log.current!.scrollHeight;stick.current=true;setBack(false);
    }}><ArrowDown size={14}/>Latest</button>}
    {photo && <PhotoViewer target={photo} close={()=>setPhoto(undefined)}
      request={canPost && photo.message.sender!==me && photoCopy(photo.message.files[photo.index].name)
        ? ()=>onRequest(photo) : undefined}/>}
  </div>;
}
