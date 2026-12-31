import { useEffect, useId, useRef, useState } from "react";
import { Bot, CloudLightning, Droplets, Gauge, Send, Thermometer, Wind, X } from "lucide-react";
import type { DashboardPayload, UnitSystem } from "../types";
import { answerLocally, brief, fields, metrics, reading, series, snapshot, type Briefing, type CachedPoints, type Metric } from "../briefing";
import { windows, type WindowHours } from "../mission";
import "./weather-intelligence.css";

const icons = { temp_c: Thermometer, wind_kt: Wind, precip_prob: Droplets, pressure_hpa: Gauge };
const prompts = ["When do gusts peak?", "Any storm signals?", "What’s cached?", "Space weather?"];

function Trend({ report, field }: { report: Briefing; field: Metric }) {
  const points = series(report.rows, field);
  const [focus, setFocus] = useState(0);
  const point = points.find(p => p.lead === focus) ?? points[0];
  if (!point) return <p className="sky-empty">No {metrics[field].toLowerCase()} readings for this window.</p>;
  const min = Math.min(...points.map(p => p.n));
  const max = Math.max(...points.map(p => p.n));
  const y = (n: number) => max === min ? 46 : 78 - (n - min) * 64 / (max - min);
  const x = (lead: number) => 10 + 460 * (lead - 1) / (report.horizon - 1);
  const label = (n: number) => reading(field, n, report.units);
  return <div className="sky-chart">
    <div className="sky-axis">
      <strong>{metrics[field]} · {label(point.n)}</strong>
      <span>{point.at} · {report.facts.timezone}</span>
    </div>
    <svg viewBox="0 0 480 92" role="img" aria-label={report.summary[field]}>
      {[14,46,78].map(v => <line key={v} x1="0" x2="480" y1={v} y2={v} stroke="var(--border)" strokeDasharray="3 4"/>)}
      {points.map((p,i) => {
        const prev = points[i - 1];
        return <g key={p.lead}>
          {prev && prev.lead + 1 === p.lead && !report.packet &&
            <line x1={x(prev.lead)} y1={y(prev.n)} x2={x(p.lead)} y2={y(p.n)} stroke="currentColor" strokeWidth="2.5"/>}
          <circle cx={x(p.lead)} cy={y(p.n)} r={p === point ? 5.2 : report.packet ? 4 : 2.8}
            fill={p === point ? "var(--warn)" : "currentColor"}/>
        </g>;
      })}
    </svg>
    <input type="range" min={1} max={report.horizon} step={1} value={point.lead}
      aria-label="Inspect forecast points" aria-valuetext={point.at + " " + label(point.n)}
      disabled={points.length === 1} onChange={e => {
        const lead = +e.target.value;
        setFocus(points.reduce((a,b) => Math.abs(a.lead - lead) <= Math.abs(b.lead - lead) ? a : b).lead);
      }} onKeyDown={e => {
        if (!e.key.startsWith("Arrow")) return;
        e.preventDefault();
        const step = e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : -1;
        setFocus(points[points.indexOf(point) + step]?.lead ?? point.lead);
      }}/>
    <div className="sky-axis"><span>+1h</span><span>{points.length} readings</span><span>+{report.horizon}h</span></div>
  </div>;
}

async function localRequest(path: "models" | "ask" | "cached-gfs", data: object, signal: AbortSignal) {
  const res = await fetch("/api/assistant/" + path, {
    method: "POST", signal, cache: "no-store",
    headers: { "Content-Type": "application/json", "X-Skywave": "assistant" },
    body: JSON.stringify(data),
  });
  const body = await res.json();
  if (!res.ok) throw Error(typeof body.detail === "string" ? body.detail : "Local request failed.");
  return body;
}

function Assistant({ report }: { report: Briefing }) {
  const [input, setInput] = useState("");
  const [answer, setAnswer] = useState<{ question: string; text: string; model: string; context: string }>();
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState("");
  const [pending, setPending] = useState<"models" | "ask" | null>(null);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  const context = snapshot(report);
  useEffect(() => () => active.current?.abort(), []);

  function cancel() {
    active.current?.abort();
    setPending(null);
  }

  async function run(task: "models" | "ask", question = "") {
    if (pending) return;
    setError("");
    if (task === "ask") {
      if (!model) {
        setAnswer({ question, text: answerLocally(question, report), model: "", context });
        return;
      }
      setAnswer(undefined);
    }
    const request = new AbortController();
    active.current = request;
    setPending(task);
    try {
      const data = await localRequest(task, task === "models" ? {} : { model, question, snapshot: context }, request.signal);
      if (request.signal.aborted) return;
      if (task === "models") {
        setModels(data.models);
        setModel("");
        if (!data.models.length) setError("No local weights found. Install a model in Ollama or use built-in answers.");
      } else {
        setAnswer({ question, text: data.answer, model, context });
      }
    } catch (e) {
      if (request.signal.aborted) return;
      setError((e as Error).message + (task === "ask" ? " Showing a built-in answer." : " Built-in answers still work."));
      if (task === "ask") setAnswer({ question, text: answerLocally(question, report), model: "", context });
    } finally {
      if (active.current === request) setPending(null);
    }
  }

  return <aside className="sky-assistant">
    <h3><Bot size={18}/> Offline assistant</h3>
    <p>{model ? "Local AI · " + model : "Built-in answers use the readings in this window. No model required."}</p>
    <div className="sky-prompts">
      {prompts.map(q => <button key={q} disabled={!!pending} onClick={() => setInput(q)}>{q}</button>)}
    </div>
    <form onSubmit={e => { e.preventDefault(); if (input.trim()) void run("ask", input.trim()); }}>
      <textarea value={input} onChange={e => setInput(e.target.value)} rows={3}
        placeholder="What changes by +6h?" aria-label="Ask about this briefing" maxLength={500}
        onKeyDown={e => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault(); e.currentTarget.form?.requestSubmit();
          }
        }}/>
      {pending ? <button type="button" onClick={cancel}>Cancel {pending === "ask" ? "answer" : "lookup"}</button>
        : <button type="submit" className="sky-ask" disabled={!input.trim()}><Send size={14}/> {model ? "Ask local AI" : "Ask Skywave"}</button>}
    </form>
    {error && <p role="alert">{error}</p>}
    {pending && <p role="status">{pending === "ask" ? "Waiting for local model…" : "Looking for local models…"}</p>}
    {answer && <div className="sky-answer" role="status">
      {answer.context !== context ? "Briefing changed. Ask again to use these readings." : <>
        <strong>{answer.question}</strong>
        <p>{answer.text}</p>
        <small>{answer.model ? answer.model + " · AI may make mistakes. Verify readings and official alerts." : "Built-in · " + report.facts.source}</small>
      </>}
    </div>}
    <details>
      <summary>Optional local AI · Ollama</summary>
      <p>Start Ollama with installed weights on 127.0.0.1:11434. Choose a model to send your question and briefing to that service. No history is saved by Skywave.</p>
      <button disabled={!!pending} onClick={() => void run("models")}>Find local models</button>
      {!!models.length && <label>Answer source
        <select value={model} onChange={e => setModel(e.target.value)} disabled={!!pending}>
          <option value="">Built-in · no model</option>
          {models.map(name => <option key={name}>{name}</option>)}
        </select>
      </label>}
    </details>
  </aside>;
}

