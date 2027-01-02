import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Activity, ArrowRight, ArrowRightLeft, Check, Download, HardDrive, Loader, Network,
  Plus, RadioTower, Route, Trash2, Upload, Users, X, Server, Globe,
} from "lucide-react";
import { base64, formatBytes, validCall } from "./shared";
import { decodeFile, saveMailFile } from "./mailFiles";
import { errorText, stationRequest, suggestPeer, type FileInfo, type ImportReport,
  type LinkSettings, type Report, type StationInfo } from "./api";
import { SpeedLab, widths } from "./SpeedLab";
import { NodePanel } from "./NodePanel";
import { MailboxNode } from "./MailboxNode";
import { LivePanel, type LiveControl } from "./LivePanel";
import { ExchangePlan } from "./ExchangePlan";
import { TransferMeters, TransferProgress } from "./TransferProgress";
import { pendingHF, savePendingHF } from "./resumeSettings";
import type { ExchangeTarget } from "./types";
import { useWorkspaceState } from "../workspace";
import { useHFBench } from "../hfBench/Host";

const pages = [
  ["Exchange", ArrowRightLeft], ["Files", HardDrive], ["IP node", Globe], ["Routing", Route],
  ["Activity", Activity], ["Profiles", Users], ["Node", Server], ["Speed lab", RadioTower],
] as const;
type Page = typeof pages[number][0];
type Busy = string | null;
type Run = (label: string, fn: () => Promise<void>) => Promise<void>;
interface Props {
  station: StationInfo;
  profiles: string[];
  modem: boolean;
  home: string;
  initial: Page;
  destination?: ExchangeTarget;
  live: LiveControl;
  link: LinkSettings;
  setLink: (next: LinkSettings) => void;
  switchTo: (call: string) => void;
  reload: () => Promise<void>;
  close: () => void;
}

function Stats({values}: {values: [string, number | string][]}) {
  return <div className="fn-stats">
    {values.map(([label, value]) => <div key={label}><strong>{value}</strong><small>{label}</small></div>)}
  </div>;
}

function quantity(n:number,label:string) {
  return n+" "+label+(n===1?"":"s");
}

function fileSummary(info:FileInfo) {
  return [formatBytes(info.wire_bytes),quantity(info.chunks,"chunk"),quantity(info.acks,"confirmation")].join(" · ");
}

function Callsign({value, change, title, suggestions, placeholder = "Callsign"}:
    {value: string; change: (text: string) => void; title: string; suggestions?: string[]; placeholder?: string}) {
  return <label>{title}<input value={value} onChange={e => change(e.target.value.trim().toUpperCase())} maxLength={8}
    placeholder={placeholder} autoComplete="off" autoCapitalize="characters"
    list={suggestions?.length ? "fn-peers" : undefined}/>
    {!!suggestions?.length && <datalist id="fn-peers">{suggestions.map(s => <option key={s} value={s}/>)}</datalist>}
  </label>;
}

function DeviceNotice() {
  return <p className="fn-note">To simulate a modem, set <code>HF_FIREBALL_PYTHON</code> to the Python executable
    in your Fireball environment and restart Skywave. Local and file exchanges work without it.</p>;
}

