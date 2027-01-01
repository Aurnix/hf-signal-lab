import { useInbox } from "../inboxContext";
import { homeKey } from "../mission";
import { MissionChecklist } from "./MissionChecklist";
import { ForecastCacheCard, type ForecastModel } from "./ForecastCacheCard";
import { formatUtc } from "../inbox";
import { PacketInbox } from "./PacketInbox";
import { WxImport } from "./WxImport";
import { packetLabel } from "../feeds";
import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  HardDrive,
  Radio,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Upload,
  WifiOff,
  X,
} from "lucide-react";
import { api, fmtFreqMHz } from "../api";
import type {
  DashboardPayload,
  HfRxPacketRecord,
  OfflineReadiness,
  SavedLocation,
} from "../types";

export interface OfflineFieldModalProps {
  dashboard: DashboardPayload | null;
  activeLocation: SavedLocation;
  onExitHfRx: () => void;
  onClose: () => void;
}

const REMOTE_PEER_PRESETS: { preset: string; callsign: string; label: string }[] = [
  { preset: "boston", callsign: "W1AW-10", label: "W1AW-10 Boston" },
  { preset: "monterey", callsign: "NMC-WX", label: "NMC-WX Monterey" },
  { preset: "seattle", callsign: "K7SEA-10", label: "K7SEA-10 Seattle" },
  { preset: "honolulu", callsign: "KH6WX-10", label: "KH6WX-10 Honolulu" },
  { preset: "anchorage", callsign: "KL7WX-10", label: "KL7WX-10 Alaska" },
];

interface PrestageStatus {
  tone: "ok" | "warn" | "err";
  status: string;
  gfsOk: number[];
  gfsFailed: number[];
  hrrrOk: number[];
  hrrrFailed?: number[];
  summary: string;
  elapsedS?: number;
}

interface SimResult {
  packet: HfRxPacketRecord;
}

function extractErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const colonIdx = raw.indexOf("{");
  if (colonIdx !== -1) {
    try {
      const parsed = JSON.parse(raw.slice(colonIdx)) as { detail?: unknown; error?: unknown };
      if (typeof parsed.detail === "string" && parsed.detail.trim()) return parsed.detail.trim();
      if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
    } catch {
      // fall back to raw message
    }
  }
  return raw;
}

function formatUtcAge(iso: string | null | undefined, nowMs: number): string {
  if (!iso) return "unknown UTC";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "unknown UTC";
  const sec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  if (hr < 48) return `${hr}h ${remMin}m ago`;
  const days = Math.floor(hr / 24);
  return `${days}d ago`;
}

