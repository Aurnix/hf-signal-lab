import type { Capture, Generated, Mode, Plan, Receipt, Trial } from "./model";
import type { CalibrationReference, Measurement } from "./calibration";
import type { PayloadFields } from "./payload";
import { isTurn, matchesTurn, type EndurancePlan, type EnduranceReport, type TurnProgress } from "./endurance.ts";

type Requests = {
  status: Record<string,never>;
  trial: Plan;
  endurance: EndurancePlan & {progress_id?:string};
  progress: {progress_id:string};
  generate: Pick<Plan,"mode"|"seed"> & PayloadFields;
  analyze: {mode:Mode; wav_b64:string; earlier_b64?:string[]; impulse_repair?:boolean};
  receipt: Pick<Plan,"mode"|"seed"> & PayloadFields & {wav_b64:string};
  "calibration-reference":Record<string,never>;
  "calibration-capture":{wav_b64:string};
};
type Results = {status:{configured:boolean};trial:Trial;generate:Generated;analyze:Capture;receipt:Receipt;
  endurance:EnduranceReport;progress:{snapshot:TurnProgress|null};
  "calibration-reference":CalibrationReference;"calibration-capture":Measurement};

export async function benchRequest<T extends keyof Requests>(operation:T, fields:Requests[T], signal:AbortSignal) {
  const response=await fetch("/api/hf-bench/"+operation,{
    method:"POST", headers:{"Content-Type":"application/json","X-Signal-Lab":"network"},
    body:JSON.stringify(fields), cache:"no-store", redirect:"error", signal,
  });
  const data = await response.json().catch(()=>null);
  if (!response.ok && typeof data?.detail==="string") throw Error(data.detail);
  const calibration=operation==="calibration-reference" || operation==="calibration-capture";
  if (!response.ok || !data || (operation==="status" ? typeof data.configured!=="boolean" :
      operation==="progress" ? data.snapshot!==null && !isTurn(data.snapshot) :
      calibration ? data.schema!=="fireball.hfbench.calibration.v1" ||
        data.operation!==(operation==="calibration-reference"?"generate":"analyze") :
      data.schema!=="fireball.hfbench.v1" || data.operation!==operation || !("mode" in fields) || data.mode!==fields.mode))
    throw Error("Unexpected HF bench response. Check the local Skywave and Fireball versions.");
  return data as Results[T];
}

// Each mounted run owns one poller. Never overlap polls or reuse the ID,
// and ignore late fetch completions after a Stop, close or final report.
export function watchTurns(plan:EndurancePlan,id:string,update:(turn:TurnProgress|null)=>void) {
  const controller=new AbortController();
  const {signal}=controller;
  let latest=0;
  let timer:ReturnType<typeof setTimeout>;
  async function poll() {
    let next:TurnProgress|null=null;
    try {
      const {snapshot}=await benchRequest("progress",{progress_id:id},signal);
      if (snapshot && snapshot.turns>=latest && matchesTurn(plan,snapshot)) {
        next=snapshot;
        latest=snapshot.turns;
      }
    } catch {
      // A missing snapshot cannot invalidate the independently checked result.
    }
    if (!signal.aborted) {
      update(next);
      timer=setTimeout(poll,1000);
    }
  }
  timer=setTimeout(poll,500);
  return ()=>{clearTimeout(timer);controller.abort();};
}
