import { useEffect, useState } from "react";
import { Download, Timer } from "lucide-react";
import { saveReport } from "./audio";
import { fmt } from "./Controls";
import { elapsedText, replySeconds, timingBudget, timingReport, type OperatorRun } from "./timer";
import { FieldButton } from "./FieldButton";

export function TimerStart({start,target}:{start:()=>void;target:OperatorRun["target"]}) {
  const budget=timingBudget(target);
  return <div className="hb-section">
    <div className="hb-between">
      <b>Optional operator timer</b>
      <button onClick={start}><Timer size={15}/>Start timer</button>
    </div>
    {budget.spare>0 ?
      <p>For 10 kbps, finish within <strong>{budget.limit.toFixed(3)} s</strong>. Data and reply audio take {budget.audio.toFixed(3)} s,
        leaving {budget.spare.toFixed(3)} s for switching, processing, retries and operator delays.</p> :
      <p>This is a recovery test. Data and reply audio alone take {budget.audio.toFixed(3)} s,
        limiting this exchange to {fmt(budget.ceiling)} bit/s before switching or processing.
        For a 10 kbps attempt, try 24–64 well-filled 256-QAM frames.</p>}
    <p>Start just before external playback. Skywave opens Reply and times through the final receipt. Keep the bench open.</p>
  </div>;
}

interface Props {
  timer:OperatorRun;
  reset:()=>void;
  route?:()=>void;
}

export function OperatorTimer({timer,reset,route}:Props) {
  const {started,target:t,outcome}=timer;
  const [now,tick]=useState(()=>performance.now());
  useEffect(()=>{
    if (outcome) return;
    const id=window.setInterval(()=>tick(performance.now()),200);
    return ()=>window.clearInterval(id);
  },[outcome,started]);
  return <section className="hb-section hb-clock" aria-label="Operator timer">
    <div className="hb-between">
      <small className="hb-kicker">Operator-timed · Route unverified</small>
      <button className="hb-link" onClick={reset}>Reset timer</button>
    </div>
    <div className="hb-between">
      <b className="hb-inline"><Timer size={17}/>
        {outcome ? outcome.elapsed_s.toFixed(3)+" s" :
          <span role="timer" aria-label="Elapsed time">{elapsedText((now-started)/1000)}</span>}
      </b>
      {outcome ? <button className="hb-link" onClick={()=>saveReport("timing-"+t.tag,timingReport(timer))}>
        <Download size={14}/>Save timing</button> :
        route ? <button onClick={route}>Open matching reply</button> : <code>{t.tag}</code>}
    </div>
    {outcome ? <>
      {outcome.reason==="too_short" ? <p className="hb-warning">Reply arrived too soon to measure a rate.
        The data and reply WAVs require at least {(t.seconds+replySeconds).toFixed(3)} s.</p> :
      outcome.reason==="clean_reply" ? <p>Clean reply check. A locally generated reply cannot measure the return path.</p> :
        <strong>{fmt(Math.floor(outcome.confirmed_bps!))} bit/s · {fmt(outcome.confirmed_bytes)} B {t.file_bytes?"of file data ":""}confirmed</strong>}
      <p>Includes operator delay and receipt processing for <code>{t.tag}</code>. This timer cannot verify radio use.</p>
    </> : <p>Waiting for a complete matching receipt. Retries and operator delays count. Closing the bench clears the timer.</p>}
    <FieldButton timer={timer} reset={reset} key={started}/>
  </section>;
}
