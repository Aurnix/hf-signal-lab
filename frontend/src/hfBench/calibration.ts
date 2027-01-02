interface Calibration {schema:"fireball.hfbench.calibration.v1"}
export interface CalibrationReference extends Calibration {
  operation:"generate"; seconds:6;sample_rate_hz:48000;wav_b64:string;
}
export interface Tone {hz:number; relative_db:number}
export interface Measurement extends Calibration {
  operation:"analyze";input_channel:number;input_rate_hz:number;
  first_marker_s:number;marker_score:number;carrier_hz:number;clock_ppm:number;
  tracked_tones:number;tone_to_residual_db:number;peak_dbfs:number;rms_dbfs:number;
  clipped_samples:number;midband_gain_db:number;ripple_db:number;weakest_hz:number;
  response:Tone[];guidance:string[];
}

// Use a visible scale even for a digital reference, and give zero space
// on both sides when one of the audio filters cuts the band asymmetrically.
export function responseScale(rows:Tone[]) {
  const levels=rows.map(row=>row.relative_db);
  const min=Math.min(-3,...levels),max=Math.max(3,...levels);
  const unit=Math.max(1,Math.ceil((max-min)/6));
  const low=Math.floor(min/unit)*unit;
  const high=Math.ceil(max/unit)*unit;
  const x=(hz:number)=>(hz-300)/27;
  const y=(level:number)=>100*(high-level)/(high-low);
  const points=rows.map(({hz,relative_db})=>({x:x(hz),y:y(relative_db)}));
  return {high,low,x,y,points,baseline:y(0)};
}

export function signed(value:number,digits=2) {
  const rounded=Number(value.toFixed(digits));
  return (rounded>0?"+":"")+rounded.toFixed(digits);
}