interface Props {
  dashboard: DashboardPayload | null;
  units?: UnitSystem;
  syncFailed?: boolean;
  onClose: () => void;
}

export function WeatherIntelligence({ dashboard, units = "imperial", syncFailed = false, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [hours, setHours] = useState<WindowHours>(24);
  const [metric, setMetric] = useState<Metric>("temp_c");
  const [disk, setDisk] = useState<{ source: string; data?: CachedPoints; message: string }>();
  const active = useRef<AbortController | null>(null);
  const cycle = dashboard?.offline_readiness?.gfs_cycle_utc;
  const source = JSON.stringify([dashboard?.location.lat, dashboard?.location.lon, cycle, dashboard?.hf_rx_meta?.packet_id]);
  const cached = disk?.source === source ? disk : undefined;
  const report = dashboard && brief(dashboard, units, hours, Date.now(), syncFailed, cached?.data);
  async function readDisk() {
    if (!dashboard || !cycle || report?.packet) return;
    const { lat, lon } = dashboard.location;
    active.current?.abort();
    const request = new AbortController();
    active.current = request;
    setDisk({ source, message: "Reading cached frames…" });
    try {
      const data: CachedPoints = await localRequest("cached-gfs", { lat, lon, cycle_utc: cycle }, request.signal);
      if (!request.signal.aborted) setDisk({
        source, data, message: data.points.length ? "GFS values at this station included in answers." : "No usable frames on disk."
      });
    } catch (e) {
      if (!request.signal.aborted) setDisk({ source, message: (e as Error).message });
    }
  }
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => { active.current?.abort(); el.close(); };
  }, []);
  return <dialog className="display-dialog sky-brief" data-help="briefing" aria-labelledby={title} ref={dialog}
    onCancel={e => { e.preventDefault(); onClose(); }}>
    <header>
      <div>
        <span className="sky-kicker">Weather briefing</span>
        <h2 id={title}>{dashboard?.location.name || "Awaiting weather data"}</h2>
      </div>
      <div className="sky-windows" role="group" aria-label="Forecast horizon">
        {windows.map(h => <button key={h} aria-pressed={hours === h} onClick={() => setHours(h)}>{h}h</button>)}
      </div>
      <button aria-label="Close weather briefing" onClick={onClose}><X size={17}/></button>
    </header>
    {!report || !dashboard ? <p>Load a dashboard or open a WX2 packet for a briefing.</p> : <>
      <div className="sky-reading">
        <span data-warn={report.caution}>{report.facts.source}</span>
        <strong>{report.facts.surface}</strong>
        <span>{report.facts.observations} · {report.facts.pressure}</span>
      </div>
      <div className="sky-columns">
        <section>
          <div className="sky-advisories" data-warn={!!report.summary.storm || !!dashboard.weather.alerts.length || report.caution}>
            <CloudLightning size={17}/>
            <div>{report.summary.storm && <strong>{report.summary.thunder} </strong>}{report.facts.alerts}</div>
          </div>
          <div className="sky-metrics" role="group" aria-label="Forecast trends">
            {fields.map(k => {
              const Icon = icons[k];
              return <button key={k} aria-pressed={metric === k} onClick={() => setMetric(k)}>
                <strong><Icon size={14}/>{metrics[k]}</strong>
                {report.summary[k]}
              </button>;
            })}
          </div>
          <Trend report={report} field={metric} key={metric}/>
          <div className="sky-context">
            <p>{report.facts.coverage} Times use {report.facts.timezone}.</p>
            <details><summary>Cached forecasts and space weather</summary>
              <p>{report.facts.cache}</p><p>{report.facts.space}</p>
              {!report.packet && cycle && <>
                <button onClick={readDisk}>Read GFS from disk</button>
                <p role="status">{cached?.message}</p>
                {report.facts.cachedPoints.map(point => <div key={point}>{point}</div>)}
              </>}
            </details>
          </div>
        </section>
        <Assistant report={report} key={report.packet?.packet_id ?? dashboard.location.id}/>
      </div>
    </>}
  </dialog>;
}
