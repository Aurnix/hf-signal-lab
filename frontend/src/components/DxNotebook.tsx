import { useMemo, useRef, useState } from "react";
import { BookOpen, Compass, Headphones, Plus, Sunrise, Trash2, X } from "lucide-react";
import { compareLight, MINUTE, utcLabel } from "../grayline";
import {
  attemptCounts, attemptResults, entryKinds, findEntries, readBook, recordAttempt, samePoint,
  site, writeBook, type Attempt, type Entry, type Site,
} from "../notebook";
import "./dxNotebook.css";

interface Props {
  station: Site;
  nowMs: number;
  target?: Site;
  onRecall?: (target: Site) => void;
}

export function DxNotebook(props: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const dirty = useRef(false);
  const canLeave = () => !dirty.current || window.confirm("Discard unsaved notebook changes?");
  const close = () => { if (canLeave()) ref.current?.close(); };
  return <>
    <button type="button" className="bracket-btn dx-book-open" aria-haspopup="dialog"
      title="Save paths, check shared twilight and log notes in this browser"
      onClick={() => { dirty.current = false; setOpen(true); ref.current?.showModal(); }}>
      <BookOpen size={12} /> DX notebook
    </button>
    <dialog ref={ref} aria-labelledby="dx-title" className="dx-book"
      onCancel={e => { if (!canLeave()) e.preventDefault(); }} onClose={() => setOpen(false)}>
      <header><BookOpen size={17} /><h2 id="dx-title">DX notebook</h2>
        <span>Local only · No radio or email</span>
        <button type="button" className="chrome-btn" aria-label="Close DX notebook" onClick={close}><X size={15} /></button>
      </header>
      {open && <Pages {...props} canLeave={canLeave} setDirty={v => { dirty.current = v; }}
        close={() => ref.current?.close()} />}
    </dialog>
  </>;
}

function SharedLight({ station, target, nowMs }: Props) {
  const start = Math.floor(nowMs / MINUTE) * MINUTE;
  const windows = useMemo(() => target && compareLight(start, station, target).shared,
    [start, station.lat, station.lon, target?.lat, target?.lon]);
  if (!windows) return null;
  return <div className="dx-windows">
    <b><Sunrise size={14} /> Shared twilight · Next 24h</b>
    {windows.length === 0 && <span>No overlap</span>}
    {windows.map(w => <span key={w.start}>
      {w.start === 0 ? "Now" : utcLabel(start + w.start * MINUTE)} – {utcLabel(start + w.end * MINUTE)}
      {" · "}{w.end - w.start}m
    </span>)}
    <small>Estimated from sunlight at both ends. Radio conditions can differ.</small>
  </div>;
}

type PageProps = Props & { canLeave: () => boolean; setDirty: (dirty: boolean) => void; close: () => void };
const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";
const draftFor = (target?: Site) => ({ label: target?.name.slice(0, 64) ?? "", kind: entryKinds[0] as Entry["kind"], band: "", notes: "" });
const fields = ({ label, kind, band, notes }: Entry) => ({ label, kind, band, notes });