export function Exchange(props: Props) {
  const openBench = useHFBench();
  const {station: s, profiles, modem, link, setLink, switchTo, reload, close} = props;
  const me = s.callsign;
  const ref = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState<Page>(props.initial);
  const [peer, setPeer] = useState(() => {
    const suggested = suggestPeer(s, profiles, props.destination);
    if (props.destination || props.initial!=="Exchange") return suggested;
    // A final return receipt may be the only thing left for a pair.
    return profiles.includes(suggested) && pendingHF(me,suggested) ? suggested :
      profiles.find(call => call !== me && pendingHF(me,call)) ?? suggested;
  });
  const prefix = "network.exchange."+me+".";
  const [mode, setMode] = useWorkspaceState(prefix+"mode","local");
  const [batch, setBatch] = useWorkspaceState(prefix+"batch",true);
  const [width, setWidth] = useWorkspaceState(prefix+"width","1m");
  const [wideSnr, setWideSnr] = useWorkspaceState(prefix+"snr",20);
  const [channel, setChannel] = useWorkspaceState(prefix+"channel","awgn");
  const [rounds, setRounds] = useWorkspaceState(prefix+"rounds",2);
  const [continuing, setContinuing] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const [failure, setFailure] = useState("");
  const [result, setResult] = useState<Report & {mode:string} | null>(null);
  const [newProfile, setNewProfile] = useState("");
  const [nodes, setNodes] = useState<string[]>([]);
  const [dest, setDest] = useState("");
  const [via, setVia] = useState("");
  const [shared, setShared] = useState<string[]>([]);
  const [budget, setBudget] = useState(256);
  const [preview, setPreview] = useState<{data:string; info:FileInfo} | null>(null);
  const [received, setReceived] = useState<ImportReport | null>(null);
  const [sent, setSent] = useState<FileInfo | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const feedback = useRef<HTMLElement>(null);
  const running = useRef(false);

  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  useEffect(()=>{
    if (page!=="Exchange") return;
    let active=true;
    void stationRequest<{peers:string[]}>(me,"mailbox_peers")
      .then(data=>{if (active) setNodes(data.peers);})
      .catch(()=>{if (active) setNodes([]);});
    return ()=>{active=false;};
  },[me,page]);

  useEffect(() => {
    if (result && !busy) feedback.current?.scrollIntoView({block:"nearest"});
  }, [result, busy]);
  useEffect(() => {
    setResult(null);
  }, [batch, width, wideSnr, channel, rounds, link.snr_db, link.turnaround_ms]);

  const run: Run = async (label, fn) => {
    if (running.current) return;
    running.current = true;
    setBusy(label); setFailure("");
    try { await fn(); await reload(); }
    catch (err) { setFailure(errorText(err)); }
    finally { setBusy(null); running.current = false; }
  };
  const configure = (changes: Record<string,unknown>) => run("Saving policy", async () => {
    await stationRequest(me, "configure", changes);
  });
  const peers = [...new Set([...profiles, ...nodes, ...s.contacts.map(c => c.call)])].filter(call => call !== me);
  const otherProfiles = profiles.filter(call => call !== me);
  const valid = validCall(peer) && peer !== me;
  const known = valid && otherProfiles.includes(peer);
  useLayoutEffect(() => {
    const saved = page==="Exchange" && known ? pendingHF(me,peer) : null;
    setContinuing(!!saved);
    if (!saved) return;
    setMode("resume");
    setRounds(saved.rounds);
    setLink({snr_db:saved.snr_db,turnaround_ms:saved.turnaround_ms});
  }, [me,peer,page,known,setLink,setMode,setRounds]);
  const queued = s.messages.filter(m => !m.trashed && (m.status === "queued" || m.status === "failed"));
  const topics = s.topics.filter(t => t.joined);
  const selectPeer = (v: string) => { setPeer(v); setSent(null); setResult(null); setFailure(""); };
  const open = (p: Page) => { setPage(p); setFailure(""); };
  const choose = <Callsign value={peer} title="Peer callsign" change={selectPeer} suggestions={peers} placeholder="e.g. TEST2"/>;
  const create = (call: string, use: boolean) => run("Creating profile", async () => {
    await stationRequest(call,"open");
    selectPeer(call); setNewProfile("");
    if (use) switchTo(call);
  });
  function exchange() {
    void run(mode === "local" ? "Exchanging messages" : "Encoding and decoding each transmission", async () => {
      setResult(null);
      if (mode==="resume") savePendingHF(me,peer,{...link,rounds});
      const report = await stationRequest<Report>(me, "sync", {peer, mode, batch, rounds, ...link, profile:width, channel,
        snr_db: mode === "wideband" ? wideSnr : link.snr_db});
      if (!report.more && !report.errors.length) {
        savePendingHF(me,peer,null);
        setContinuing(false);
      } else if (mode==="resume") setContinuing(true);
      setResult({...report, mode});
    });
  }
  function download() {
    void run("Preparing file", async () => {
      const {data, info} = await stationRequest<{data:string;info:FileInfo}>(me,"export",
        {peer, topics:shared, max_bytes:budget*1024});
      setSent(info);
      if (info.records) saveMailFile(me+"-to-"+peer+"-"+Date.now()+".fbn", decodeFile(data));
    });
  }
  function inspect(file: File) {
    setPreview(null); setReceived(null);
    void run("Checking file", async () => {
      if (file.size > 2*1024*1024) throw new Error("Choose a Fireball exchange file up to 2 MiB.");
      const data = base64(new Uint8Array(await file.arrayBuffer()));
      const info = await stationRequest<FileInfo>(me,"inspect",{data});
      setPreview({data,info});
    });
  }
  function accept() {
    if (!preview || preview.info.recipient !== me) return;
    void run("Importing file", async () => {
      const report = await stationRequest<ImportReport>(me,"import",{data:preview.data, peer:preview.info.sender});
      setReceived(report); selectPeer(report.sender); setPreview(null);
    });
  }

  return <dialog className="fn-dialog" ref={ref} aria-labelledby="fn-title"
    onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
    <header>
      <div><Network size={22}/><h2 id="fn-title">Fireball Network</h2><strong>{me}</strong></div>
      <button className="fn-bench" disabled={!!busy} aria-haspopup="dialog" title="2.7 kHz HF simulations and WAV tools" onClick={openBench}>
        <RadioTower size={15}/>HF bench
      </button>
      <button type="button" title="Close" aria-label="Close network" disabled={!!busy} onClick={close}><X size={18}/></button>
    </header>
    {props.live.state && <LivePanel {...props.live}/>}
    <nav aria-label="Network tools">{pages.map(([p, Icon]) =>
      <button key={p} onClick={() => open(p)} disabled={!!busy} aria-current={page === p ? "page" : undefined}>
        <Icon size={15}/>{p}</button>)}</nav>
    <div className="fn-scroll" key={page} data-help={page==="IP node" || page==="Node" ? "ip-node" :
      page==="Files" || (page==="Exchange" && mode==="resume") ? "sync-files" : page==="Speed lab" ? "speed" : "exchange"}>
    <fieldset disabled={!!busy}>
      {page === "Exchange" && <>
        <div className="fn-heading"><h3>Local exchange</h3>
          <p>Move messages both ways on this computer. Receipts come from local profiles. No radio is keyed.</p></div>
        <Stats values={[["Queued",queued.length],["In transit",s.transit],["Receipts due",s.receipts],
          ["Channels",topics.length]]}/>
        {props.destination && <p>Destination · <b>{props.destination.to}</b>
          {peer!==props.destination.to && (peer===suggestPeer(s,profiles,props.destination)
            ? <> via <b>{peer}</b></> : " · The selected peer differs from its route")}
          <br/>An exchange includes all eligible traffic for the peer.</p>}
        <div className="fn-row">
          {choose}
          <label>Link<select value={mode} onChange={e => {setMode(e.target.value);setResult(null);}}>
            <option value="local">Instant local copy</option>
            <option value="hf">HF · 2.4 kHz simulation</option>
            <option value="resume">HF resume · 2.4 kHz simulation</option>
            <option value="wideband">Wideband · IQ simulation</option>
          </select></label>
        </div>
        {otherProfiles.length > 0 && <div className="fn-calls">
          {otherProfiles.map(call => <button key={call} aria-pressed={call === peer} onClick={() => selectPeer(call)}>{call}</button>)}
        </div>}
        {nodes.includes(peer) ? <div className="fn-note">
          <p><b>{peer}</b> is a configured IP node. {known ? "Exchange now uses its local test profile. Choose the IP node to reach the other computer." :
            "Review traffic before connecting to the other computer."}</p>
          <div className="fn-row"><button onClick={()=>open("IP node")}><Globe size={15}/>Review IP node {peer}</button>
            <button onClick={()=>open("Files")}>Use files<ArrowRight size={14}/></button></div>
        </div> : !known && <div className="fn-note">{peer === me ? "Choose another callsign." : !valid ?
          "Enter a peer callsign. For a first test, try TEST2." :
          <><span><b>{peer}</b> has no profile here. Create one only for testing. To reach another computer, choose Files or IP node.</span>
          <div className="fn-row">
            <button onClick={() => void create(peer, false)}><Plus size={15}/>Create {peer} locally</button>
            <button onClick={() => open("Files")}>Use files<ArrowRight size={14}/></button>
            <button onClick={() => open("IP node")}>Choose IP node<ArrowRight size={14}/></button>
          </div></>}</div>}
        {mode !== "local" && !modem && <DeviceNotice/>}
        {(mode === "hf" || mode === "resume") && <><div className="fn-row">
          <label>Signal<select value={link.snr_db} onChange={e => setLink({...link,snr_db:+e.target.value})}>
            {[5,10,15,20].map(n => <option key={n} value={n}>+{n} dB</option>)}</select></label>
          <label>Total turnaround (ms)<input type="number" min={0} max={5000} step={1} value={link.turnaround_ms}
            onChange={e => setLink({...link,turnaround_ms:Math.min(5000,Math.max(0,Math.round(+e.target.value)))})}/></label>
          {mode==="resume" && <label>Rounds per run<select value={rounds} onChange={e=>setRounds(+e.target.value)}>
            {[1,2,3,4].map(n=><option key={n} value={n}>{n}</option>)}</select></label>}
        </div>
        {mode==="resume" ?
          <p>Transfer large messages in small pieces. A round sends at most one HF packet each way. Progress is saved after each reply, even if you close Skywave. Keep exchanging until all receipts return.</p> :
          <p>48 kHz passband audio with compact link receipts. These settings also drive Mail estimates. Up to 32 KiB per run.</p>}</>}
        {mode === "wideband" && <><div className="fn-row">
          <label>Profile<select value={width} onChange={e => setWidth(e.target.value)}>
            {widths.map(([id,label]) => <option key={id} value={id}>{label}</option>)}</select></label>
          <label>Signal<select value={wideSnr} onChange={e => setWideSnr(+e.target.value)}>
            {[10,20,30].map(n => <option key={n} value={n}>+{n} dB</option>)}</select></label>
          <label>Channel<select value={channel} onChange={e => setChannel(e.target.value)}>
            <option value="awgn">Noise only</option><option value="multipath">Multipath</option></select></label>
        </div><p>Up to 2 MiB per run. Larger messages split into verified 64 KiB packets. Includes return receipts and excludes radio switching time.</p></>}
        {(mode === "hf" || mode === "wideband") && <label className="fn-check">
          <input type="checkbox" checked={batch} onChange={e=>setBatch(e.target.checked)}/>
          Combine small messages and receipts to save airtime
        </label>}
        {known && !busy && !result && mode !== "resume" && <ExchangePlan station={me} peer={peer} revision={s.revision}
          mode={mode} batch={batch} snr={mode==="wideband"?wideSnr:link.snr_db} turnaround={link.turnaround_ms}
          useFiles={()=>open("Files")} useRouting={()=>open("Routing")} resume={()=>setMode("resume")}/>}
        {known && !busy && !result && <TransferProgress station={me} peer={peer} revision={s.revision} update={received}
          resume={mode !== "resume" ? ()=>setMode("resume") : undefined}/>}
        <div className="fn-row">
          <button className="fn-primary" disabled={!known || (mode !== "local" && !modem)} onClick={exchange}>
            <ArrowRightLeft size={16}/>{result?.more || (mode==="resume" && continuing) ? "Continue exchange" : "Exchange now"}</button>
          {known && <button onClick={() => switchTo(peer)}>Open {peer}<ArrowRight size={15}/></button>}
        </div>
        {result && <section ref={feedback} className="fn-result" role="status">
          <h4>{result.errors.length ? "Exchange interrupted" : !result.wire_bytes && !result.transport_bytes && !result.more ? "Already up to date" :
            result.more ? "More traffic waiting" : "Exchange complete"}</h4>
          <Stats values={[["Sent",result.sent],["Received",result.received],["Receipts",result.receipts],
            ["Link payload",formatBytes(result.transport_bytes ?? result.wire_bytes)]]}/>
          {result.incoming && result.outgoing && <TransferMeters incoming={result.incoming} outgoing={result.outgoing}/>}
          {!!result.rounds && <p>{quantity(result.rounds,"round")} · {quantity(result.acked??0,"handoff")} confirmed</p>}
          {result.seconds > 0 && <p>{result.seconds.toFixed(result.seconds < .1 ? 5 : 3)} s of modeled airtime · {quantity(result.chunks,"packet")} · {quantity(result.attempts,"attempt")} · {Math.round(8*(result.transport_bytes??result.wire_bytes)/result.seconds).toLocaleString()} bit/s of link payload across both directions
            {result.mode==="wideband" && " ("+((result.transport_bytes??result.wire_bytes)/1000/result.seconds).toFixed(1)+" kB/s)"}</p>}
          {!!result.saved_bursts && <p>Combined {formatBytes(result.wire_bytes)} of envelopes into {formatBytes(result.transport_bytes!)}. Avoided {quantity(result.saved_bursts,"individual transfer")}.
            {result.saved_seconds != null && result.saved_seconds > 0 && " Saved "+result.saved_seconds.toFixed(2)+" s against separate first attempts."}</p>}
          {!!result.relayed && <p>{result.relayed} accepted for relay. Awaiting destination receipt.</p>}
          {!!result.duplicates && <p>{result.duplicates} already present.</p>}
          {result.errors.map((text,i) => <p className="fn-warning" key={i}>{text}</p>)}
          <button onClick={()=>setResult(null)}>Review queue</button>
        </section>}
        <p>Exchanges include both stations’ directed traffic, delivery receipts and updates from shared channels. Callsigns are self-declared. Messages are unencrypted.</p>
      </>}
      {page === "Files" && <>
        <div className="fn-heading"><h3>Carry traffic between computers</h3>
          <p>Export a file, import it at the other station, then bring a return file back for receipts and progress. Repeat to resume a large transfer.</p></div>
        <section><h4>Export for a peer</h4>
          <div className="fn-row">{choose}<label>Maximum size<select value={budget} onChange={e => setBudget(+e.target.value)}>
            {[1,4,16,64,256,1024,2048].map(n => <option key={n} value={n}>{formatBytes(n*1024)}</option>)}</select></label></div>
          {topics.length > 0 && <><p>Include channel updates if the other station has joined</p>
            <div className="fn-calls">{topics.map(({topic}) =>
              <button key={topic} aria-pressed={shared.includes(topic)} onClick={() => setShared(items =>
                items.includes(topic) ? items.filter(t => t!==topic) : [...items,topic])}>
                {shared.includes(topic) && <Check size={14}/>}{topic}</button>)}</div></>}
          <div className="fn-row"><button className="fn-primary" onClick={download} disabled={!valid}>
            <Download size={16}/>Export .fbn</button>
            {sent && <p role="status">{sent.records ? fileSummary(sent) : "No matching traffic."}</p>}
          </div>
          {valid && <TransferProgress station={me} peer={peer} revision={s.revision} update={received??sent}/>}
        </section>
        <section><h4>Import from a peer</h4>
          <p>Only accept files from a trusted source. The sender label is unverified.</p>
          <input ref={fileInput} type="file" hidden accept=".fbn" onChange={e => {
            const f=e.target.files?.[0]; e.target.value=""; if(f) inspect(f);
          }}/>
          <button onClick={() => fileInput.current?.click()}><Upload size={16}/>Choose .fbn file</button>
          {preview && <div className="fn-note">
            <span><b>{preview.info.sender} → {preview.info.recipient}</b> · {fileSummary(preview.info)}</span>
            {preview.info.recipient !== me ? <p className="fn-warning">Open {preview.info.recipient} to import this file.</p> :
              <div className="fn-row"><button className="fn-primary" onClick={accept}>Import from {preview.info.sender}</button>
                <button onClick={() => setPreview(null)}>Cancel</button></div>}
          </div>}
          {received && <div className="fn-result" role="status">
            <h4>From {received.sender}</h4><p>{received.received} received · {quantity(received.receipts,"receipt")} · {received.relayed} for relay · {received.acked} confirmed · {quantity(received.duplicates,"duplicate")}</p>
            {!!received.partial_files && <><progress value={received.partial_bytes} max={received.partial_total_bytes}/>
              <p>{formatBytes(received.partial_bytes)} of {formatBytes(received.partial_total_bytes)} stored across {received.partial_files} partial transfers. Export back to {received.sender} to request the next part.</p></>}
            {received.errors.slice(0,5).map((err,i) => <p className="fn-warning" key={i}>{err}</p>)}
          </div>}
        </section>
      </>}
      {page === "Profiles" && <>
        <div className="fn-heading"><h3>Station profiles</h3>
          <p>Each callsign has its own mailbox, channels, drafts and routes on this computer. Anyone using this app locally can switch profiles.{props.home && " Home remains "+props.home+"."}</p></div>
        <section>{profiles.map(call => <div className="fn-item" key={call}><strong>{call}</strong>
          {me === call ? <span>Current station</span> : <button onClick={() => switchTo(call)}>Open<ArrowRight size={14}/></button>}</div>)}</section>
        <div className="fn-row"><Callsign value={newProfile} change={setNewProfile} title="New local callsign"/>
          <button className="fn-primary" onClick={() => void create(newProfile,true)}
            disabled={!validCall(newProfile) || profiles.includes(newProfile)}><Plus size={15}/>Create and open</button></div>
        <p>Use 1–8 letters, digits, / or -. For a test, create TEST1 and TEST2 and use Exchange to transfer messages between them.</p>
      </>}
      {page === "Routing" && <>
        <div className="fn-heading"><h3>Mail routing</h3>
          <p>Directed messages go to the destination or a configured next hop. The relay must accept transit traffic. Receipts follow the reverse route.</p></div>
        <section>
          <label className="fn-check"><input type="checkbox" checked={s.relay}
            onChange={e => void configure({relay:e.target.checked})}/>Accept and forward relay mail at {me}</label>
          <p>{s.transit} pending for relay · {s.receipts} pending receipts. Relay traffic stays out of the Inbox. Messages are stored in plaintext.</p>
        </section>
        <section>
          <h4>Next hops</h4>
          {!Object.keys(s.routes).length && <p>No relay routes. Directed mail goes straight to the destination.</p>}
          {Object.entries(s.routes).map(([to,next]) => <div className="fn-item" key={to}>
            <strong>{to === "*" ? "Default" : to} via {next}</strong>
            <button aria-label={"Remove route for "+to} onClick={() => void configure({destination:to,via:null})}><Trash2 size={15}/>Remove</button></div>)}
          <div className="fn-row"><Callsign title="Destination" placeholder="Callsign or *" value={dest} change={setDest}/>
            <Callsign title="Via relay" value={via} change={setVia} suggestions={peers}/>
            <button className="fn-primary" disabled={!(dest === "*" || validCall(dest)) || !validCall(via) || via === dest || dest === me || via === me}
              onClick={() => void configure({destination:dest,via})}>Save route</button></div>
          <p>Use * for a default relay. A specific route takes precedence. Exchange with each station along the route to move traffic.</p>
        </section>
      </>}
      {page === "Activity" && <>
        <div className="fn-heading"><h3>Station activity</h3><p>Latest 50 events for {me}. Times are UTC. A handoff confirms a hop. Delivered requires a destination receipt.</p></div>
        <section className="fn-events">
          {s.events.length === 0 && <p>No activity yet. Queue mail or post a message to begin.</p>}
          {s.events.map(e => <div key={e.seq}>
            <time dateTime={new Date(e.ts*1000).toISOString()}>{new Date(e.ts*1000).toISOString().slice(5,19).replace("T"," ")}</time>
            <b>{e.event}</b><strong>{e.peer}</strong><small>{e.detail}{e.id && " · "+e.id.slice(0,8)}</small>
          </div>)}
        </section>
      </>}
      {page === "Speed lab" && (modem ? <SpeedLab station={me} run={run}/> : <DeviceNotice/>)}
      {page === "IP node" && (props.live.state
        ? <div className="fn-heading"><h3>Live with {props.live.state.peer}</h3>
            <p>Mail, files, receipts and shared channel activity exchange while Mail or Channels is visible. Stop the current link before starting another.</p>
            <button onClick={close}>Return to station</button></div>
        : <MailboxNode station={s} suggested={peer} run={run} connect={grant=>{props.live.start(grant);close();}}/> )}
      {page === "Node" && <NodePanel station={s}/>}
    </fieldset>
    </div>
    {(busy || failure) && <footer role={failure ? "alert" : "status"}>
      {busy && <Loader size={16}/>}<span>{busy ? busy+"…" : failure}</span>
    </footer>}
  </dialog>;
}