export function OfflineFieldModal({
  dashboard,
  activeLocation,
  onExitHfRx,
  onClose,
}: OfflineFieldModalProps) {
  const [readiness, setReadiness] = useState<OfflineReadiness | null>(
    dashboard?.offline_readiness ?? null
  );
  const [readinessLoading, setReadinessLoading] = useState(true);
  const [readinessErr, setReadinessErr] = useState<string | null>(null);

  const scanVersion = useRef(0);
  const [staging, setStaging] = useState<"full" | ForecastModel | null>(null);
  const [retryStatus, setRetryStatus] = useState<{ tone: "ok" | "warn" | "err"; message: string } | null>(null);
  const [prestageStatus, setPrestageStatus] = useState<PrestageStatus | null>(null);

  const { store, packets, open } = useInbox();
  const dialog = useRef<HTMLDialogElement>(null);
  const cacheSection = useRef<HTMLElement>(null);
  const [simBusyPreset, setSimBusyPreset] = useState<string | null>(null);
  const [simErr, setSimErr] = useState<string | null>(null);
  const [simResult, setSimResult] = useState<SimResult | null>(null);

  const [nowMs, setNowMs] = useState(() => Date.now());
  React.useLayoutEffect(() => {
    const el = dialog.current;
    const opener = document.activeElement;
    el?.showModal();
    return () => {
      el?.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 15000);
    return () => window.clearInterval(id);
  }, []);

  const refreshReadiness = async () => {
    const version = ++scanVersion.current;
    setReadinessLoading(true);
    setReadinessErr(null);
    try {
      const next = await api.offlineReadiness();
      if (version === scanVersion.current) setReadiness(next);
    } catch (e) {
      if (version === scanVersion.current) setReadinessErr(extractErrorMessage(e));
    } finally {
      if (version === scanVersion.current) setReadinessLoading(false);
    }
  };

  useEffect(() => {
    void refreshReadiness();
    void store.refresh();
    return () => { ++scanVersion.current; };
  }, []);

  const applyInventory = (next: OfflineReadiness) => {
    ++scanVersion.current;
    setReadinessLoading(false);
    setReadinessErr(null);
    setReadiness(next);
  };

  const handleRetry = async (model: ForecastModel, cycle: string | null, fhrs: number[]) => {
    const label = model.toUpperCase();
    const hours = (values: number[]) => values.map(h => `+${h}h`).join(", ");
    setStaging(model);
    setPrestageStatus(null);
    setRetryStatus(null);
    try {
      const res = await api.retryForecastHours({ model, cycle_utc: cycle, fhrs });
      applyInventory(res.readiness);
      const run = res.cycle_utc ? formatUtc(Date.parse(res.cycle_utc)) : "";
      const detail = [
        res.ok?.length && `Cached ${hours(res.ok)}.`,
        res.failed?.length && `Still missing ${hours(res.failed)}. Try again when the run is available or pre-stage a newer run.`,
      ].filter(Boolean).join(" ");
      const message = res.status === "changed" ? "Run changed. Review the updated hours before downloading."
        : res.status === "noop" ? "The selected hours are already cached."
        : res.status === "unavailable" ? "Could not find an available run. Check your connection and try again."
        : `${run} · ${detail}`;
      const tone = res.status === "ok" || res.status === "noop" ? "ok"
        : res.status === "changed" || res.status === "partial" ? "warn" : "err";
      setRetryStatus({ tone, message: `${label} · ${message}` });
    } catch (e) {
      setRetryStatus({ tone: "err", message: `${label} · Download interrupted. ${extractErrorMessage(e)}` });
      await refreshReadiness();
    } finally {
      setStaging(null);
    }
  };

  const handlePrestage = async () => {
    setStaging("full");
    setPrestageStatus(null);
    setRetryStatus(null);
    try {
      const res = await api.prestageOffgrid({
        lat: activeLocation.lat,
        lon: activeLocation.lon,
      });
      applyInventory(res.readiness);
      const tone: "ok" | "warn" | "err" =
        res.status === "ok"
          ? "ok"
          : res.status === "partial" || res.status === "noop"
          ? "warn"
          : "err";
      setPrestageStatus({
        tone,
        status: res.status.toUpperCase(),
        gfsOk: res.gfs_ok || [],
        gfsFailed: res.gfs_failed || [],
        hrrrOk: res.hrrr_ok || [],
        hrrrFailed: res.hrrr_failed,
        summary: res.readiness.summary,
        elapsedS: res.elapsed_s,
      });
    } catch (e) {
      setRetryStatus({ tone: "err", message: `Pre-stage interrupted. ${extractErrorMessage(e)}` });
      await refreshReadiness();
    } finally {
      setStaging(null);
    }
  };

  const handleSimulatePeer = async (preset: string) => {
    setSimBusyPreset(preset);
    setSimErr(null);
    setSimResult(null);
    try {
      const res = await store.save(api.simulateHfPeer({ preset }));
      setSimResult({ packet: res.packet });
      void refreshReadiness();
    } catch (err) {
      setSimErr(extractErrorMessage(err));
    } finally {
      setSimBusyPreset(null);
    }
  };

  const hfRxMeta = dashboard?.hf_rx_meta?.active ? dashboard.hf_rx_meta : null;
  const readyPct = Math.max(0, Math.min(100, readiness?.ready_score_pct ?? 0));
  const readyTone = readyPct >= 60 ? "ok" : readyPct >= 30 ? "warn" : "err";
  const cacheBusy = readinessLoading || staging !== null;

  return (
    <dialog ref={dialog} className="modal-backdrop field-dialog" onClick={onClose} onCancel={onClose}
      aria-label="Off-Grid Field Toolkit and WX2 inbox">
      <div
        className="modal-card wide"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="panel-head">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <HardDrive size={13} color="var(--accent)" />
            <span>OFF-GRID FIELD TOOLKIT &amp; WX2 INBOX</span>
            {hfRxMeta && (
              <span className="pill hfrx-pill-tag">{packetLabel(hfRxMeta)} · {hfRxMeta.from_callsign}</span>
            )}
          </span>
          <button className="bracket-btn" onClick={onClose} title="Close (Esc)" aria-label="Close">
            <X size={12} />
          </button>
        </div>

        <div className="panel-body offline-modal-body">
          {/* Active Off-Grid HF-RX Banner */}
          {hfRxMeta && (
            <div className="hfrx-banner in-modal">
              <div className="hfrx-banner-meta">
                <span className="pill hfrx-pill-tag">
                  <WifiOff size={11} />
                  <span>HF-RX ACTIVE</span>
                </span>
                <strong style={{ color: "var(--text-value)" }}>
                  {hfRxMeta.from_callsign}
                </strong>
                <span className="pill">{hfRxMeta.mode}</span>
                {hfRxMeta.freq_hz != null && <span className="pill">{fmtFreqMHz(hfRxMeta.freq_hz)} MHz</span>}
                <span className="pill">{hfRxMeta.wire_bytes} B</span>
                <span className="pill">CRC {hfRxMeta.crc32_hex}</span>
                <span className="hfrx-banner-age" title={hfRxMeta.received_at}>
                  Saved {formatUtcAge(hfRxMeta.received_at, nowMs)}
                </span>
              </div>
              <div className="hfrx-banner-actions">
                <button
                  type="button"
                  className="hfrx-banner-btn primary"
                  onClick={() => {
                    onExitHfRx();
                    onClose();
                  }}
                >
                  <RotateCcw size={11} />
                  <span>Return to live · {activeLocation.grid}</span>
                </button>
              </div>
            </div>
          )}

          <MissionChecklist key={homeKey(activeLocation)}
            home={activeLocation} dashboard={dashboard} inventory={readiness} now={nowMs}
            busy={cacheBusy} error={!!readinessErr}
            jump={() => {
              cacheSection.current?.focus({ preventScroll: true });
              cacheSection.current?.scrollIntoView({ block: "start" });
            }} />

          {/* Section 1: Off-Grid Readiness & 1-Click Pre-Stage */}
          <section className="offline-section" ref={cacheSection} tabIndex={-1} aria-label="Cache inventory and offline staging">
            <div className="offline-section-head">
              <div className="offline-section-title">
                <ShieldCheck size={12} color={readyPct >= 60 ? "var(--ok)" : "var(--accent)"} />
                <span>1 · Cache inventory &amp; offline staging</span>
              </div>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <span className={`pill ${readyTone}`}>{readyPct}% cached</span>
                <button
                  type="button"
                  className="bracket-btn"
                  onClick={refreshReadiness}
                  disabled={cacheBusy}
                  aria-label="Re-scan local caches"
                  title="Re-scan local cache directories"
                >
                  <RefreshCw size={10} className={readinessLoading ? "spin" : ""} />
                </button>
              </div>
            </div>

            <div className="readiness-bar-track" role="meter" aria-label="Cache inventory"
              aria-valuemin={0} aria-valuemax={100} aria-valuenow={readyPct}>
              <div
                className={`readiness-bar-fill ${readyTone}`}
                style={{ width: `${readyPct}%` }}
              />
            </div>

            <div className="offline-hint">
              Check each run time before using cached forecasts.{" "}
              {readiness?.gfs_runs && readiness?.hrrr_runs
                ? "● Cached · ✓ Selected for download. Toggle missing hours, then download one model."
                : readiness && !readinessLoading && "Restart the backend to enable per-run downloads."}
            </div>
            <div className="readiness-meta-row">
              <span className="readiness-summary-text">
                {readiness?.summary?.replace("% ready", "% coverage") ||
                  (readinessLoading
                    ? "Scanning local disk caches..."
                    : "No cache metrics loaded yet")}
              </span>
              <span className="pill info">
                TOTAL {(readiness?.total_cache_mb ?? 0).toFixed(2)} MB
              </span>
            </div>

            <div className="readiness-grid">
              {(["gfs", "hrrr"] as const).map(model => (
                <ForecastCacheCard
                  key={model + (readiness?.[`${model}_cycle_utc`] ?? "")}
                  model={model}
                  inventory={readiness}
                  disabled={cacheBusy || !!readinessErr}
                  busy={staging === model}
                  onRetry={handleRetry}
                />
              ))}
              <div className="readiness-card compact">
                <div className="readiness-stat-pair">
                  <span className="readiness-stat-lbl">WINLINK BULLETINS</span>
                  <strong className="readiness-stat-num">
                    {readiness?.winlink_cached_products ?? 0}
                  </strong>
                </div>
                <div className="readiness-stat-pair">
                  <span className="readiness-stat-lbl">HF-RX PACKETS</span>
                  <strong className="readiness-stat-num">
                    {packets.length}
                  </strong>
                </div>
              </div>
            </div>

            {readinessErr && (
              <div className="crc-error-box">
                <AlertTriangle size={12} />
                <span>{readinessErr}</span>
              </div>
            )}

            <div role="status">
              {staging && staging !== "full" && <div className="offline-hint">Downloading selected {staging.toUpperCase()} hours…</div>}
              {retryStatus && <div className={`prestage-status ${retryStatus.tone}`}>{retryStatus.message}</div>}
            </div>

            <div className="prestage-row">
              <button
                type="button"
                className="btn-primary prestage-btn"
                onClick={handlePrestage}
                disabled={cacheBusy}
              >
                <RefreshCw size={12} className={staging === "full" ? "spin" : ""} />
                <span>
                  {staging === "full"
                    ? "PRE-STAGING GFS + HRRR..."
                    : "[PRE-STAGE ALL]"}
                </span>
              </button>
              <span className="offline-hint">
                Use the latest available GFS and, within CONUS, HRRR for{" "}
                <strong>{activeLocation.name}</strong> ({activeLocation.lat.toFixed(2)}°,{" "}
                {activeLocation.lon.toFixed(2)}°).
              </span>
            </div>

            {prestageStatus && (
              <div className={`prestage-status ${prestageStatus.tone}`}>
                <div className="prestage-status-head">
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                    {prestageStatus.tone === "ok" ? (
                      <CheckCircle2 size={12} />
                    ) : (
                      <AlertTriangle size={12} />
                    )}
                    <strong>PRE-STAGE: {prestageStatus.status}</strong>
                  </span>
                  {prestageStatus.elapsedS != null && (
                    <span>{prestageStatus.elapsedS.toFixed(1)}s</span>
                  )}
                </div>
                <div className="prestage-status-detail">
                  GFS cached:{" "}
                  <strong>
                    {prestageStatus.gfsOk.length
                      ? prestageStatus.gfsOk.map((h) => `${h}h`).join(", ")
                      : "none"}
                  </strong>
                  {prestageStatus.gfsFailed.length > 0 && (
                    <>
                      {" "}
                      · Failed:{" "}
                      <strong>
                        {prestageStatus.gfsFailed.map((h) => `${h}h`).join(", ")}
                      </strong>
                    </>
                  )}
                  {!!prestageStatus.hrrrFailed?.length && (
                    <strong> · HRRR not staged {prestageStatus.hrrrFailed.map(h => "+" + h + "h").join(", ")}</strong>
                  )}
                  {prestageStatus.hrrrOk.length > 0 && (
                    <>
                      {" "}
                      · HRRR:{" "}
                      <strong>
                        {prestageStatus.hrrrOk.map((h) => `${h}h`).join(", ")}
                      </strong>
                    </>
                  )}
                </div>
                <div className="prestage-status-detail">{prestageStatus.summary}</div>
              </div>
            )}
          </section>

          {/* Section 2: Stored HF-RX Received Weather Packets Inbox */}
          <section className="offline-section">
            <div className="offline-section-head">
              <div className="offline-section-title">
                <Radio size={12} color="var(--accent)" />
                <span>2 · WX2 inbox</span>
              </div>
              <span className="pill">
                {packets.length} {packets.length === 1 ? "PACKET" : "PACKETS"}
              </span>
            </div>

            <PacketInbox />
          </section>

          {/* Section 3: Import / Paste External wx_grid_v2 + Simulate Remote Peer RX */}
          <section className="offline-section">
            <div className="offline-section-head">
              <div className="offline-section-title">
                <Upload size={12} color="var(--accent)" />
                <span>3 · Import WX2 or simulate reception</span>
              </div>
            </div>
            <WxImport open={open} saved={() => void refreshReadiness()} />

            <div className="peer-sim-block">
              <div className="peer-sim-label">SIMULATE REMOTE PEER RX (REAL LOCAL-GFS WX_GRID_V2)</div>
              <div className="peer-chip-row">
                {REMOTE_PEER_PRESETS.map((p) => {
                  const busy = simBusyPreset === p.preset;
                  return (
                    <button
                      key={p.preset}
                      type="button"
                      className="bracket-btn peer-chip-btn"
                      onClick={() => handleSimulatePeer(p.preset)}
                      disabled={simBusyPreset !== null}
                    >
                      {busy ? (
                        <RefreshCw size={10} className="spin" />
                      ) : (
                        <Radio size={10} />
                      )}
                      <span>{p.label}</span>
                    </button>
                  );
                })}
              </div>

              {simErr && (
                <div className="crc-error-box" role="alert">
                  <AlertTriangle size={12} />
                  <span>{simErr}</span>
                </div>
              )}

              {simResult && packets.some(p => p.id === simResult.packet.id) && (
                <div className="prestage-status ok peer-sim-ok">
                  <div className="prestage-status-head">
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                      <CheckCircle2 size={12} />
                      <span>
                        Received <strong>{simResult.packet.from_callsign}</strong> (
                        {simResult.packet.station_name} · {simResult.packet.wire_bytes} B · CRC{" "}
                        {simResult.packet.crc32_hex})
                      </span>
                    </span>
                    <button
                      type="button"
                      className="btn-primary hfrx-act-btn"
                      onClick={() => open(simResult.packet.id)}
                    >
                      <Radio size={11} />
                      <span>[LOAD {simResult.packet.from_callsign}]</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </dialog>
  );
}
