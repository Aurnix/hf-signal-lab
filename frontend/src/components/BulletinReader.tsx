import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check, Copy, ExternalLink, FileText, RefreshCw, Star } from "lucide-react";
import { compareBulletins, wordChange, type Change } from "../bulletinCompare";
import { normalizeText, type BulletinHistory, type Issue, type SectionPin } from "../bulletinHistory";
import type { BulletinState } from "./useBulletinCatalog";
import { fmtAirtime } from "../dispatch";
import "./bulletinReader.css";

interface Props {
  reader: BulletinState;
  selectedTitle?: string;
  onRefresh: () => void;
  onPin: (section?: SectionPin) => void;
  onCopy: (text: string) => Promise<boolean>;
  onInspect: (title: string, text: string) => void;
}

type View = "changes" | "latest" | "previous";

const sample = { id: "example", ok: true, title: "Harbor weather bulletin", region: "Fictional sample", category: "Example" };
const exampleHistory: BulletinHistory = {
  previous: { ...sample, fetched_at: "2027-01-01T06:00:00Z", body:
    `Fictional sample
:Issued: 2027 Jan 01 0600 UTC
Outer harbor:
West winds 10–15 kt this afternoon. Seas 2 ft.
Showers developing after 18:00Z.

Inner harbor:
West winds 5–10 kt. Smooth water.

South channel:
Patchy fog early this morning.` },
  latest: { ...sample, fetched_at: "2027-01-01T12:00:00Z", body:
    `Fictional sample
:Issued: 2027 Jan 01 1200 UTC
Outer harbor:
West winds 15–20 kt this afternoon. Seas 2 ft.
Showers developing after 15:00Z.

Inner harbor:
West winds 5–10 kt. Smooth water.` },
};

function stamp(issue: Issue) {
  const time = Date.parse(issue.fetched_at ?? "");
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0,16).replace("T"," ") + "Z" : "Time unknown";
}

function OriginalActions({ issue, view, onCopy, onInspect }:
  Pick<Props, "onCopy" | "onInspect"> & { issue: Issue; view: View }) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const sequence = useRef(0);
  const timer = useRef<number>();
  useEffect(() => () => { sequence.current++; window.clearTimeout(timer.current); }, []);
  async function copy() {
    const seq = ++sequence.current;
    window.clearTimeout(timer.current);
    const ok = await onCopy(issue.body);
    if (seq !== sequence.current) return;
    setStatus(ok ? "copied" : "failed");
    timer.current = window.setTimeout(() => setStatus("idle"), 2200);
  }
  const edition = view === "previous" ? "Previous" : "Latest";
  return <>
    <button type="button" onClick={() => void copy()} title={"Copy " + edition.toLowerCase() + " original"}>
      {status === "copied" ? <Check/> : <Copy/>}
      <span aria-live="polite">{status === "copied" ? "Copied" : status === "failed" ? "Copy failed" :
        view === "changes" ? "Copy latest" : "Copy"}</span>
    </button>
    <button type="button" onClick={() => onInspect(issue.title + " · " + edition + " · " + stamp(issue),issue.body)}>
      <ExternalLink/>{view === "changes" ? "Pop out latest" : "Pop out"}
    </button>
  </>;
}

function Passage({ change, current }: { change: Change; current: boolean }) {
  const text = current ? change.after : change.before;
  const opposite = current ? change.before : change.after;
  if (!text) return <p className="wxb-missing">{current ? "Absent from the latest text." : "Absent from the previous text."}</p>;
  if (!opposite || change.kind === "Repeated heading") return <p>{text}</p>;
  const { start, changed, end } = wordChange(text, opposite);
  return <p>{start}{start && changed && " "}{changed && <mark>{changed}</mark>}{(changed || start) && end && " "}{end}</p>;
}

function summary({ before, after, kind }: Change) {
  if (kind === "Section removed" || kind === "Section added" || kind === "Repeated heading") return kind;
  if (!before || !after) return (after ? "Added · " : "Removed · ") + (after || before);
  const left = wordChange(before, after).changed, right = wordChange(after, before).changed;
  return left && right ? left + " → " + right : (right ? "Added · " : "Removed · ") + (right || left);
}

