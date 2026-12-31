import { useInbox } from "../inboxContext";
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

const GFS_TARGET_FHRS = [0, 6, 12, 18, 24, 36, 48, 72] as const;
const HRRR_TARGET_FHRS = [0, 6] as const;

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
  const [readinessLoading, setReadinessLoading] = useState(false);
  const [readinessErr, setReadinessErr] = useState<string | null>(null);

  const [prestaging, setPrestaging] = useState(false);
  const [prestageStatus, setPrestageStatus] = useState<PrestageStatus | null>(null);

  const { store, packets, open } = useInbox();
  const dialog = useRef<HTMLDialogElement>(null);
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

  useEffect(() => {
    let cancelled = false;
    setReadinessLoading(true);
    setReadinessErr(null);
    api
      .offlineReadiness()
      .then((res) => {
        if (!cancelled) setReadiness(res);
      })
      .catch((e) => {
        if (!cancelled) setReadinessErr(extractErrorMessage(e));
      })
      .finally(() => {
        if (!cancelled) setReadinessLoading(false);
      });

    void store.refresh();
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshReadiness = async () => {
    setReadinessLoading(true);
    setReadinessErr(null);
    try {
      const next = await api.offlineReadiness();
      setReadiness(next);
    } catch (e) {
      setReadinessErr(extractErrorMessage(e));
    } finally {
      setReadinessLoading(false);
    }
  };

  const handlePrestage = async () => {
    setPrestaging(true);
    setPrestageStatus(null);
    try {
      const res = (await api.prestageOffgrid({
        lat: activeLocation.lat,
        lon: activeLocation.lon,
      })) as {
        status: string;
        gfs_ok: number[];
        gfs_failed: number[];
        hrrr_ok: number[];
        hrrr_failed?: number[];
        readiness: OfflineReadiness;
        elapsed_s?: number;
      };
      setReadiness(res.readiness);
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
      setPrestageStatus({
        tone: "err",
        status: "FAILED",
        gfsOk: [],
        gfsFailed: [...GFS_TARGET_FHRS],
        hrrrOk: [],
        summary: extractErrorMessage(e),
      });
    } finally {
      setPrestaging(false);
    }
  };

  const handleSimulatePeer = async (preset: string) => {
    setSimBusyPreset(preset);
    setSimErr(null);
    setSimResult(null);
    try {
      const res = await store.save(api.simulateHfPeer({ preset }));
      setSimResult({ packet: res.packet });
      if (res.dashboard.offline_readiness) {
        setReadiness(res.dashboard.offline_readiness);
      } else {
        api
          .offlineReadiness()
          .then((next) => setReadiness(next))
          .catch(() => {
            // ignore secondary error
          });
      }
    } catch (err) {
      setSimErr(extractErrorMessage(err));
    } finally {
      setSimBusyPreset(null);
    }
  };

  const hfRxMeta = dashboard?.hf_rx_meta?.active ? dashboard.hf_rx_meta : null;
  const readyPct = Math.max(0, Math.min(100, readiness?.ready_score_pct ?? 0));
  const readyTone = readyPct >= 60 ? "ok" : readyPct >= 30 ? "warn" : "err";
  const gfsCachedSet = new Set(readiness?.gfs_cached_fhrs ?? []);
  const hrrrCachedSet = new Set(readiness?.hrrr_cached_fhrs ?? []);
  const hrrrDisplayHours = Array.from(
    new Set<number>([...HRRR_TARGET_FHRS, ...(readiness?.hrrr_cached_fhrs ?? [])])
  ).sort((a, b) => a - b);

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

          {/* Section 1: Off-Grid Readiness & 1-Click Pre-Stage */}
          <section className="offline-section">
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
                  disabled={readinessLoading}
                  title="Re-scan local cache directories"
                >
                  <RefreshCw size={10} className={readinessLoading ? "spin" : ""} />
                </button>
              </div>
            </div>

            <div className="readiness-bar-track" aria-label={`Cache inventory ${readyPct}%`}>
              <div
                className={`readiness-bar-fill ${readyTone}`}
                style={{ width: `${readyPct}%` }}
              />
            </div>

            <div className="offline-hint">
              On disk · Check run times before relying on cached weather.
              {readiness?.gfs_cycle_utc && <> GFS {formatUtc(Date.parse(readiness.gfs_cycle_utc))}</>}
              {readiness?.hrrr_cycle_utc && <> · HRRR {formatUtc(Date.parse(readiness.hrrr_cycle_utc))}</>}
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
              <div className="readiness-card">
                <div className="readiness-card-head">
                  <span>GFS 0.25° GLOBAL HOURS</span>
                  <span className="readiness-card-val">
                    {(readiness?.gfs_cache_mb ?? 0).toFixed(2)} MB
                  </span>
                </div>
                <div className="fhr-chip-row">
                  {GFS_TARGET_FHRS.map((h) => {
                    const cached = gfsCachedSet.has(h);
                    return (
                      <span
                        key={h}
                        className={`fhr-chip ${cached ? "cached" : "missing"}`}
                        title={cached ? `GFS f${String(h).padStart(2, "0")} cached locally` : `GFS f${String(h).padStart(2, "0")} not yet cached`}
                      >
                        {cached ? "● " : ""}
                        {h}h
                      </span>
                    );
                  })}
                </div>
              </div>

              <div className="readiness-card">
                <div className="readiness-card-head">
                  <span>HRRR 3KM CONUS HOURS</span>
                  <span className="readiness-card-val">
                    {(readiness?.hrrr_cache_mb ?? 0).toFixed(2)} MB
                  </span>
                </div>
                <div className="fhr-chip-row">
                  {hrrrDisplayHours.map((h) => {
                    const cached = hrrrCachedSet.has(h);
                    return (
                      <span
                        key={h}
                        className={`fhr-chip ${cached ? "cached" : "missing"}`}
                      >
                        {cached ? "● " : ""}
                        {h}h
                      </span>
                    );
                  })}
                </div>
              </div>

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

            <div className="prestage-row">
              <button
                type="button"
                className="btn-primary prestage-btn"
                onClick={handlePrestage}
                disabled={prestaging}
              >
                <RefreshCw size={12} className={prestaging ? "spin" : ""} />
                <span>
                  {prestaging
                    ? "PRE-STAGING GFS + HRRR..."
                    : "[PRE-STAGE FOR OFF-GRID]"}
                </span>
              </button>
              <span className="offline-hint">
                Caches GFS 0–72h global grids + local HRRR 3km (when inside CONUS) for{" "}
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
