import { createContext, useContext, useState } from "react";
import { BookOpenCheck } from "lucide-react";
import { timingReport, type OperatorRun } from "./timer";
import { stoppedRun, type FieldLog } from "./fieldLog";

export const FieldContext = createContext<{log:FieldLog; add:(row:unknown)=>void} | null>(null);

export function FieldButton({timer,reset}:{timer:OperatorRun;reset:()=>void}) {
  const field=useContext(FieldContext);
  const [confirm,ask]=useState(false);
  const [failure,setFailure]=useState("");
  if (!field || timer.outcome && timer.outcome.reason!=="measured") return null;
  const existing=field.log.entries.find(e=>e.tag===timer.target.tag);
  if (existing) return <p role="status">This content ID is in the field log. Use a fresh seed to time another transfer.</p>;
  function add() {
    try {
      field!.add(timer.outcome ? timingReport(timer) : stoppedRun(timer,performance.now()));
      if (!timer.outcome) reset();
    } catch (err) {
      setFailure(err instanceof Error?err.message:"Unable to add this transfer.");
    }
  }
  return <div className="hb-actions">
    {timer.outcome ? <button onClick={add}><BookOpenCheck size={15}/>Add to field log</button>
      : confirm ? <>
        <span>Count elapsed time with zero delivered bytes?</span>
        <button onClick={add}>Log failure and stop</button>
        <button className="hb-link" onClick={()=>ask(false)}>Keep timing</button>
      </> : <button onClick={()=>ask(true)}>End as failed</button>}
    {failure && <p className="hb-warning" role="alert">{failure}</p>}
  </div>;
}