function ChangeReview({ pair, changes, showAll, total, missing, metadataChanged }: {
  pair: BulletinHistory; changes: Change[]; showAll: () => void; total: number; missing: boolean; metadataChanged: boolean;
}) {
  const [position, setPosition] = useState(0);
  const index = position < changes.length ? position : 0;
  const panel = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  function jump(next: number) {
    setPosition((next + changes.length) % changes.length);
    if (panel.current) panel.current.scrollTop = 0;
  }
  const change = changes[index];
  return <div className="wxb-review" ref={panel}>
    <div className="wxb-navigation">
      <button type="button" disabled={changes.length < 2} onClick={() => jump(index-1)}><ArrowLeft/> Previous change</button>
      <span>{changes.length ? (index + 1) + " of " + changes.length : "0 changes"}</span>
      <button type="button" className="wxb-next" disabled={changes.length < 2} onClick={() => jump(index+1)}>Next change <ArrowRight/></button>
    </div>
    <div className="wxb-passage" aria-live="polite" aria-atomic="true">
      {change ? <>
        <div className="wxb-subject"><h3 ref={heading} tabIndex={-1}>{change.title}</h3>
          <span data-warn={change.kind === "Section removed" || change.kind === "Repeated heading"}>{change.kind}</span></div>
        <div key={index} className="wxb-sides">
          <div><strong>Previous · {stamp(pair.previous!)}</strong><Passage change={change} current={false}/></div>
          <div><strong>Latest · {stamp(pair.latest)}</strong><Passage change={change} current/></div>
        </div>
        {change.kind === "Section removed" && <p className="wxb-warning">This heading is missing. Check the latest original for a renamed or omitted section.</p>}
        {change.kind === "Repeated heading" && <p className="wxb-warning">This heading appears more than once. Check both originals to identify the relevant passage.</p>}
      </> : <p>{missing ? "The starred heading is absent from both copies." :
        total ? "No text changes in this section." : "No changed passages detected. Check both originals for dates, order and formatting."}</p>}
    </div>
    {total > changes.length && <button type="button" onClick={showAll}>Show all {total} changes</button>}
    <p className="wxb-help">Times show when each copy was retrieved (UTC).
      {metadataChanged && " Bulletin timestamps changed. Check the originals for issue times."}</p>
    {changes.length > 1 && (changes.length > 8 ?
      <label className="wxb-jump">Jump to change
        <select value={index} onChange={e => jump(Number(e.target.value))}>
          {changes.map((item, i) => <option key={i} value={i}>
            {i + 1}. {item.title} · {summary(item).slice(0, 90)}
          </option>)}
        </select>
      </label> :
      <div className="wxb-index" role="group" aria-label="Jump to change">
        <h4>Jump to change</h4>
        {changes.map((item,i) =>
          <button key={i} type="button" aria-current={index === i ? "step" : undefined}
            onClick={() => { jump(i); heading.current?.focus({ preventScroll: true }); }}>
            <span>{String(i + 1).padStart(2,"0")}</span><b>{item.title}</b>
            <span>{summary(item)}</span><ArrowRight aria-hidden/>
          </button>)}
      </div>)}
  </div>;
}


