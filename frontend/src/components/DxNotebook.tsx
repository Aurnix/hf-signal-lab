import { useMemo, useRef, useState } from "react";
import { BookOpen, Compass, Plus, Sunrise, X } from "lucide-react";
import { compareLight, MINUTE, utcLabel } from "../grayline";
import { entryKinds, findEntries, readBook, samePoint, site, writeBook, type Entry, type Site } from "../notebook";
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
  function commit(deleting: boolean) {
    if (!to) return;
    const entry = {
      ...draft, label: draft.label.trim(), station: site(from), target: site(to),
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
          <small>{stamp(e.recorded)}</small>
        </button>)}
        {!visible.length && <p>{book.entries.length ? "No matching entries." : "Save a path to start your notebook."}</p>}
      </div>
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
        <form onSubmit={e => { e.preventDefault(); if (!remove) commit(false); }}>
          <label>Callsign or label
            <input value={draft.label} required maxLength={64} onChange={e => change({ label: e.target.value })} />
          </label>
          <label>Entry type
            <select value={draft.kind} onChange={e => change({ kind: e.target.value as Entry["kind"] })}>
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
              <strong>Delete this entry?</strong>
              <button className="chrome-btn" type="button" onClick={() => setRemove(false)}>Cancel</button>
              <button className="chrome-btn dx-delete" type="button" onClick={() => commit(true)}>Confirm delete</button>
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
