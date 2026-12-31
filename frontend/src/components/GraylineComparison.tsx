import { useMemo, useRef, useState } from "react";
import { Sunrise, X } from "lucide-react";
import { compareLight, DAY, light, MINUTE, utcLabel, type Coordinates } from "../grayline";
import "./grayline.css";

type Site = Coordinates & { grid: string; name: string };
type Props = { station: Site; target: Site; nowMs: number };
const x = (minute: number) => 40 + 660 * minute / DAY;
const y = (angle: number) => 105 - angle;
const curve = (series: number[]) => series.map((deg, i) =>
  i % 4 === 0 ? x(i).toFixed(1) + "," + y(deg).toFixed(1) : "").filter(Boolean).join(" ");
const angleLabel = (deg: number) => (deg > 0 ? "+" : "") + deg.toFixed(1) + "°";

export function GraylineComparison(props: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="bracket-btn gray-open" aria-haspopup="dialog"
      title="Compare twilight at both ends of the DX path over the next 24 hours"
      onClick={() => { setOpen(true); ref.current?.showModal(); }}>
      <Sunrise size={12} /> Twilight 24h
    </button>
    <dialog ref={ref} aria-labelledby="gray-heading" className="gray-dialog" onClose={() => setOpen(false)}>
      <header>
        <Sunrise size={17} />
        <h2 id="gray-heading">Grayline · 24-hour path comparison</h2>
        <button type="button" className="chrome-btn" aria-label="Close path comparison"
          onClick={() => ref.current?.close()}><X size={14} /></button>
      </header>
      {open && <Tracks {...props} />}
    </dialog>
  </>;
}

function Tracks({ station, target, nowMs }: Props) {
  const start = Math.floor(nowMs / MINUTE) * MINUTE;
  const [pin, setPin] = useState<number | null>(null);
  const index = pin == null ? 0 : Math.max(0, Math.min(DAY, (pin - start) / MINUTE));
  const select = (i: number) => setPin(i ? start + i * MINUTE : null);
  const stamp = (i: number) => utcLabel(start + i * MINUTE);
  const { local, dx, localWindows, dxWindows, shared, curves } = useMemo(() => {
    const result = compareLight(start, { lat: station.lat, lon: station.lon }, { lat: target.lat, lon: target.lon });
    return { ...result, curves: [curve(result.local), curve(result.dx)] };
  }, [start, station.lat, station.lon, target.lat, target.lon]);

  const ends = [
    { site: station, label: "Station", color: "#5eead4", series: local, windows: localWindows },
    { site: target, label: "DX", color: "#ffb86b", series: dx, windows: dxWindows },
  ];
  const status = ends.map(e => e.site.grid + " " + light(e.series[index]) + " " + angleLabel(e.series[index])).join(", ");
  const overlap = shared.some(span => span.start <= index && index < span.end);
  return <div className="gray-body">
    <div className="gray-time">
      <span>UTC · {index ? "Inspect" : "Now"}</span>
      <strong>{stamp(index)}</strong>
      <button type="button" className="chrome-btn" onClick={() => select(0)}>Now</button>
    </div>
    <div className="gray-ends">
      {ends.map(({ label, site, color, series, windows }, j) =>
        <section key={label} style={{ borderTop: "2px " + (j ? "dashed " : "solid ") + color }}>
          <b style={{ color }}>{label} · {site.grid}</b>
          <span title={site.name}>{site.name}</span>
          <strong>{light(series[index])} · {angleLabel(series[index])}</strong>
          <div className="gray-jumps">
            {windows.length ? windows.map(w =>
              <button key={w.start} type="button" className="chrome-btn"
                aria-label={label + " twilight from " + stamp(w.start) + " until " + stamp(w.end)}
                onClick={() => select(w.start)}>{stamp(w.start)} · {w.end - w.start}m</button>
            ) : "No twilight in this period"}
          </div>
        </section>)}
    </div>
    <svg viewBox="0 0 740 230" role="img" aria-label={"Solar elevation in degrees. " + status}>
      <rect x="40" y="15" width="660" height="90" fill="#182f45" />
      <rect x="40" y="105" width="660" height="6" fill="#907237"/>
      {[90, 45, 0, -45, -90].map(angle => <g key={angle}>
        <line x1="40" x2="700" y1={y(angle)} y2={y(angle)} stroke="#45617b" strokeDasharray={angle ? "2 4" : undefined} />
        <text x="35" y={y(angle) + 4} textAnchor="end">{angle}°</text>
      </g>)}
      {[0, 4, 8, 12, 16, 20, 24].map(hour => {
        const minute = hour * 60;
        return <g key={hour}>
          <line x1={x(minute)} x2={x(minute)} y1="15" y2="195" stroke="#486887" opacity=".55"/>
          <text x={x(minute)} y="211" textAnchor="middle">{stamp(minute).slice(6)}</text>
          {(hour === 0 || hour === 24 || stamp(minute).slice(0,5) !== stamp(minute-240).slice(0,5)) &&
            <text x={x(minute)} y="225" textAnchor="middle">{stamp(minute).slice(0,5)}</text>}
        </g>;
      })}
      {shared.map(w => <rect key={w.start} x={x(w.start)} y="15" height="180"
        width={Math.max(1, x(w.end) - x(w.start))} fill="#ffd86b" opacity=".27"/>)}
      <line x1={x(index)} x2={x(index)} y1="10" y2="199" stroke="#fff" />
      {ends.map(({ label, color, series }, j) => <g key={label}>
        <polyline points={curves[j]} fill="none" stroke={color} strokeWidth="2.3" strokeDasharray={j ? "6 3" : undefined}/>
        <circle cx={x(index)} cy={y(series[index])} r={j ? 3 : 5} fill={color} stroke="#081323"/>
      </g>)}
    </svg>
    <input type="range" min={0} max={DAY} step={1} value={index} aria-label="Inspect path time in UTC"
      aria-valuetext={stamp(index) + ", " + status} onChange={e => select(Number(e.target.value))}/>
    <div className="gray-shared">
      <b>{overlap ? "Shared twilight at cursor" : "Shared twilight"}</b>
      {shared.length ? shared.map(w => <button type="button" key={w.start} className="chrome-btn"
        onClick={() => select(w.start)}>{stamp(w.start)} – {stamp(w.end)} · {w.end - w.start}m</button>)
        : <span>No overlap in the next 24 hours</span>}
    </div>
    <p>Choose a time above or scrub one minute at a time. Twilight spans solar elevations from −6° to 0° inclusive.
      Gold columns show overlap at both stations. Times use estimated solar geometry sampled each minute.
      Radio conditions stay at their current time. Twilight alone cannot predict a contact.</p>
  </div>;
}
