import {useEffect, useId, useMemo, useRef, useState} from "react";
import {ArrowLeft, AtSign, CheckCheck, ChevronDown, ChevronRight, Hash, Inbox, LogOut,
  Mail, Menu, MessageCircle, PencilLine, Plus, Radio, Search, Users, X} from "lucide-react";
import {useWorkspaceRef, useWorkspaceState} from "../workspace";
import {useStation} from "./station";
import {validCall} from "./shared";
import {directory, isDM, label, messageRoom, searchMessages, slugPattern, threadIndex, utcStamp} from "./channelTools";
import {Avatar, ChannelLog} from "./ChannelLog";
import {ChannelComposer} from "./ChannelComposer";
import {channelWriter,visibleDrafts,type ChannelDraft} from "./channelDraft";
import type {PhotoTarget} from "./ChannelPhoto";
import "./channels.css";

type ChannelAction = {type:"dm"} | {type:"join"; group?:string} | {type:"leave"; key:string};

function ChannelDialog({action,dismiss,open}: {action:ChannelAction;dismiss:()=>void;open:(key:string)=>void}) {
  const api = useStation();
  const el = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [group,setGroup] = useState(action.type==="join" ? action.group ?? "" : "");
  const [slug,setSlug] = useState("");
  const [about,setAbout] = useState("");
  const [call,setCall] = useState("");
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const topic = group.trim()+"/"+slug.trim();
  const existing = api.station.topics.find(t=>t.topic===topic);
  const recipient = call.trim().toUpperCase();
  const valid = action.type==="dm" ? validCall(recipient) && recipient!==api.station.callsign :
    action.type==="leave" || (slugPattern.test(group.trim()) && slugPattern.test(slug.trim()));
  const contacts = api.station.contacts.filter(c=>c.call!==api.station.callsign &&
    [c.call,c.name].join(" ").toUpperCase().includes(recipient));
  useEffect(()=>{
    el.current?.showModal();
    el.current?.querySelector("input")?.focus();
    return ()=>el.current?.close();
  },[]);
  async function submit() {
    if (!valid || busy) return;
    setBusy(true); setError("");
    try {
      if (action.type==="leave") {
        await api.leave(action.key);
        open(api.station.topics.find(t=>t.joined && t.topic!==action.key)?.topic ?? "");
      } else if (action.type==="dm") open("@"+recipient);
      else {
        if (!existing?.joined) await api.join(topic,existing?.description || about.trim());
        open(topic);
      }
      dismiss();
    } catch(e){ setError((e as Error).message); setBusy(false); }
  }
  return <dialog className="ch-dialog" ref={el} aria-labelledby={title}
    onCancel={e=>{e.preventDefault();if (!busy) dismiss();}}>
    <form onSubmit={e=>{e.preventDefault();void submit();}}>
      <header><h2 id={title}>{action.type==="dm" ? "New direct message" :
        action.type==="leave" ? "Leave "+label(action.key)+"?" : "Join or create a channel"}</h2>
        <button type="button" className="ch-icon" disabled={busy} onClick={dismiss} aria-label="Close"><X size={18}/></button>
      </header>
      {action.type==="dm" ? <>
        <label>Station callsign<input placeholder="Enter a callsign" value={call} autoComplete="off" maxLength={8}
          onChange={e=>setCall(e.target.value.toUpperCase())}/></label>
        <p>{recipient===api.station.callsign ? "Choose a different station." : "Use 1–8 letters, numbers, / or -."}</p>
        {contacts.length>0 && <div className="ch-choices">{contacts.map(c=>
          <button type="button" key={c.call} aria-pressed={recipient===c.call} onClick={()=>setCall(c.call)}>
            <Avatar call={c.call}/><b>{c.call}</b><span>{c.name}</span>
          </button>)}</div>}
      </> : action.type==="join" ? <>
        <p>Use the same community and channel names as the other stations. New names create a channel locally.</p>
        <div className="ch-pair">
          <label>Community<input placeholder="skywave" maxLength={32} value={group}
            onChange={e=>{setGroup(e.target.value.toLowerCase());setAbout("");}}/></label>
          <label>Channel<input placeholder="general" value={slug} maxLength={32}
            onChange={e=>{setSlug(e.target.value.toLowerCase().replace(/^#/,""));setAbout("");}}/></label>
        </div>
        {!valid && <p>Begin with a letter or number. Use lowercase letters, numbers, hyphens or underscores.</p>}
        {!existing ? <label>Description · optional<input maxLength={180} value={about} placeholder="What belongs here?"
          onChange={e=>setAbout(e.target.value)}/></label> : existing.description && <p>{existing.description}</p>}
        {api.station.topics.length>0 && <div className="ch-choices">
          {api.station.topics.map(t=><button type="button" key={t.topic} aria-pressed={topic===t.topic}
            onClick={()=>{const [g,s]=t.topic.split("/");setGroup(g);setSlug(s);setAbout("");}}>
            <Hash size={14}/><b>{t.topic}</b><span>{t.joined?"Joined":"Known channel"}</span>
          </button>)}
        </div>}
      </> : <p>You can rejoin {action.key} later from the channel directory.</p>}
      {error && <p className="ch-error" role="alert">{error}</p>}
      <footer>
        <button type="button" className="ch-subtle" disabled={busy} onClick={dismiss}>Cancel</button>
        <button type="submit" className="ch-primary" disabled={!valid || busy}>
          {busy ? "Working…" : action.type==="dm" ? "Open conversation" : action.type==="leave" ? "Leave channel" :
            existing?.joined ? "Open channel" : existing ? "Join channel" : "Create channel"}
        </button>
      </footer>
    </form>
  </dialog>;
}

function Count({n}:{n:number}) {
  return n ? <span className="ch-count" aria-label={n+" unread"}>{n>99?"99+":n}</span> : null;
}

export function Channels() {
  const api = useStation();
  const me = api.station.callsign;
  return <ChannelSpace key={me}/>;
}

function ChannelSpace() {
  const api = useStation();
  const {station,target,clearTarget,notify} = api;
  const me = station.callsign;
  const index = useMemo(()=>directory(station),[station]);
  const writers = useWorkspaceRef("channel-writers."+me,new Map<string,ChannelDraft>()).current;
  const [room,setRoom] = useWorkspaceState("channel-room."+me,station.topics.find(t=>t.joined)?.topic ?? "");
  const [pane,setPane] = useState<"feed"|"directory"|"side">(room?"feed":"directory");
  const [side,setSide] = useState<"members"|"thread"|"search"|null>("members");
  const [thread,setThread] = useState("");
  const [jump,setJump] = useState({id:""});
  const [threadJump,setThreadJump] = useState({id:""});
  const [collapsed,setCollapsed] = useState<string[]>([]);
  const [modal,setModal] = useState<ChannelAction|null>(null);
  const [query,setQuery] = useState("");
  const [mentions,setMentions] = useState(false);
  const [here,setHere] = useState(false);
  const [limit,setLimit] = useState(40);
  const [marking,setMarking] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const center = useRef<HTMLElement>(null);
  const discussion = useRef<HTMLElement>(null);
  const topic = station.topics.find(t=>t.topic===room);
  const dm = isDM(room);
  const writable = dm || !!topic?.joined;
  const list = useMemo(()=>index.rooms.get(room)??[],[index,room]);
  const tree = useMemo(()=>threadIndex(list),[list]);
  const threadRoot = tree.roots.get(thread);
  const replies = threadRoot ? tree.threads.get(threadRoot) : undefined;
  const contacts = useMemo(()=>new Map(station.contacts.map(c=>[c.call,c])),[station.contacts]);
  const people = useMemo(()=>{
    const calls = new Set(list.map(m=>m.sender));
    if (writable) calls.add(me);
    if (dm) calls.add(room.slice(1));
    return [...calls].sort((a,b)=>a.localeCompare(b));
  },[list,me,dm,writable,room]);
  const suggestions = useMemo(()=>[...new Set([...people,...contacts.keys()])].filter(c=>c!==me),[people,contacts,me]);
  const unread = index.unread.get(room) ?? [];
  const drafts = visibleDrafts(index.drafts,writers.values());
  const peers = [...new Set([...(dm?[room]:[]),...index.peers,...[...drafts.keys()].filter(isDM)])];
  const results = useMemo(()=>side==="search" ? searchMessages(here ? list : [...index.entries.values()],query,mentions?me:"") : [],
    [index,list,side,query,here,mentions,me]);
  const heading = room ? label(room) : "Channels";
  const peer = dm ? contacts.get(room.slice(1)) : undefined;
  const subtitle = dm ? peer?.name || "Direct message" : [room.split("/")[0],topic?.description].filter(Boolean).join(" · ");

  function focus(ref:typeof center) {
    requestAnimationFrame(()=>ref.current?.focus({preventScroll:true}));
  }
  function open(key:string,id="") {
    setRoom(key);setJump({id});setThread("");setThreadJump({id:""});
    setCollapsed(old=>old.filter(g=>g!==key.split("/")[0]));
    setPane(key?"feed":"directory");setSide("members");
    focus(key?center:sidebar);
  }
  useEffect(()=>{
    if (!target) return;
    if (validCall(target) && target!==me) open("@"+target.toUpperCase());
    clearTarget();
  },[target,clearTarget,me]);

  function showSide(tab:"search"|"members"|"thread") {
    setSide(tab);setPane("side");
    requestAnimationFrame(()=>{
      if (tab==="search") {search.current?.focus();search.current?.select();}
      else if (tab==="thread") discussion.current?.querySelector("textarea")?.focus();
      else discussion.current?.focus();
    });
  }
  function showThread(id:string) {
    setThread(id);setThreadJump({id});showSide("thread");
  }
  function requestPhoto({message,index}:PhotoTarget) {
    const draft=channelWriter(writers,api,room,message.id);
    if (!draft.requestOriginal(message.sender,index))
      notify("This thread already has a reply. Finish it before requesting a photo.","info");
    showThread(message.id);
  }
  function closePanel() {
    setPane(room?"feed":"directory");setSide(null);focus(room?center:sidebar);
  }
  function dmWith(call:string) {
    if (call!==me && validCall(call)) open("@"+call);
  }
  async function markRead() {
    const ids = [...unread];
    setMarking(true);
    try {for (let i=0;i<ids.length;i+=5000) await api.flag(ids.slice(i,i+5000),{read:true});}
    catch(e){notify((e as Error).message,"err");}
    finally {setMarking(false);}
  }
  function latest(ref:typeof center) {
    requestAnimationFrame(()=>{
      const box = ref.current?.querySelector(".ch-log");
      if (box) box.scrollTop=box.scrollHeight;
    });
  }
  function row(key:string) {
    const call = key.slice(1);
    return <button className="ch-room" key={key} title={key} aria-current={room===key?"page":undefined}
      onClick={()=>open(key)}>
      {isDM(key) ? <Avatar call={call}/> : <Hash size={17}/>}
      <span>{isDM(key)?call:key.split("/")[1]}</span>
      {drafts.has(key) && <PencilLine size={13} aria-label="Draft"/>}
      <Count n={index.unread.get(key)?.length??0}/>
    </button>;
  }
  const feedProps = {room,index:{...index,drafts},tree,canPost:writable,onThread:showThread,onCall:dmWith,onRequest:requestPhoto};
  const composerProps = {writers,room,people:suggestions};

  return <div className="ch-shell" onKeyDown={e=>{
    if (modal || e.defaultPrevented) return;
    if (e.key==="Escape" && (pane!=="feed" || side==="search" || side==="thread")) {
      e.preventDefault();closePanel();
    }
    if (room && e.key==="/" && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) {
      e.preventDefault();showSide("search");
    }
  }}>
    <div className="ch-grid" data-pane={pane} data-side={!!side && !!room}>
      <nav className="ch-nav" aria-label="Channel directory" tabIndex={-1} ref={sidebar}>
        <header className="ch-heading">
          <Radio size={20}/><h2>Channels</h2>
          <button className="ch-icon" title="Join or create a channel" aria-label="Join or create a channel"
            onClick={()=>setModal({type:"join"})}><Plus size={19}/></button>
        </header>
        <div className="ch-scroll">
          {[...index.groups].map(([group,keys])=>{
            const hidden = collapsed.includes(group);
            return <section key={group}>
              <div className="ch-group">
                <button aria-expanded={!hidden} onClick={()=>setCollapsed(hidden ? collapsed.filter(x=>x!==group) : [...collapsed,group])}>
                  {hidden ? <ChevronRight size={15}/> : <ChevronDown size={15}/>}<span>{group}</span>
                  {hidden && <Count n={keys.reduce((n,key)=>n+(index.unread.get(key)?.length??0),0)}/>}
                </button>
                <button className="ch-icon" aria-label={"New channel in "+group} title={"New channel in "+group}
                  onClick={()=>setModal({type:"join",group})}><Plus size={15}/></button>
              </div>
              {!hidden && keys.map(row)}
            </section>;
          })}
          <button className="ch-nav-add" onClick={()=>setModal({type:"join"})}><Plus size={15}/>Join or create</button>
          <div className="ch-group"><b>Direct messages</b>
            <button className="ch-icon" aria-label="New direct message" title="New direct message" onClick={()=>setModal({type:"dm"})}>
              <PencilLine size={16}/>
            </button>
          </div>
          {peers.map(row)}
          {!peers.length && <button className="ch-nav-add" onClick={()=>setModal({type:"dm"})}>
            <MessageCircle size={15}/>Message a callsign
          </button>}
        </div>
        <div className="ch-station"><Avatar call={me}/><div><b>{me}</b><small>Your station</small></div>
          <button className="ch-icon" title="Open exchange" aria-label="Open exchange"
            onClick={()=>api.sync(dm?{to:room.slice(1)}:undefined)}><Inbox size={18}/></button>
        </div>
      </nav>

      <section className="ch-feed" ref={center} tabIndex={-1} aria-label={heading}>
        <header className="ch-heading">
          <button className="ch-icon ch-menu" aria-label="Show conversations" onClick={()=>{setPane("directory");focus(sidebar);}}><Menu size={19}/></button>
          {dm ? <AtSign size={20}/> : <Hash size={20}/>}
          <div className="ch-title"><h2>{heading.replace(/^[@#]/,"")}</h2><small title={subtitle}>{subtitle}</small></div>
          {!!room && <>
            <button className="ch-icon" title="Search messages · /" aria-label="Search messages"
              onClick={()=>showSide("search")}><Search size={18}/></button>
            <button className="ch-icon" title="Participants" aria-label="Participants"
              onClick={()=>showSide("members")}><Users size={18}/></button>
            {dm ? <button className="ch-icon" title="Write station mail" aria-label="Write station mail"
              onClick={()=>api.openMail(room.slice(1))}><Mail size={17}/></button> :
              topic?.joined && <button className="ch-icon" title="Leave channel" aria-label="Leave channel"
                onClick={()=>setModal({type:"leave",key:room})}><LogOut size={16}/></button>}
          </>}
        </header>
        {!room ? <div className="ch-empty"><div className="ch-orbit"><Radio size={34}/></div>
          <h2>Find a conversation</h2><p>Join a shared channel or start a direct message with a station callsign.</p>
          <button className="ch-primary" onClick={()=>setModal({type:"join"})}>Join or create a channel</button>
        </div> : <>
          {unread.length>0 && <div className="ch-unread">
            <button onClick={()=>setJump({id:list.find(m=>!m.read && m.status==="received")?.id??""})}>
              {unread.length} unread
            </button>
            <button disabled={marking} onClick={markRead}><CheckCheck size={15}/>Mark read</button>
          </div>}
          <ChannelLog key={room} {...feedProps} list={list} jump={jump} onJump={id=>setJump({id})}/>
          {writable ? <ChannelComposer key={"main:"+room} {...composerProps} sent={()=>latest(center)}/> :
            <button className="ch-subtle" onClick={()=>api.join(room).catch(e=>notify(e.message,"err"))}>Join {heading} to post</button>}
        </>}
      </section>

      {!!room && side && <aside className="ch-side" data-panel={side} ref={discussion} tabIndex={-1}>
        <header className="ch-heading">
          <button className="ch-icon ch-back" aria-label="Back to conversation" onClick={closePanel}><ArrowLeft size={17}/></button>
          <h3>{side==="thread"?"Thread":side==="search"?"Search":"Participants · "+people.length}</h3>
          <button className="ch-icon ch-close" aria-label="Close panel" onClick={closePanel}><X size={17}/></button>
        </header>
        {side==="members" ? <div className="ch-scroll">
          <p className="ch-info">Last heard is station-wide. Times are UTC.</p>
          {people.map(call=>{
            const contact = contacts.get(call);
            return <div key={call} className="ch-person">
              <Avatar call={call}/><div><b>{call}{call===me && " · you"}</b>
                {contact?.name && <small>{contact.name}</small>}
                {call!==me && <small>{contact?.last_heard ? utcStamp(contact.last_heard).slice(0,16) : "Last heard unknown"}</small>}
              </div>
              {call!==me && <>
                {!dm && <button className="ch-icon" title="Direct message" aria-label={"Message "+call} onClick={()=>dmWith(call)}><MessageCircle size={16}/></button>}
                <button className="ch-icon" title="Station mail" aria-label={"Mail "+call} onClick={()=>api.openMail(call)}><Mail size={16}/></button>
              </>}
            </div>;
          })}
          <button className="ch-subtle" onClick={()=>setModal({type:"dm"})}><Plus size={14}/>Message a callsign</button>
        </div> : side==="search" ? <>
          <div className="ch-search">
            <input ref={search} type="search" aria-label="Search conversations" placeholder="Call, text or filename"
              value={query} onChange={e=>{setQuery(e.target.value);setLimit(40);}}/>
            <div><button aria-pressed={here} onClick={()=>setHere(!here)}>This chat</button>
              <button aria-pressed={mentions} onClick={()=>setMentions(!mentions)}><AtSign size={13}/>Mentions</button></div>
          </div>
          <div className="ch-scroll">
            <p className="ch-info" role="status">{results.length ? results.length+" messages · newest first" : "No matching messages at this station."}</p>
            {results.slice(0,limit).map(m=>{
              const key=messageRoom(m,me);
              return <button className="ch-hit" key={m.id} onClick={()=>open(key,m.id)}>
                <small>{key} · {utcStamp(m.created)}</small><b>{m.sender}</b><span>{m.body || m.files[0]?.name}</span>
              </button>;
            })}
            {results.length>limit && <button className="ch-subtle" onClick={()=>setLimit(limit+40)}>Show more</button>}
          </div>
        </> : replies ? <>
          <ChannelLog key={"thread:"+threadRoot} {...feedProps} list={replies} thread={thread} jump={threadJump}
            onJump={id=>setThreadJump({id})}/>
          {writable && <ChannelComposer key={"reply:"+thread} {...composerProps} parent={thread} sent={()=>latest(discussion)}/>}
        </> : <p className="ch-info">This thread is no longer available.</p>}
      </aside>}
    </div>
    {modal && <ChannelDialog action={modal} dismiss={()=>setModal(null)} open={open}/>}
  </div>;
}
