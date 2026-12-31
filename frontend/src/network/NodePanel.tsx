import {useEffect, useState} from "react";
import {CircleAlert, Clock3, FolderSync, RefreshCw} from "lucide-react";
import {stationRequest, type StationInfo} from "./api";
import {formatBytes} from "./shared";
import "./nodePanel.css";

interface NodePeer {
  call:string;
  consumed:number;
  published:number;
  wire_bytes:number;
  received:number;
  acked:number;
  receipts:number;
  relayed:number;
  duplicates:number;
  skipped:number;
  quarantined:number;
  errors:number;
}
type Report = {state:"missing"|"unavailable"|"invalid"} | {state:"ready"; time:number; peers:NodePeer[]};

function Setup({call}:{call:string}) {
  const example=call==="TEST2" ? "TEST1" : "TEST2";
  return <div className="fn-node-setup">
    <p>In a terminal with Fireball installed, replace <b>{example}</b> with a trusted peer.
      This example processes queued traffic once, including existing files in the courier folder.</p>
    <code>python -m hf_ai_modem.network.node --root "~/.hf-signal-lab/network" --station={call} --peer={example} --spool "courier" --once</code>
    <ol>
      <li>On the peer, swap the callsigns. Use the same courier folder or move the .fbn files both ways,
        keeping their subfolders. Repeat the first pass to collect replies.</li>
      <li>Remove <code>--once</code> for 5-second polling. Stop with Ctrl+C. Repeat <code>--peer</code> to allow more neighbors.</li>
      <li>For channel posts, both stations must join and specify <code>--topic skywave/general</code> or their chosen channel.
        Transit mail requires relay permission.</li>
    </ol>
    <p>Keep the station database private. Share only the courier folder with trusted operators.
      Files are readable and callsigns are unauthenticated.</p>
  </div>;
}

const hasIssue = (p:NodePeer) => !!(p.errors || p.skipped || p.quarantined);

function Peer({peer:p}:{peer:NodePeer}) {
  return <div className="fn-node-peer">
    <details>
      <summary>
        <strong>{p.call}</strong>
        <span>{p.consumed} in · {p.published} out</span>
        <span>{p.received} received · {p.receipts} receipts</span>
      </summary>
      <p>{formatBytes(p.wire_bytes)} published · {p.acked} acknowledged · {p.relayed} relayed · {p.duplicates} duplicates</p>
    </details>
    {hasIssue(p) && <p className="fn-warning">
      {[p.quarantined && p.quarantined+" quarantined", p.skipped && p.skipped+" skipped",
        p.errors && p.errors+" worker error"+(p.errors===1?"":"s")].filter(Boolean).join(" · ")}
    </p>}
  </div>;
}

function Snapshot({report,call}:{report:Extract<Report,{state:"ready"}>;call:string}) {
  const {time,peers}=report;
  const date=new Date(time*1000).toISOString();
  const age=Math.floor(Date.now()/1000)-time;
  const issues=peers.some(hasIssue);
  const sum=(key:"consumed"|"published"|"received"|"receipts")=>peers.reduce((n,p)=>n+p[key],0);
  return <>
    <div className="fn-node-line">
      <strong className={issues?"fn-warning":""}>{issues ? "Check last pass" : "Last pass OK"}</strong>
      <time dateTime={date}><Clock3 size={14}/>{date.slice(0,19).replace("T"," ")} UTC</time>
    </div>
    {age>30 && <p className="fn-warning">No newer pass for {age<60 ? age+" s" : age<3600 ?
      Math.floor(age/60)+" min" : Math.floor(age/3600)+" h"}. Check for a one-time run, a longer interval or a stopped worker.</p>}
    {age< -5 && <p className="fn-warning">This report is ahead of the local clock. Check the station time.</p>}
    <div className="fn-stats">
      {([["consumed","Bundles in"],["published","Bundles out"],["received","Received"],["receipts","Receipts"]] as const)
        .map(([key,label])=><div key={key}><strong>{sum(key)}</strong><small>{label}</small></div>)}
    </div>
    <div className="fn-node-list">
      {peers.map(peer=><Peer key={peer.call} peer={peer}/>)}
    </div>
    {issues && <p className="fn-warning">Check the worker terminal for details. Review quarantined files before retrying.
      Skipped entries may be links or folders.</p>}
    <p>Counts cover one pass. A published bundle awaits pickup. A destination receipt confirms directed delivery.</p>
    <details className="fn-node-help"><summary>Worker setup for {call}</summary><Setup call={call}/></details>
  </>;
}

function Monitor({call}:{call:string}) {
  const [report,setReport]=useState<Report>();
  const [refresh,setRefresh]=useState(0);
  const [loading,setLoading]=useState(false);
  useEffect(()=>{
    let active=true;
    let pending=false;
    async function update() {
      if (document.hidden || pending) return;
      pending=true;
      setLoading(true);
      try {
        const next=await stationRequest<Report>(call,"node_status");
        if (active) setReport(next);
      } catch {
        if (active) setReport({state:"unavailable"});
      } finally {
        pending=false;
        if (active) setLoading(false);
      }
    }
    void update();
    const id=window.setInterval(update,5000);
    document.addEventListener("visibilitychange",update);
    return ()=>{
      active=false;
      window.clearInterval(id);
      document.removeEventListener("visibilitychange",update);
    };
  },[call,refresh]);
  return <div className="fn-node">
    <div className="fn-node-line">
      <h3><FolderSync size={18}/>Node health · {call}</h3>
      <button type="button" disabled={loading} onClick={()=>setRefresh(n=>n+1)}>
        <RefreshCw size={14}/>Refresh
      </button>
    </div>
    <p>Read-only · checks the last saved report every 5 seconds. Skywave starts no worker and keys no radio.</p>
    {!report ? <p role="status">Checking for a worker report…</p> :
      report.state==="ready" ? <Snapshot report={report} call={call}/> :
      report.state==="missing" ? <>
        <h4>No completed pass for this station</h4>
        <Setup call={call}/>
      </> : <div className="fn-node-alert" role="alert">
        <CircleAlert size={17}/>
        <p>{report.state==="invalid" ? "The saved report does not match this profile or the expected Fireball format." :
          "The local worker report is unavailable. Check station storage and worker permissions."}
          {" "}Verify the callsign and private root in the worker terminal, then try again.</p>
      </div>}
  </div>;
}

export function NodePanel({station}:{station:StationInfo}) {
  return <Monitor key={station.callsign} call={station.callsign}/>;
}
