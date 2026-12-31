import { packetLabel } from "../feeds";
import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  HardDrive,
  Radio,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
  Waves,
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
  onLoadHfRxDashboard: (dash: DashboardPayload) => void;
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
  summary: string;
  elapsedS?: number;
}

interface SimResult {
  packet: HfRxPacketRecord;
  dashboard: DashboardPayload;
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
  const filename = `${call}_${grid}.wx2`;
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

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

async function readWx2FileToBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let printableAscii = true;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    if (b === 9 || b === 10 || b === 13 || (b >= 32 && b <= 126)) continue;
    printableAscii = false;
    break;
  }
  if (printableAscii) {
    const text = new TextDecoder("ascii").decode(bytes).replace(/\s+/g, "");
    if (text.length >= 16 && /^[A-Za-z0-9+/=_-]+$/.test(text)) {
      return text;
    }
  }
  return bytesToBase64(bytes);
}

function formatPacketSummary(pkt: HfRxPacketRecord): string {
  const s = pkt.summary;
  if (!s) return "No obs summary decoded";
  const parts: string[] = [];
  if (s.temp_f != null || s.temp_c != null) {
    const tF = s.temp_f != null ? `${Math.round(s.temp_f)}°F` : null;
    const tC = s.temp_c != null ? `${s.temp_c.toFixed(1)}°C` : null;
    parts.push(tF && tC ? `${tF} (${tC})` : tF || tC || "");
  }
  if (s.wind_kt != null) {
    const dir = s.wind_dir_card ? `${s.wind_dir_card} ` : "";
    parts.push(`${dir}${Math.round(s.wind_kt)} kt`);
  }
  if (s.baro_hpa != null) {
    parts.push(`${s.baro_hpa.toFixed(1)} hPa`);
  }
  if (s.condition) {
    parts.push(s.condition);
  }
  return parts.filter(Boolean).join(" · ") || "Telemetry frame ready";
}