export function BulletinReader({ reader, selectedTitle, onRefresh, onPin, onInspect, onCopy }: Props) {
  const [example, setExample] = useState(false);
  const [view, setView] = useState<View>("latest");
  const [scope, setScope] = useState("");
  const pair = example ? exampleHistory : reader.history;
  const { latest, previous, pin } = pair ?? {};
  const comparison = useMemo(() => compareBulletins(previous?.body, latest?.body ?? ""),
    [previous?.body, latest?.body]);
  const { sections, changes, metadataChanged } = comparison;
  const selected = sections.find(s => s.id === scope);
  const pinned = !!scope && pin?.id === scope;
  const filtered = scope ? changes.filter(c => c.id === scope || c.otherId === scope) : changes;
  const mode = previous ? view : "latest";
  const shown = mode === "previous" ? previous : latest;
  const revision = useMemo(() => normalizeText(latest?.body ?? ""), [latest?.body]);

  useLayoutEffect(() => {
    setScope(pin?.id ?? "");
    setView(example || (previous && (pin || reader.status === "changed")) ? "changes" : "latest");
  }, [example, revision]);

  function choose(id: string) {
    setScope(id);
    if (previous) setView("changes");
  }

  const state = example ? "Sample" : reader.loading ? "Checking…" : reader.error ? "Last available"
    : !reader.status ? "Local copy" : latest?.from_cache ? "Cached" : "Retrieved";
  return <section className="panel wxd-panel-grow wxb-reader" aria-label="NOAA bulletin reader" data-help="catalog">
    <header>
      <div className="wxb-name">
        <FileText aria-hidden="true"/>
        <h2>{latest?.title || selectedTitle || "NOAA bulletin reader"}</h2>
        {latest && <span className="wxb-badge" data-warn={example || !!reader.error}>{state}</span>}
      </div>
      <div className="wxb-actions">
        {example ? <button type="button" onClick={() => setExample(false)}><ArrowLeft/> Close example</button> :
          selectedTitle && <button type="button" onClick={onRefresh} disabled={reader.loading}>
            <RefreshCw className={reader.loading ? "spin" : ""}/> Refresh
          </button>}
        {shown && <OriginalActions key={mode + shown.fetched_at} issue={shown} view={mode} onCopy={onCopy} onInspect={onInspect}/>}
      </div>
    </header>
    {!example && reader.error && <div role="alert" className="wxb-warning">
      {latest ? "Refresh failed. Keeping the last available bulletin. " : "Bulletin unavailable. "}{reader.error}
    </div>}
    {!pair || !shown || !latest ? <div className="wxb-empty">
      <FileText size={26}/>
      {reader.loading ? <p role="status">Fetching bulletin…</p> :
        <><h3>{selectedTitle ? "No saved copy" : "Choose a bulletin"}</h3>
          <p>Select a product in the NOAA text catalog. When its text changes, step through the revisions or read either full copy.</p>
          <button type="button" className="wxb-next" onClick={() => setExample(true)}>Try example <ArrowRight/></button></>}
    </div> : <>
      <div className="wxb-meta">
        <span>{shown.region} · Retrieved {stamp(shown)}</span>
        {!!shown.raw_bytes && <details>
          <summary>{shown.raw_bytes.toLocaleString()} B · Airtime</summary>
          <div>{shown.raw_bytes.toLocaleString()} B → {(shown.zlib_bytes ?? 0).toLocaleString()} B
            {shown.compression_ratio ? " (" + shown.compression_ratio.toFixed(1) + "×)" : ""} ·
            {" 4.07k " + fmtAirtime(shown.tx_time_s_4kbps)} · 2.4k {fmtAirtime(shown.tx_time_s_2400bps)} · 1.2k {fmtAirtime(shown.tx_time_s_1200bps)}
          </div>
        </details>}
      </div>
      {previous && <div role="group" aria-label="Bulletin version" className="wxb-versions">
        <button type="button" onClick={() => setView("changes")} aria-pressed={mode === "changes"}>
          Changes ({changes.length})</button>
        <button type="button" onClick={() => setView("latest")} aria-pressed={mode === "latest"}>Latest</button>
        <button type="button" onClick={() => setView("previous")} aria-pressed={mode === "previous"}>Previous</button>
      </div>}
      {!example && <div className="wxb-notices" role="status">
        {reader.temporary && <span className="wxb-warning">History is available for this session only. Browser storage could not be updated.</span>}
        {reader.refreshed && reader.status === "unchanged" && <span>Text unchanged.{previous && " Last comparison retained."}</span>}
        {!previous && <div>Refresh after a revision to compare both copies.
          <button type="button" onClick={() => setExample(true)}>Try example</button></div>}
      </div>}
      {!example && (sections.length > 1 || pin || sections[0]?.id.startsWith("zone:")) &&
        <div className="wxb-scope">
          <label>Compare
            <select aria-label="Compare section" value={scope} onChange={e => choose(e.target.value)}>
              <option value="">All sections</option>
              {pin && !sections.some(s => s.id === pin.id) && <option value={pin.id}>★ {pin.title} (missing)</option>}
              {sections.map(s=><option key={s.id} value={s.id}>{pin?.id === s.id ? "★ " : ""}{s.title}{s.missing ? " (previous only)" : ""}</option>)}
            </select>
          </label>
          <button type="button" aria-pressed={pinned} disabled={!scope || reader.loading}
            title="Remember one section for this product on this browser"
            onClick={() => onPin(pinned || !selected ? undefined : {id:selected.id, title:selected.title})}>
            <Star fill={pinned ? "currentColor" : "none"}/>{pinned ? "Unstar" : pin ? "Replace star" : "Star section"}
          </button>
        </div>}
      {mode === "changes" && previous ?
        <ChangeReview key={scope + ":" + previous.fetched_at} pair={pair} changes={filtered} total={changes.length}
          missing={!!scope && !selected} showAll={() => choose("")} metadataChanged={metadataChanged}/> :
        <pre key={mode} className="wxd-reader-pre" tabIndex={0}
          aria-label={mode === "previous" ? "Previous original bulletin" : "Latest original bulletin"}>{shown.body}</pre>}
    </>}
  </section>;
}
