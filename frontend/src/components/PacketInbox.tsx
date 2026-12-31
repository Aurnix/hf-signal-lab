import { useState } from "react";
import { Download, Mail, RefreshCw, Trash2 } from "lucide-react";
import { packetSource } from "../network/weather";
import { fmtBaro, fmtTemp, fmtWind } from "../api";
import { packetLabel } from "../feeds";
import { packetMatches, deletionAllowed } from "../dispatch";
import { formatUtc, packetTime } from "../inbox";
import { useInbox } from "../inboxContext";
import type { HfRxPacketRecord } from "../types";
import "./inbox.css";

function sanitizeFilenamePart(val: string | null | undefined, fallback: string): string {
  const cleaned = (val || "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || fallback;
}

function exportWx2File(pkt: HfRxPacketRecord): void {
  const call = sanitizeFilenamePart(pkt.from_callsign, "HFRX");
  const grid = sanitizeFilenamePart(pkt.qth?.grid, "GRID");
  const filename = `${pkt.origin === "simulation" ? "SIMULATED_" : ""}${call}_${grid}.wx2`;
  const blob = new Blob([pkt.wire_b64 || ""], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

const sources = [
  ["local_gfs", "Local GFS"], ["local_weather", "Local WX"], ["import", "Imported"],
  ["simulation", "Simulated"], ["legacy", "Other / legacy"],
];

interface Props {
  compact?: boolean;
  search?: string;
  setSearch?: (text: string) => void;
}

export function PacketInbox({ compact, search, setSearch }: Props) {
  const { store, packets, loading, opening, deleting, active, units, error, open, draftWeather } = useInbox();
  const [query, setQuery] = useState("");
  const [source, setSource] = useState("");
  const [confirm, setConfirm] = useState<HfRxPacketRecord | null>(null);
  const term = search ?? query;
  const change = (value: string) => { setConfirm(null); (setSearch ?? setQuery)(value); };
  const visible = packets.filter(p => (!source || (p.origin ?? "legacy") === source) && packetMatches(p, term));
  return <section className={"wx-inbox" + (compact ? " compact" : "")} aria-label="WX2 inbox">
    <div className="wx-filters">
      <input className="input-field" aria-label="Search packet inbox" type="search" value={term}
        placeholder="Callsign, grid or CRC" onChange={e => change(e.target.value)} />
      <select className="chrome-select" aria-label="Packet source" value={source}
        onChange={e => { setSource(e.target.value); setConfirm(null); }}>
        <option value="">All sources</option>
        {sources.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select>
      <button className="chrome-btn" title="Refresh stored packets" aria-label="Refresh inbox"
        disabled={loading} onClick={() => { setConfirm(null); void store.refresh(); }}>
        <RefreshCw size={12} className={loading ? "spin" : ""} />
      </button>
      <span role="status">{visible.length} / {packets.length}</span>
    </div>
    {error && <p className="wx-issue" role="alert">{error}</p>}
    {!visible.length && (packets.length ? <p>No matches. <button className="chrome-btn"
      onClick={() => { setSource(""); change(""); }}>Clear filters</button></p>
      : !error && <p>{loading ? "Reading inbox…" : "No saved packets. Import a WX2 file or save a local forecast."}</p>)}
    <div className="wx-cards">
      {visible.map(pkt => {
        const s = pkt.summary;
        const current = active === pkt.id;
        const reading = opening === pkt.id;
        const identity = pkt.from_callsign + " · " + pkt.crc32_hex + " · " + pkt.received_at;
        const asking = confirm?.id === pkt.id && confirm.received_at === pkt.received_at && confirm.crc32_hex === pkt.crc32_hex;
        const tempF = s?.temp_f ?? (s?.temp_c != null ? s.temp_c * 1.8 + 32 : null);
        const temp = fmtTemp(tempF, s?.temp_c, units);
        const saved = formatUtc(Date.parse(pkt.received_at));
        if (compact) return <button key={pkt.id} className="wx-record wx-open" type="button" data-active={current}
          disabled={!!opening || deleting === pkt.id} onClick={() => open(pkt.id)}
          title={pkt.station_name + " · " + identity + " · Open in Weather"}>
          <span><strong>{pkt.from_callsign}</strong> · {packetLabel(pkt)} · {pkt.qth?.grid}</span>
          <span className="wx-valid">{packetTime(pkt)}</span>
          <span>Saved {saved}</span>
          <span>{temp} · {pkt.wire_bytes} B · {reading ? "Opening…" : current ? "Viewing" : "Open →"}</span>
        </button>;
        const wind = fmtWind(s?.wind_dir_card || "", s?.wind_kt, null, s?.wind_kt == null ? null : s.wind_kt * 1.852, null, units);
        return <article key={pkt.id} className="wx-record" data-active={current}>
          <header>
            <strong>{pkt.from_callsign}</strong>
            <span data-origin={pkt.origin}>{packetLabel(pkt)}</span>
            {current && <b>Viewing</b>}
          </header>
          <div className="wx-station">{pkt.qth?.grid} · {pkt.station_name || pkt.qth?.icao || "Unknown station"}</div>
          <div className="wx-valid">{packetTime(pkt)}</div>
          <div>Saved {saved}</div>
          <div className="wx-conditions">
            {temp} · {fmtBaro(s?.baro_hpa, s?.baro_hpa == null ? null : s.baro_hpa / 33.8638866667, units)} · {wind}
          </div>
          <div>{pkt.wire_bytes} B · CRC {pkt.crc32_hex}{s?.has_marine ? " · Marine" : ""}</div>
          <div className="wx-actions">
            <button className="chrome-btn accent" aria-label={"Open in Weather · " + identity} disabled={!!opening || deleting === pkt.id} title={identity}
              onClick={() => { setConfirm(null); open(pkt.id); }}>{reading ? "Opening…" : "Open in Weather"}</button>
            {draftWeather && <button type="button" className="chrome-btn" aria-label={"Mail WX2 " + identity}
              title="Attach this weather grid and station coordinates to a new Skywave Mail draft"
              disabled={!pkt.wire_b64} onClick={() => draftWeather(packetSource(pkt))}><Mail size={13}/></button>}
            <button className="chrome-btn" aria-label={"Export WX2 " + identity}
              title={pkt.origin === "simulation" ? "Export simulated .wx2 · Only the filename identifies the simulation" : "Export .wx2"}
              disabled={!pkt.wire_b64} onClick={() => exportWx2File(pkt)}><Download size={12}/></button>
            <button className="chrome-btn" aria-label={"Delete packet " + identity} aria-expanded={asking}
              disabled={current || !!deleting || reading} title={current ? "Return to live weather before deleting" : "Delete packet"}
              onClick={() => setConfirm(asking ? null : pkt)}><Trash2 size={12}/></button>
          </div>
          {asking && !current && <div className="wx-confirm">
            <div>Delete {pkt.from_callsign} · {pkt.crc32_hex} from this workstation?</div>
            <button className="chrome-btn" onClick={() => setConfirm(null)}>Cancel</button>
            <button className="chrome-btn" disabled={reading || !!deleting} onClick={() => {
              if (deletionAllowed(pkt.id, active, confirm?.id ?? null, !!deleting)) void store.remove(pkt.id, active);
              setConfirm(null);
            }}>Delete</button>
          </div>}
        </article>;
      })}
    </div>
  </section>;
}