export function OfflineFieldModal({
  dashboard,
  activeLocation,
  onLoadHfRxDashboard,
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

  const [packets, setPackets] = useState<HfRxPacketRecord[]>(
    dashboard?.hf_rx_packets ?? []
  );
  const [packetsLoading, setPacketsLoading] = useState(false);
  const [packetsErr, setPacketsErr] = useState<string | null>(null);
  const [busyPacketId, setBusyPacketId] = useState<string | null>(null);

  const [fromCallsign, setFromCallsign] = useState("");
  const [wireB64, setWireB64] = useState("");
  const [uploadedName, setUploadedName] = useState<string | null>(null);
  const [ingesting, setIngesting] = useState(false);
  const [ingestErr, setIngestErr] = useState<string | null>(null);

  const [simBusyPreset, setSimBusyPreset] = useState<string | null>(null);
  const [simErr, setSimErr] = useState<string | null>(null);
  const [simResult, setSimResult] = useState<SimResult | null>(null);

  const [nowMs, setNowMs] = useState(() => Date.now());
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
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

    setPacketsLoading(true);
    setPacketsErr(null);
    api
      .listHfRxPackets()
      .then((res) => {
        if (!cancelled) setPackets(res.packets || []);
      })
      .catch((e) => {
        if (!cancelled) setPacketsErr(extractErrorMessage(e));
      })
      .finally(() => {
        if (!cancelled) setPacketsLoading(false);
      });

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

  const handleLoadPacket = async (pktId: string) => {
    setBusyPacketId(pktId);
    setPacketsErr(null);
    try {
      const dash = await api.hfRxDashboard(pktId);
      onLoadHfRxDashboard(dash);
      onClose();
    } catch (e) {
      setPacketsErr(extractErrorMessage(e));
    } finally {
      setBusyPacketId(null);
    }
  };

  const handleDeletePacket = async (pktId: string) => {
    setBusyPacketId(pktId);
    setPacketsErr(null);
    try {
      const res = await api.deleteHfRxPacket(pktId);
      setPackets(res.packets || []);
      if (simResult?.packet.id === pktId) setSimResult(null);
      api
        .offlineReadiness()
        .then((next) => setReadiness(next))
        .catch(() => {
          // keep prior readiness if refresh fails
        });
    } catch (e) {
      setPacketsErr(extractErrorMessage(e));
    } finally {
      setBusyPacketId(null);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setIngestErr(null);
    try {
      const b64 = await readWx2FileToBase64(file);
      setWireB64(b64);
      setUploadedName(file.name);
      if (!fromCallsign.trim()) {
        const stem = file.name.replace(/\.[^.]+$/, "");
        const guess = stem.split("_")[0]?.toUpperCase().replace(/[^A-Z0-9/-]/g, "");
        if (guess && guess.length >= 3 && guess.length <= 16) {
          setFromCallsign(guess);
        }
      }
    } catch (err) {
      setIngestErr(`Failed to read .wx2 file: ${extractErrorMessage(err)}`);
    } finally {
      e.target.value = "";
    }
  };

  const handleIngest = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = wireB64.replace(/\s+/g, "");
    if (!cleaned) {
      setIngestErr("Paste a wx_grid_v2 Base64 frame or upload a .wx2 file first.");
      return;
    }
    setIngesting(true);
    setIngestErr(null);
    try {
      const res = await api.ingestWxPacket({
        wire_b64: cleaned,
        from_callsign: fromCallsign.trim().toUpperCase() || undefined,
      });
      if (res.dashboard.hf_rx_packets) {
        setPackets(res.dashboard.hf_rx_packets);
      }
      if (res.dashboard.offline_readiness) {
        setReadiness(res.dashboard.offline_readiness);
      }
      onLoadHfRxDashboard(res.dashboard);
      onClose();
    } catch (err) {
      setIngestErr(extractErrorMessage(err));
    } finally {
      setIngesting(false);
    }
  };

  const handleSimulatePeer = async (preset: string) => {
    setSimBusyPreset(preset);
    setSimErr(null);
    setSimResult(null);
    try {
      const res = await api.simulateHfPeer({ preset });
      setSimResult({ packet: res.packet, dashboard: res.dashboard });
      if (res.dashboard.hf_rx_packets) {
        setPackets(res.dashboard.hf_rx_packets);
      } else {
        setPackets((prev) => [res.packet, ...prev.filter((p) => p.id !== res.packet.id)]);
      }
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
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card wide"
        role="dialog"
        aria-modal="true"
        aria-label="Off-Grid Field Toolkit and HF-RX Manager"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="panel-head">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <HardDrive size={13} color="var(--accent)" />
            <span>OFF-GRID FIELD TOOLKIT &amp; HF-RX PACKET MANAGER</span>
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
                  RX {formatUtcAge(hfRxMeta.received_at, nowMs)}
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
                  <span>[RETURN TO LIVE INTERNET]</span>
                </button>
              </div>
            </div>
          )}

          {/* Section 1: Off-Grid Readiness & 1-Click Pre-Stage */}
          <section className="offline-section">
            <div className="offline-section-head">
              <div className="offline-section-title">
                <ShieldCheck size={12} color={readyPct >= 60 ? "var(--ok)" : "var(--accent)"} />
                <span>1 · OFF-GRID READINESS &amp; 1-CLICK PRE-STAGE</span>
              </div>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <span className={`pill ${readyTone}`}>{readyPct}% READY</span>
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

            <div className="readiness-bar-track" aria-label={`Off-grid readiness ${readyPct}%`}>
              <div
                className={`readiness-bar-fill ${readyTone}`}
                style={{ width: `${readyPct}%` }}
              />
            </div>

            <div className="readiness-meta-row">
              <span className="readiness-summary-text">
                {readiness?.summary ||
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
                    {readiness?.hf_rx_packets ?? packets.length}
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
                <span>2 · STORED HF-RX RECEIVED WEATHER PACKETS INBOX</span>
              </div>
              <span className="pill">
                {packets.length} {packets.length === 1 ? "PACKET" : "PACKETS"}
              </span>
            </div>

            {packetsErr && (
              <div className="crc-error-box">
                <ShieldAlert size={12} />
                <span>{packetsErr}</span>
              </div>
            )}

            {packetsLoading && packets.length === 0 ? (
              <div className="offline-empty">Loading stored HF-RX packets...</div>
            ) : packets.length === 0 ? (
              <div className="offline-empty">
                No HF-RX packets stored yet. Import a <code>.wx2</code> frame or trigger a
                simulated remote peer broadcast below.
              </div>
            ) : (
              <div className="hfrx-inbox-list">
                {packets.map((pkt) => {
                  const isActive =
                    Boolean(hfRxMeta) && hfRxMeta?.packet_id === pkt.id;
                  const isBusy = busyPacketId === pkt.id;
                  return (
                    <div
                      key={pkt.id}
                      className={`hfrx-pkt-card ${isActive ? "active" : ""}`}
                    >
                      <div className="hfrx-pkt-top">
                        <div className="hfrx-pkt-id-group">
                          <strong className="hfrx-pkt-call">{packetLabel(pkt)} · {pkt.from_callsign}</strong>
                          <span className="hfrx-pkt-station">{pkt.station_name}</span>
                          <span className="pill info">{pkt.qth?.grid || "—"}</span>
                          {pkt.summary?.has_marine && (
                            <span className="pill marine-pill-chip">
                              <Waves size={10} />
                              <span>MARINE</span>
                            </span>
                          )}
                          {isActive && (
                            <span className="pill hfrx-pill-tag">LOADED</span>
                          )}
                        </div>
                        <span
                          className="hfrx-pkt-age"
                          title={`Received UTC: ${pkt.received_at}`}
                        >
                          {formatUtcAge(pkt.received_at, nowMs)}
                        </span>
                      </div>

                      <div className="hfrx-pkt-summary">
                        <span>{formatPacketSummary(pkt)}</span>
                        <span className="hfrx-pkt-wire">
                          <span>{pkt.wire_bytes} B</span>
                          <span className="tele-meta-sep">·</span>
                          <span>CRC {pkt.crc32_hex}</span>
                        </span>
                      </div>

                      <div className="hfrx-pkt-actions">
                        <button
                          type="button"
                          className="btn-primary hfrx-act-btn"
                          onClick={() => handleLoadPacket(pkt.id)}
                          disabled={isBusy}
                        >
                          {isBusy ? (
                            <RefreshCw size={11} className="spin" />
                          ) : (
                            <Radio size={11} />
                          )}
                          <span>[LOAD INTO WEATHER STATION]</span>
                        </button>
                        <button
                          type="button"
                          className="btn-ghost hfrx-act-btn"
                          onClick={() => exportWx2File(pkt)}
                          disabled={isBusy}
                          title={`Export ${pkt.from_callsign}_${pkt.qth?.grid || "GRID"}.wx2`}
                        >
                          <Download size={11} />
                          <span>[EXPORT .WX2]</span>
                        </button>
                        <button
                          type="button"
                          className="btn-ghost hfrx-act-btn danger"
                          onClick={() => handleDeletePacket(pkt.id)}
                          disabled={isBusy}
                          title="Delete stored packet"
                        >
                          <Trash2 size={11} />
                          <span>[DEL]</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Section 3: Import / Paste External wx_grid_v2 + Simulate Remote Peer RX */}
          <section className="offline-section">
            <div className="offline-section-head">
              <div className="offline-section-title">
                <Upload size={12} color="var(--accent)" />
                <span>3 · IMPORT EXTERNAL WX_GRID_V2 PACKET &amp; REMOTE PEER RX</span>
              </div>
              {uploadedName && <span className="pill ok">FILE: {uploadedName}</span>}
            </div>

            <form className="wx2-import-form" onSubmit={handleIngest}>
              <div className="wx2-import-row">
                <label className="wx2-field">
                  <span className="wx2-field-label">SENDER CALLSIGN</span>
                  <input
                    type="text"
                    className="input-field"
                    placeholder="e.g. W1AW-10"
                    value={fromCallsign}
                    onChange={(e) => setFromCallsign(e.target.value)}
                    maxLength={24}
                  />
                </label>

                <div className="wx2-field upload-col">
                  <span className="wx2-field-label">LOAD .WX2 FILE</span>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".wx2,.txt,.bin"
                    onChange={handleFileChange}
                    style={{ display: "none" }}
                  />
                  <button
                    type="button"
                    className="btn-ghost wx2-upload-btn"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload size={12} />
                    <span>Choose .wx2</span>
                  </button>
                </div>
              </div>

              <label className="wx2-field">
                <span className="wx2-field-label">
                  WX_GRID_V2 BASE64 FRAME (TEXT OR UPLOADED BINARY)
                </span>
                <textarea
                  className="input-field wx2-b64-area"
                  placeholder="Paste Base64 wx_grid_v2 wire frame here..."
                  value={wireB64}
                  onChange={(e) => {
                    setWireB64(e.target.value);
                    if (ingestErr) setIngestErr(null);
                  }}
                  rows={3}
                  spellCheck={false}
                />
              </label>

              {ingestErr && (
                <div className="crc-error-box" role="alert">
                  <ShieldAlert size={13} />
                  <span>{ingestErr}</span>
                </div>
              )}

              <div className="wx2-submit-row">
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={ingesting}
                  style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
                >
                  {ingesting ? (
                    <RefreshCw size={12} className="spin" />
                  ) : (
                    <ShieldCheck size={12} />
                  )}
                  <span>{ingesting ? "VERIFYING CRC..." : "[VERIFY CRC & LOAD]"}</span>
                </button>
                {wireB64 && (
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => {
                      setWireB64("");
                      setUploadedName(null);
                      setIngestErr(null);
                    }}
                  >
                    Clear
                  </button>
                )}
              </div>
            </form>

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

              {simResult && (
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
                      onClick={() => {
                        onLoadHfRxDashboard(simResult.dashboard);
                        onClose();
                      }}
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
    </div>
  );
}