function AttemptLog({ plan, blocked, edited, save }: {
  plan: Entry;
  blocked: boolean;
  edited: boolean;
  save: (entry: Entry) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const history = useRef<HTMLDetailsElement>(null);
  const initial = useRef("");
  const [when, setWhen] = useState("");
  const [result, setResult] = useState<Attempt["result"]>();
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [removeError, setRemoveError] = useState("");
  const items = plan.attempts ?? [];
  const { heard, tried, skipped } = attemptCounts(items);
  function open() {
    initial.current = new Date().toISOString().slice(0, 16);
    setWhen(initial.current); setResult(undefined); setNote(""); setError("");
    dialog.current?.showModal();
  }
  const canCancel = () => (!result && !note && when === initial.current) ||
    window.confirm("Discard this unsaved result?");
  function record() {
    if (!result || blocked || edited) return;
    try {
      save(recordAttempt(plan, result, when, note));
      setRemoveError("");
      dialog.current?.close();
      if (history.current) history.current.open = true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save this result.");
    }
  }
  function remove(item: Attempt) {
    if (!window.confirm(`Remove “${item.result}” at ${stamp(item.at)}? The plan stays saved.`)) return;
    try {
      save({ ...plan, attempts: items.filter(a => a !== item) });
      setRemoveError("");
      opener.current?.focus();
    } catch (e) {
      setRemoveError(e instanceof Error ? e.message : "Could not remove this result.");
    }
  }
  return <div className="dx-log">
    <div className="dx-row">
      <strong><Headphones size={15} aria-hidden /> Listening log</strong>
      <button ref={opener} type="button" className="chrome-btn" aria-haspopup="dialog" disabled={blocked || edited}
        onClick={open}><Plus size={14} /> Record attempt</button>
    </div>
    {edited && <small>Save plan changes before updating the log.</small>}
    {removeError && <p role="alert">{removeError}</p>}
    <details ref={history} hidden={!items.length}>
      <summary><span role="status">{heard} heard · {tried} attempted · {skipped} skipped</span></summary>
      <ol aria-label="Recorded outcomes">
        {items.map((item, i) => <li key={i}>
          <div>
            <strong data-result={item.result}>{item.result}</strong> · {stamp(item.at)}
            {item.band && <small> · {item.band}</small>}
            {item.note && <div>{item.note}</div>}
          </div>
          <button type="button" className="chrome-btn" disabled={blocked || edited}
            aria-label={`Remove ${item.result} at ${stamp(item.at)}`}
            onClick={() => remove(item)}><Trash2 size={13}/></button>
        </li>)}
      </ol>
    </details>
    <dialog ref={dialog} className="dx-record" aria-labelledby="dx-record-title"
      onCancel={e => { e.stopPropagation(); if (!canCancel()) e.preventDefault(); }}
      onClose={e => e.stopPropagation()}>
      <form onSubmit={e => { e.preventDefault(); record(); }}>
        <h3 id="dx-record-title"><Headphones size={17} aria-hidden /> Record attempt</h3>
        <div className="dx-plan">
          <strong>{plan.label}</strong>
          <div>{plan.station.grid} → {plan.target.grid}{plan.band && " · " + plan.band}</div>
        </div>
        <fieldset>
          <legend>Outcome</legend>
          <div className="dx-outcomes">
            {attemptResults.map(option => <label key={option}>
              <input type="radio" name="result" value={option} required checked={result === option}
                onChange={() => setResult(option)} />{option}
            </label>)}
          </div>
          <small>Skipped stays in the log and does not count as an attempt.</small>
        </fieldset>
        <label>When (UTC)
          <input type="datetime-local" value={when} required onChange={e => setWhen(e.target.value)} />
        </label>
        <label>Note (optional)
          <textarea rows={2} maxLength={280} placeholder="Antenna, conditions or signal report"
            value={note} onChange={e => setNote(e.target.value)} />
        </label>
        {error && <p role="alert">{error}</p>}
        <small>Saved in this browser, shared across local station profiles.</small>
        <div className="dx-row">
          <button className="chrome-btn" type="button" onClick={() => canCancel() && dialog.current?.close()}>Cancel</button>
          <button className="chrome-btn dx-save-result" type="submit" disabled={!result || !when || blocked || edited}>
            Save result
          </button>
        </div>
      </form>
    </dialog>
  </div>;
}

function Pages({ station, nowMs, target, onRecall, canLeave, setDirty, close }: PageProps) {
  const [book, setBook] = useState(() => readBook());
  const [selected, setSelected] = useState<Entry | undefined>(() => target ? undefined : book.entries[0]);
  const [draft, setDraft] = useState(() => selected ? fields(selected) : draftFor(target));
  const [query, setQuery] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [remove, setRemove] = useState(false);
  const from = selected?.station ?? station;
  const to = selected?.target ?? target;
  const visible = findEntries(book.entries, query);
  const change = (patch: Partial<typeof draft>) => {
    const updated = { ...draft, ...patch };
    setDraft(updated);
    setDirty(JSON.stringify(updated) !== JSON.stringify(selected ? fields(selected) : draftFor(target)));
    setMessage(""); setRemove(false);
  };
  function select(entry?: Entry) {
    setSelected(entry); setDraft(entry ? fields(entry) : draftFor(target));
    setDirty(false); setRemove(false); setError(""); setMessage("");
  }
  function saveLog(next: Entry) {
    setBook(writeBook(book, book.entries.map(e => e.id === next.id ? next : e)));
    setSelected(next);
    setError(""); setMessage("Listening log updated.");
  }
  function commit(deleting: boolean) {
    if (!to) return;
    const entry = {
      ...draft, label: draft.label.trim(), station: site(from), target: site(to),
      attempts: selected?.attempts,
      recorded: selected?.recorded ?? Date.now(),
      id: selected?.id ?? (Date.now().toString(36) + "-" + Math.random().toString(36).slice(2)),
    };
    const entries = deleting ? book.entries.filter(e => e.id !== selected?.id)
      : selected ? book.entries.map(e => e.id === selected.id ? entry : e) : [entry, ...book.entries];
    try {
      setBook(writeBook(book, entries));
      setQuery("");
      select(deleting ? (target ? undefined : entries[0]) : entry);
      setMessage(deleting ? "Entry deleted." : "Saved in this browser.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save this change.");
    }
  }
  return <div className="dx-pages">
    <aside>
      <div className="dx-row">
        <strong>Saved · {book.entries.length}</strong>
        {target && <button type="button" className="chrome-btn" onClick={() => canLeave() && select()}>
          <Plus size={13} /> New entry
        </button>}
      </div>
      <input type="search" value={query} onChange={e => setQuery(e.target.value)}
        aria-label="Search DX notebook" placeholder="Grid, label or notes" />
      <div className="dx-index">
        {visible.map(e => <button key={e.id} type="button" aria-pressed={e.id === selected?.id}
          onClick={() => { if (e.id !== selected?.id && canLeave()) select(e); }}>
          <strong>{e.label}</strong>
          <span>{e.station.grid} → {e.target.grid} · {e.kind}</span>
          <small>{stamp(e.recorded)}{e.attempts?.length ? " · Log " + e.attempts.length : ""}</small>
        </button>)}
        {!visible.length && <p>{book.entries.length ? "No matching entries." : "Save a path to start your notebook."}</p>}
      </div>
      <small className="dx-storage">
        All station profiles share this browser’s notebook at this address and port.
        After the first save, older versions use a separate copy.
      </small>
    </aside>
    <section>
      {(book.error || error) && <p role="alert">{book.error || error}</p>}
      {to ? <>
        <div className="dx-row">
          <strong>{selected ? stamp(selected.recorded) : "Current map path"}</strong>
          {selected && onRecall && <button type="button" className="chrome-btn"
            onClick={() => { if (canLeave()) { onRecall(selected.target); close(); } }}>
            <Compass size={14} /> Recall target
          </button>}
        </div>
        <div className="dx-route">
          <div><strong>{from.grid}</strong>{from.name}</div><span>→</span>
          <div><strong>{to.grid}</strong>{to.name}</div>
        </div>
        {selected && !samePoint(from, station) && onRecall &&
          <p>Saved path shown. Recall starts from the current station ({station.grid}) and recalculates the path.</p>}
        <SharedLight station={from} target={to} nowMs={nowMs} />
        {selected?.kind === "Plan" && <AttemptLog key={selected.id} plan={selected}
          edited={JSON.stringify(draft) !== JSON.stringify(fields(selected))}
          blocked={!!book.error || remove} save={saveLog} />}
        <form onSubmit={e => { e.preventDefault(); if (!remove) commit(false); }}>
          <label>Callsign or label
            <input value={draft.label} required maxLength={64} onChange={e => change({ label: e.target.value })} />
          </label>
          <label>Entry type
            <select value={draft.kind} disabled={!!selected?.attempts?.length}
              title={selected?.attempts?.length ? "A plan with logged results stays a Plan" : undefined}
              onChange={e => change({ kind: e.target.value as Entry["kind"] })}>
              {entryKinds.map(k => <option key={k}>{k}</option>)}
            </select>
          </label>
          <label>Band / mode
            <input value={draft.band} placeholder="20m USB" maxLength={40} onChange={e => change({ band: e.target.value })} />
          </label>
          <label>Notes
            <textarea rows={3} maxLength={1200} value={draft.notes} placeholder="Frequency, signal report, next attempt…"
              onChange={e => change({ notes: e.target.value })} />
          </label>
          <div className="dx-row">
            {remove ? <>
              <strong>{selected?.attempts?.length ? "Delete this plan and its listening log?" : "Delete this entry?"}</strong>
              <button className="chrome-btn" type="button" onClick={() => setRemove(false)}>Cancel</button>
              <button className="chrome-btn dx-delete" type="button" onClick={e => {
                // React may reuse this button as Save entry before the click finishes.
                e.preventDefault();
                commit(true);
              }}>Confirm delete</button>
            </> : <>
              {selected && <button className="chrome-btn dx-delete" type="button" disabled={!!book.error}
                onClick={() => setRemove(true)}>Delete</button>}
              <span role="status">{message}</span>
              <button type="submit" className="bracket-btn active" disabled={!draft.label.trim() || !!book.error}>
                {selected ? "Save changes" : "Save entry"}
              </button>
            </>}
          </div>
        </form>
      </> : <p>{onRecall ? "Enter a valid grid or choose a preset on the world map." :
        "Open the live Space map to save a new path or recall a target. Existing notes remain available here."}</p>}
    </section>
  </div>;
}
