import { Bookmark, X } from "lucide-react";
import { useState } from "react";
import { useWorkspaceState } from "../workspace";

export interface Setup {
  area: [string, string, string, string];
  resolution: number;
  hours: number[];
  fields: string[];
  localHour: number;
}

export function DispatchSetups({ setup, restore }: { setup: Setup | null; restore: (s: Setup) => void }) {
  const [saved, setSaved] = useWorkspaceState<{ name: string; setup: Setup }[]>("dispatch.savedSetups", []);
  const [editing, setEditing] = useState(false);
  const [label, setLabel] = useState("");
  const name = label.trim();
  const taken = saved.some(entry => entry.name.toLowerCase() === name.toLowerCase());
  const close = () => { setLabel(""); setEditing(false); };
  return <div className="wxd-setups">
    {editing ? <form onSubmit={e => {
      e.preventDefault();
      if (!name || !setup || taken) return;
      setSaved(prev => [...prev, { name, setup }]);
      close();
    }}>
      <input autoFocus className="input-field" aria-label="Setup name" maxLength={28}
        value={label} onChange={e => setLabel(e.target.value)} placeholder="Setup name"
        onKeyDown={e => { if (e.key === "Escape") close(); }} />
      <button className="chrome-btn" disabled={!name || !setup || taken}>{taken ? "Name in use" : "Save for session"}</button>
      <button className="chrome-btn" type="button" onClick={close}>Cancel</button>
    </form> : <button className="chrome-btn" disabled={!setup} onClick={() => setEditing(true)}
      title="Remember the area, resolution, times, fields and local hour until reload">
      <Bookmark size={11} /> Save setup
    </button>}
    {!!saved.length && <div className="wxd-chip-row">
      <span>Session</span>
      {saved.map(entry => <span className="wxd-saved" key={entry.name}>
        <button className="bracket-btn" title="Restore request settings" onClick={() => restore(entry.setup)}>{entry.name}</button>
        <button className="bracket-btn" aria-label={"Forget setup " + entry.name}
          onClick={() => setSaved(prev => prev.filter(item => item !== entry))}><X size={10}/></button>
      </span>)}
    </div>}
  </div>;
}
