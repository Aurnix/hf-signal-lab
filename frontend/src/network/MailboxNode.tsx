import { useEffect, useRef, useState } from "react";
import { ArrowRightLeft, ClipboardList, LockKeyhole, RefreshCw } from "lucide-react";
import { errorText, stationRequest, type StationInfo } from "./api";
import { formatBytes } from "./shared";
import { linkConfirmation, type LinkGrant, type LinkReport } from "./liveLink";

type Selection = {configured:boolean; peers:string[]};
type Review = {
  station:string; peer:string; revision:number; review:string; expires_in:number; confirmation:string;
  max_bytes:number; topics:string[]; trust_relay:boolean; accept_relay:boolean;
  messages:number; receipts:number; wire_bytes:number; truncated:boolean;
};
type Props = {
  station: StationInfo;
  suggested: string;
  connect: (grant:LinkGrant)=>void;
  run: (label:string, fn:()=>Promise<void>)=>Promise<void>;
};

export function MailboxNode({station,run,suggested,connect}: Props) {
  const me = station.callsign;
  const [choices,setChoices] = useState<Selection>();
  const [failure,setFailure] = useState("");
  const [reload,refresh] = useState(0);
  const [peer,choose] = useState(suggested);
  const [review,setReview] = useState<Review | null>(null);
  const [expired,setExpired] = useState(false);
  const [result,setResult] = useState<LinkReport | null>(null);
  const [live,setLive] = useState(false);
  const summary = useRef<HTMLElement>(null);

  // Loading this tab reads the local allowlist only. Review and the network
  // operation deliberately require separate button clicks by the operator.
  useEffect(()=>{
    let cancelled = false;
    setChoices(undefined);
    setReview(null);
    setFailure("");
    void stationRequest<Selection>(me,"mailbox_peers").then(data=>{
      if (cancelled) return;
      setChoices(data);
      choose(current=>data.peers.includes(current) ? current : data.peers[0] ?? "");
    }).catch(e=>{if (!cancelled) setFailure(errorText(e));});
    return ()=>{cancelled=true;};
  },[me,reload]);
  useEffect(()=>{
    if (!review) return;
    const timer = setTimeout(()=>setExpired(true),review.expires_in*1000);
    return ()=>clearTimeout(timer);
  },[review]);
  useEffect(()=>{
    if (review || result) summary.current?.scrollIntoView({block:"nearest"});
  },[review,result]);

  function inspect() {
    void run("Reviewing local queue",async()=>{
      setReview(null);setResult(null);setLive(false);
      const data = await stationRequest<Review>(me,"mailbox_preview",{peer});
      if (data.station!==me || data.peer!==peer || data.confirmation!==me+" -> "+peer)
        throw Error("The selected station or mailbox changed. Review again.");
      setExpired(false);
      setReview(data);
    });
  }
  const stale = expired || review?.revision !== station.revision;
  function poll() {
    if (!review || stale || review.station!==me || review.peer!==peer) return;
    void run((live?"Starting link to ":"Exchanging with ")+peer,async()=>{
      setReview(null);
      if (live) {
        const grant = await stationRequest<LinkGrant>(me,"mailbox_link_start",{
          peer,review:review.review,revision:review.revision,confirmation:linkConfirmation(me,peer),
        });
        if (grant.station!==me || grant.peer!==peer) throw Error("Check the selected station and node. Review again.");
        connect(grant);
        return;
      }
      const report = await stationRequest<LinkReport>(me,"mailbox_poll",{
        peer, review:review.review, revision:review.revision, confirmation:review.confirmation,
      });
      setResult(report);
    });
  }
  return <>
    <div className="fn-heading">
      <h3>Trusted IP mailbox</h3>
      <p>Review a configured Fireball node, then exchange once or stay linked while you chat. Opening this screen makes no connection.</p>
    </div>
    {failure && <p role="alert" className="fn-warning">{failure}</p>}
    {!choices && !failure && <p role="status">Reading local configuration…</p>}
    {choices && !choices.peers.length && <div className="fn-note">
      <h4>No mailbox configured for {me}</h4>
      <p>To connect over IP, ask your node operator for the station certificate setup. On this computer, set <code>SKYWAVE_MAILBOX_CONFIG</code> to the absolute path of the approved station list and restart Skywave.</p>
      <p>See <code>MAILBOX_NODES.md</code> for setup. Local exchanges and portable files work without this.</p>
    </div>}
    <div className="fn-row">
      {choices && choices.peers.length>0 && <>
        <label>Trusted node<select value={peer} onChange={e=>{choose(e.target.value);setReview(null);setResult(null);}}>
          {choices.peers.map(call=><option key={call}>{call}</option>)}
        </select></label>
        <button onClick={inspect} disabled={!peer}><ClipboardList size={16}/>Review exchange</button>
      </>}
      <button onClick={()=>refresh(n=>n+1)}><RefreshCw size={15}/>Reload list</button>
    </div>
    {review && <section className="fn-result" ref={summary}>
      <h4>From {me} to {review.peer}</h4>
      <div className="fn-stats">
        <div><strong>{review.messages}</strong><small>Messages</small></div>
        <div><strong>{review.receipts}</strong><small>Receipts</small></div>
        <div><strong>{formatBytes(review.wire_bytes)}</strong><small>Envelopes</small></div>
        <div><strong>{formatBytes(review.max_bytes)}</strong><small>Per direction</small></div>
      </div>
      {review.truncated && <p>More items are queued. Counts cover the first group only.</p>}
      <p>{review.topics.length ? "Shared channels · "+review.topics.join(", ") : "No channels shared"}<br/>
        {review.trust_relay ? "This node can relay on behalf of other stations." : "Only this node’s own traffic is accepted."}
        {review.accept_relay && " It may also send you transit traffic."}</p>
      {stale ? <p role="alert" className="fn-warning">The review expired or your station changed. Review again to continue.</p> :
        <>
          <label className="fn-check"><input type="checkbox" checked={live} onChange={e=>setLive(e.target.checked)}/>
            Keep linked for 15 minutes</label>
          {live ? <p><b>Current and new eligible traffic will be sent automatically to {peer}.</b> This includes mail, DMs, files, shared channel updates and receipts.
            Skywave checks every 1–5 seconds while Mail or Channels is visible. Use Stop, switch stations or leave both views to end the link. A poll in progress may finish.</p> :
            <p>One connection sends eligible messages, files and confirmations, then collects replies. Repeat to resume a file or return a receipt.</p>}
          <button className="fn-primary" onClick={poll}><ArrowRightLeft size={16}/>
            {live?"Start 15 min link":"Connect and exchange"} · {me} → {peer}</button>
        </>}
      <button onClick={()=>setReview(null)}>Cancel</button>
    </section>}
    {result && <section ref={summary} className="fn-result" role="status">
      <h4>{result.peer} responded</h4>
      <div className="fn-stats">
        <div><strong>{result.received}</strong><small>Received</small></div>
        <div><strong>{result.receipts}</strong><small>Receipts</small></div>
        <div><strong>{result.acked}</strong><small>Handoffs</small></div>
        <div><strong>{result.relayed}</strong><small>Relayed</small></div>
      </div>
      <p>{formatBytes(result.sent_bytes)} sent · {formatBytes(result.received_bytes)} received · {result.duplicates} already present</p>
      {result.partial_files>0 && <>
        <progress value={result.partial_bytes} max={result.partial_total_bytes} aria-label="Incoming file progress"/>
        <p>{result.partial_files} unfinished · {formatBytes(result.partial_bytes)} of {formatBytes(result.partial_total_bytes)}. Review another exchange to resume.</p>
      </>}
      <p>A handoff confirms this hop. A destination receipt confirms delivery.</p>
    </section>}
    <p><LockKeyhole size={14}/> TLS protects the connection to your chosen node. Its operator can read relayed messages. No radio is keyed.</p>
  </>;
}
