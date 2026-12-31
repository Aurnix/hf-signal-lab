import { useEffect, useRef, useState } from "react";
import { Mail, MessageCircle, Pencil, Plus, X } from "lucide-react";
import { useStation } from "./station";
import { validCall } from "./shared";
import type { Contact } from "./types";

export function MailContacts({ initial, close, write }: {
  initial: string;
  close: () => void;
  write: (call: string) => void;
}) {
  const api = useStation();
  const active = api.station.contacts.find(c => c.call === initial);
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [call, setCall] = useState(initial);
  const [name, setName] = useState(active?.name ?? "");
  const [note, setNote] = useState(active?.note ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [forget, setForget] = useState(false);
  const [editing, setEditing] = useState(!!initial);
  const contacts = api.station.contacts.filter(c => c.call !== api.station.callsign &&
    [c.call, c.name, c.note].join(" ").toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a,b) => Number(b.saved) - Number(a.saved) || (a.name || a.call).localeCompare(b.name || b.call));
  const saved = api.station.contacts.some(c => c.call === call && c.saved);
  useEffect(() => { dialog.current?.showModal(); }, []);

  function edit(item?: Contact) {
    setCall(item?.call ?? "");
    setName(item?.name ?? "");
    setNote(item?.note ?? "");
    setError("");
    setForget(false);
    setEditing(true);
  }
  async function save(remove: boolean) {
    if (!validCall(call) || call === api.station.callsign) return setError("Enter another station’s callsign.");
    setBusy(true);
    try {
      if (remove) await api.forgetContact(call);
      else await api.contact(call, name.trim(), note.trim());
      api.notify(remove ? "Contact removed." : "Contact saved.", "ok");
      setEditing(false);
      setQuery("");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not update contact."); }
    finally { setBusy(false); }
  }
  return <dialog ref={dialog} className="sm-contacts" onClose={close} aria-label="Station contacts">
    <div className="sm-pane-top">
      <h2>{editing ? "Contact details" : "Contacts"}</h2>
      {!editing && <button onClick={() => edit()}><Plus/>Add</button>}
      <button aria-label="Close contacts" onClick={close}><X/></button>
    </div>
    {editing ? <form onSubmit={e => { e.preventDefault(); void save(false); }}>
      <label>Callsign<input autoComplete="off" autoFocus={!call} value={call}
        onChange={e => { setCall(e.target.value.trim().toUpperCase()); setForget(false); }}/></label>
      <label>Display name<input value={name} autoFocus={!!call} onChange={e => setName(e.target.value)}/></label>
      <label>Notes<textarea value={note} rows={3} onChange={e => setNote(e.target.value)}/></label>
      {error && <p role="alert" className="sm-danger">{error}</p>}
      <div className="sm-replies">
        <button className="sm-primary" disabled={busy}>Save contact</button>
        <button type="button" disabled={busy} onClick={() => setEditing(false)}>Cancel</button>
        {saved && <button type="button" disabled={busy} onClick={() => forget ? void save(true) : setForget(true)}>
          {forget ? "Confirm removal" : "Remove"}
        </button>}
      </div>
    </form> : <>
      <input type="search" aria-label="Search contacts" placeholder="Find a name or callsign" autoComplete="off"
        value={query} onChange={e => setQuery(e.target.value)}/>
      {!contacts.length && <p>{query ? "No matches." : "Add a station to start your address book."}</p>}
      {contacts.map(c => <div className="sm-contact-row" key={c.call}>
        <div><strong>{c.name || c.call}</strong><small>{c.name && c.call + " · "}{c.saved ? "Saved" : "Heard"}</small></div>
        <button aria-label={"Write mail to " + c.call} title="Mail" onClick={() => { close(); write(c.call); }}><Mail/></button>
        <button aria-label={"Chat with " + c.call} title="Chat" onClick={() => { close(); api.openDM(c.call); }}><MessageCircle/></button>
        <button aria-label={"Edit " + c.call} title="Edit" onClick={() => edit(c)}><Pencil/></button>
      </div>)}
    </>}
  </dialog>;
}
