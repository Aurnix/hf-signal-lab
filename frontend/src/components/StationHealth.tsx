import { showTopic } from "../manual";
import { useEffect, useState } from "react";
import { Activity } from "lucide-react";
import { arrivalStats, batteryLabel, stationState, surfaceFields, type HomeReading, type StationReport } from "../pwsHealth";
import type { PwsConfig } from "../types";
import "./stationHealth.css";

const modes = { ecowitt_push: "LAN push", ambient_cloud: "Ambient Cloud", wu_pws: "Weather Underground", custom_json: "Custom JSON" };

export function useStationReport(reading: HomeReading | null, busy: boolean) {
  const [report, setReport] = useState<StationReport | null>(null);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    setReport(null);
    if (busy) return;
    const controller = new AbortController();
    let timer = 0;
    async function check() {
      try {
        const res = await fetch("/api/pws/health", { cache: "no-store", signal: controller.signal });
        if (!res.ok) throw Error();
        const data: StationReport = await res.json();
        if (!Array.isArray(data.arrivals) || data.arrivals.length !== 60) throw Error();
        if (controller.signal.aborted) return;
        setReport(data);
        setOffline(false);
      } catch {
        if (!controller.signal.aborted) setOffline(true);
      }
      if (!controller.signal.aborted) timer = window.setTimeout(check, 10_000);
    }
    void check();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [reading?.received_at, busy]);
  return { report: busy ? null : report, offline };
}

function utc(iso?: string | null) {
  if (!iso || !Number.isFinite(Date.parse(iso))) return "Not reported";
  return new Date(iso).toISOString().slice(5, 19).replace("T", " ") + "Z";
}

export function StationHealth({ report, offline, config, reading, now }: {
  report: StationReport | null; offline: boolean; config: PwsConfig; reading: HomeReading | null; now: number;
}) {
  const { mode, enabled } = report ?? config;
  const preferred = report?.preferred ?? config.prefer_local_surface;
  const fields = reading ? surfaceFields(reading) : [];
  const present = fields.filter(f => f.present).length;
  const simulated = reading?.source === "simulation";
  const state = stationState(reading, now);
  const { count, longest } = arrivalStats(report?.arrivals ?? []);
  const tip = offline ? "Health service unavailable. Showing the last available snapshot. Check the backend version or connection."
    : !reading ? (!enabled ? mode === "ecowitt_push" ? "Set up a source below or simulate a packet to test this display." : "Enable this source in Setup or save LAN push mode to try a simulation."
      : mode === "ecowitt_push" ? "Waiting for a push. Check the console’s server address, port and path in Setup."
      : "Waiting for a poll. Sync Home weather and check your station settings.")
    : state === "Check clock" ? "The station clock is ahead. Check UTC on the console."
    : state !== "Recent" ? "Weather excludes reports at least 10 minutes old. Check the source and station clock."
    : !present ? "No outdoor surface fields. Check the outdoor array and packet format."
    : simulated ? "Test values only. Clear Local PWS disables fusion and removes the test history."
    : !reading.observed_at ? "No observation time supplied. Age uses receipt time only."
    : "Weather checks both times and excludes reports at least 10 minutes old.";
  return <section className="station-health" aria-label="Home station health">
    <div className="station-heading">
      <Activity size={15} aria-hidden />
      <strong>Station health · Home</strong>
      <button type="button" className="chrome-btn topic-help" title="Explain station health" aria-label="Explain station health" onClick={() => showTopic("health")}>?</button>
      <span>{modes[mode]} · {enabled ? preferred ? "Fusion enabled" : "Monitor only" : "Fusion off"}</span>
      <b className={"pill " + (offline || simulated || state !== "Recent" || !present ? "warn" : "ok")}>
        {simulated && "Simulation · "}{offline ? "Snapshot" : state}
      </b>
    </div>
    {reading && <>
      <dl>
        <div><dt>Last received</dt><dd>{utc(reading.received_at)}</dd></div>
        <div><dt>Observed</dt><dd>{utc(reading.observed_at)}</dd></div>
        <div><dt>Surface fields</dt><dd>{present} of 4</dd></div>
        <div><dt>Battery report</dt><dd>{batteryLabel(reading)}</dd></div>
      </dl>
      <div className="station-fields">
        {fields.map(f => <span key={f.label} className={f.present ? "" : "missing"}>
          {f.label} {f.present ? "✓" : "missing"}
        </span>)}
      </div>
      {report && <>
        <div className="station-arrivals" role="img" aria-label={count + " arrivals in the last 60 minute bins. Longest empty period " + longest + " full minutes."}>
          {report.arrivals.map((v, i) => {
            const time = new Date(Date.parse(report.as_of) - (59 - i) * 60000).toISOString().slice(11, 16);
            return <i key={i} className={v === null ? "unknown" : v ? "received" : "quiet"}
              title={time + "Z · " + (v === null ? "Before history" : v + " received")} />;
          })}
        </div>
        <div className="station-scale">
          <span>−59m · {count} received</span><span>Longest gap · {longest} full min</span><span>Now</span>
        </div>
      </>}
    </>}
    <div className="station-note">{tip}</div>
    {reading && <details>
      <summary>How to read station health</summary>
      Each bar covers one UTC minute. Tall bars mark receipts, short bars mark silence and dotted bars precede the first report.
      The last bar is still open. Cloud polls may repeat observations. Gaps can reflect polling cadence or time away from Home.
      This local monitor checks the backend every 10 seconds without contacting providers.
      History resets on clear, device change or server restart. Named battery codes are raw values. Check your gateway’s flag convention.
    </details>}
  </section>;
}
