import React, { useEffect, useMemo, useRef, useState } from "react";
import { Mail, Send, Terminal } from "lucide-react";
import { fmtBaro, fmtTemp, fmtWind } from "../api";
import type {
  AppConfig,
  BulletinItem,
  CommsContact,
  DashboardPayload,
  SavedLocation,
} from "../types";

interface Props {
  config: AppConfig;
  location: SavedLocation;
  contacts: CommsContact[];
  dashboard: DashboardPayload | null;
  onInspectPayload: (title: string, content: string) => void;
}

interface StreamMsg {
  id: string;
  ts: string;
  dir: "TX" | "RX" | "SYS";
  from: string;
  text: string;
  meta: string;
}

interface ArqFrame {
  seq: number;
  ts: string;
  dir: "TX" | "RX" | "SYS";
  peer: string;
  label: string;
  mcs: string;
  rawBytes: number;
  l4Bytes: number;
  ratio: number;
  rv: "RV0" | "RV1" | "RV2";
  crc32: string;
  snrDb: number;
  ok: boolean;
  payload: string;
}

interface TxBurstState {
  startedAt: number;
  durationMs: number;
  rv: "RV0" | "RV1";
  label: string;
  targetEvm: number;
}

// Precompute IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c >>> 0;
  }
  return t;
})();

const TEXT_ENCODER = new TextEncoder();

function crc32Hex(input: string): string {
  const bytes = TEXT_ENCODER.encode(input);
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

function formatHexDump(text: string, maxBytes = 256): string {
  if (!text) return "";
  const bytes = TEXT_ENCODER.encode(text).slice(0, maxBytes);
  const lines: string[] = [];
  for (let off = 0; off < bytes.length; off += 16) {
    const chunk = bytes.slice(off, off + 16);
    const hexPart = Array.from(chunk)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join(" ")
      .padEnd(16 * 3 - 1, " ");
    const asciiPart = Array.from(chunk)
      .map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : "."))
      .join("");
    lines.push(`${off.toString(16).padStart(4, "0")}: ${hexPart}  |${asciiPart}|`);
  }
  return lines.join("\n");
}

export const CommsView: React.FC<Props> = ({
  config,
  location,
  contacts,
  dashboard,
  onInspectPayload,
}) => {
  const [streamTab, setStreamTab] = useState<"session" | "packets" | "hex">("session");
  const [activePeer, setActivePeer] = useState(contacts[0]?.callsign || "W1AW-10");
  const [draft, setDraft] = useState("");
  const [txCount, setTxCount] = useState(14);
  const [messages, setMessages] = useState<StreamMsg[]>([]);
  const [frames, setFrames] = useState<ArqFrame[]>([]);
  const [evmReadout, setEvmReadout] = useState(4.2);
  const [phaseErr, setPhaseErr] = useState(1.2);
  const [txBurstActive, setTxBurstActive] = useState(false);
  const [txBurstProgress, setTxBurstProgress] = useState(0);
  const [txBurstRv, setTxBurstRv] = useState<"RV0" | "RV1">("RV0");
  const [txBurstLabel, setTxBurstLabel] = useState("");

  const constRef = useRef<HTMLCanvasElement | null>(null);
  const seqRef = useRef(0);
  const msgIdRef = useRef(0);
  const burstRef = useRef<TxBurstState | null>(null);
  const txTimeoutsRef = useRef<number[]>([]);
  const unmountedRef = useRef(false);
  const seededRef = useRef(false);
  const lastLocIdRef = useRef<string | null>(null);

  const bulletins: BulletinItem[] = dashboard?.bulletins ?? [];
  const bundle = dashboard?.wx_bundle;

  const clearTxTimeouts = () => {
    for (const id of txTimeoutsRef.current) {
      window.clearTimeout(id);
    }
    txTimeoutsRef.current = [];
  };

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      clearTxTimeouts();
    };
  }, []);

  const appendFrame = (
    dir: "TX" | "RX" | "SYS",
    peer: string,
    label: string,
    mcs: string,
    rawBytes: number,
    l4Bytes: number,
    rv: "RV0" | "RV1" | "RV2",
    payload: string,
    snrDb: number
  ) => {
    seqRef.current += 1;
    const seq = seqRef.current;
    const ts = new Date().toISOString().slice(11, 19) + "Z";
    const ratio = l4Bytes > 0 ? Math.round((rawBytes / l4Bytes) * 10) / 10 : 1.0;
    const frame: ArqFrame = {
      seq,
      ts,
      dir,
      peer,
      label,
      mcs,
      rawBytes,
      l4Bytes,
      ratio,
      rv,
      crc32: crc32Hex(payload),
      snrDb: Math.round(snrDb * 10) / 10,
      ok: true,
      payload,
    };
    setFrames((prev) => [frame, ...prev.slice(0, 79)]);
    return frame;
  };

  // Seed initial realistic session exchange + ARQ frame log, and log QTH switches
  useEffect(() => {
    if (!dashboard) return;
    if (dashboard.location.id !== location.id) return;

    const now = new Date().toISOString().slice(11, 19) + "Z";
    const cur = dashboard.weather.current;
    const m = dashboard.wx_bundle.metrics;
    const tempStr = fmtTemp(cur.temp_f, cur.temp_c, config.units);
    const baroStr = fmtBaro(cur.baro_hpa, cur.baro_inhg, config.units);
    const windStr = fmtWind(
      cur.wind_dir_card,
      cur.wind_kt,
      cur.gust_kt,
      cur.wind_kmh,
      cur.gust_kmh,
      config.units
    );

    if (!seededRef.current) {
      seededRef.current = true;
      lastLocIdRef.current = location.id;
      const sysText = `ARQ LINK READY [SIMULATED] · PEER ${activePeer} · MCS 6 (16-QAM / LDPC 2/3 IR-HARQ)`;
      const wxText = `WX PKT #01: ${location.name} (${location.grid}) ${tempStr} | ${baroStr} | ${windStr} | ${cur.condition}`;
      const propText = `PROP BULLETIN: SFI ${Math.round(dashboard.space_weather.sfi)} · Kp ${dashboard.space_weather.kp} · X-Ray ${dashboard.space_weather.xray_class} · MUF ${dashboard.space_weather.propagation.muf_mhz} MHz`;

      setMessages([
        { id: "m1", ts: now, dir: "SYS", from: "FIREBALL-TNC", text: sysText, meta: "READY FOR PHASE 2 DAEMON" },
        { id: "m2", ts: now, dir: "RX", from: activePeer, text: wxText, meta: `CRC-OK · ${m.fireball_l4_est_bytes} B L4-RWKV (${m.effective_ratio}x)` },
        { id: "m3", ts: now, dir: "RX", from: "NOAA-SWPC", text: propText, meta: "VERIFIED LIVE SWPC" },
      ]);

      seqRef.current = 0;
      const f1 = {
        seq: 1,
        ts: now,
        dir: "SYS" as const,
        peer: "FIREBALL-TNC",
        label: "LINK INIT",
        mcs: "MCS 4",
        rawBytes: 48,
        l4Bytes: 48,
        ratio: 1.0,
        rv: "RV0" as const,
        crc32: crc32Hex(sysText),
        snrDb: 11.6,
        ok: true,
        payload: sysText,
      };
      const f2 = {
        seq: 2,
        ts: now,
        dir: "RX" as const,
        peer: activePeer,
        label: "WX_BUNDLE_V1",
        mcs: "MCS 6",
        rawBytes: m.compact_json_bytes,
        l4Bytes: m.fireball_l4_est_bytes,
        ratio: m.effective_ratio,
        rv: "RV0" as const,
        crc32: crc32Hex(JSON.stringify(dashboard.wx_bundle.bundle ?? {})),
        snrDb: 12.1,
        ok: true,
        payload: wxText,
      };
      const propRawBytes = TEXT_ENCODER.encode(propText).length;
      const f3 = {
        seq: 3,
        ts: now,
        dir: "RX" as const,
        peer: "NOAA-SWPC",
        label: "PROP BULLETIN",
        mcs: "MCS 6",
        rawBytes: propRawBytes,
        l4Bytes: Math.max(16, Math.round(propRawBytes / 2.2)),
        ratio: 2.2,
        rv: "RV1" as const,
        crc32: crc32Hex(propText),
        snrDb: 10.4,
        ok: true,
        payload: propText,
      };
      seqRef.current = 3;
      setFrames([f3, f2, f1]);
      return;
    }

    if (lastLocIdRef.current !== location.id) {
      lastLocIdRef.current = location.id;
      msgIdRef.current += 1;
      const id = `qth-${msgIdRef.current}-${location.id}`;
      setMessages((prev) => [
        ...prev.slice(-40),
        {
          id,
          ts: now,
          dir: "SYS",
          from: "FIREBALL-TNC",
          text: `QTH SWITCHED → ${location.name} (${location.grid}) · ${tempStr} | ${baroStr} | ${windStr} | ${cur.condition}`,
          meta: `QTH SYNC · ${m.fireball_l4_est_bytes} B L4 (${m.effective_ratio}x)`,
        },
      ]);
    }
  }, [dashboard, activePeer, config.units, location.grid, location.id, location.name]);

  const finishTxBurst = () => {
    burstRef.current = null;
    if (unmountedRef.current) return;
    setTxBurstActive(false);
    setTxBurstProgress(0);
    setEvmReadout(4.2);
    setPhaseErr(1.2);
  };

  const triggerTxBurst = (label: string, rv: "RV0" | "RV1", durationMs = 1500) => {
    clearTxTimeouts();
    const startedAt = performance.now();
    const targetEvm = rv === "RV1" ? 5.6 : 2.9 + Math.random() * 0.6;
    burstRef.current = { startedAt, durationMs, rv, label, targetEvm };
    setTxBurstActive(true);
    setTxBurstRv(rv);
    setTxBurstLabel(label);
    setTxBurstProgress(5);
    const tid = window.setTimeout(() => {
      txTimeoutsRef.current = txTimeoutsRef.current.filter((id) => id !== tid);
      if (burstRef.current && burstRef.current.startedAt === startedAt) {
        finishTxBurst();
      }
    }, durationMs + 60);
    txTimeoutsRef.current.push(tid);
  };

  // Live animated 16-QAM Constellation + TX Burst EVM/HARQ animation (paused when tab is hidden)
  useEffect(() => {
    const canvas = constRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const points = [-3, -1, 1, 3];
    let bg = "#080c12";
    let rxCol = "#38bdf8";
    let txCol = "#f59e0b";

    const refreshThemeColors = () => {
      const cs = getComputedStyle(document.documentElement);
      bg = cs.getPropertyValue("--bg").trim() || "#080c12";
      rxCol = cs.getPropertyValue("--accent").trim() || "#38bdf8";
      txCol = cs.getPropertyValue("--warn").trim() || "#f59e0b";
    };
    refreshThemeColors();

    const styleObserver = new MutationObserver(() => refreshThemeColors());
    styleObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "data-theme"],
    });

    const render = () => {
      if (unmountedRef.current || document.hidden) return;
      const w = canvas.clientWidth || 180;
      const h = canvas.clientHeight || 120;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }

      const b = burstRef.current;
      let isTx = false;
      let frac = 0;
      if (b) {
        frac = (performance.now() - b.startedAt) / b.durationMs;
        if (frac >= 1) {
          clearTxTimeouts();
          finishTxBurst();
        } else {
          isTx = true;
          const pct = Math.min(100, Math.round(frac * 100));
          setTxBurstProgress(pct);
          const env = Math.sin(frac * Math.PI); // smooth rise & settle
          const curEvm = 4.2 + (b.targetEvm - 4.2) * env + (Math.random() - 0.5) * 0.35;
          const curPhase = (b.rv === "RV1" ? 2.4 : 0.7) * env + 1.2 * (1 - env) + (Math.random() - 0.5) * 0.2;
          setEvmReadout(Math.max(1.8, Math.round(curEvm * 10) / 10));
          setPhaseErr(Math.max(0.3, Math.round(curPhase * 10) / 10));
        }
      }

      const dotCol = isTx ? txCol : rxCol;

      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);

      // Axes
      ctx.strokeStyle = isTx ? "rgba(245, 158, 11, 0.28)" : "rgba(148,175,205,0.18)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(w / 2, 4);
      ctx.lineTo(w / 2, h - 4);
      ctx.moveTo(4, h / 2);
      ctx.lineTo(w - 4, h / 2);
      ctx.stroke();

      // Subtle TX burst frame border pulse
      if (isTx) {
        ctx.strokeStyle = `rgba(245, 158, 11, ${0.35 + 0.45 * Math.sin(frac * Math.PI * 6)})`;
        ctx.lineWidth = 2;
        ctx.strokeRect(1, 1, w - 2, h - 2);
      }

      const scaleX = (w * 0.39) / 3;
      const scaleY = (h * 0.39) / 3;
      const jitter = isTx ? (b?.rv === "RV1" ? 11.5 : 5.4) : 8.5;

      for (const xi of points) {
        for (const yi of points) {
          const cx = w / 2 + xi * scaleX;
          const cy = h / 2 + yi * scaleY;
          for (let k = 0; k < (isTx ? 7 : 5); k++) {
            const jx = (Math.random() - 0.5) * jitter;
            const jy = (Math.random() - 0.5) * jitter;
            ctx.fillStyle = dotCol;
            ctx.globalAlpha = k === 0 ? 1 : isTx ? 0.72 : 0.5;
            ctx.fillRect(cx + jx, cy + jy, isTx ? 2.1 : 1.8, isTx ? 2.1 : 1.8);
          }
          ctx.globalAlpha = 0.75;
          ctx.fillStyle = isTx ? "#ffffff" : txCol;
          ctx.fillRect(cx - 1, cy - 1, 2, 2);
        }
      }
      ctx.globalAlpha = 1;

      if (isTx) {
        ctx.fillStyle = txCol;
        ctx.font = '700 9px "JetBrains Mono", monospace';
        ctx.fillText(`TX ${b?.rv ?? "RV0"}`, 6, 12);
      }
    };

    let timer: number | null = null;
    const stopLoop = () => {
      if (timer != null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const startLoop = () => {
      stopLoop();
      if (!document.hidden && !unmountedRef.current) {
        render();
        timer = window.setInterval(render, 90);
      }
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stopLoop();
      } else {
        startLoop();
      }
    };

    startLoop();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stopLoop();
      styleObserver.disconnect();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  const pushMsg = (dir: "TX" | "RX" | "SYS", from: string, text: string, meta: string) => {
    msgIdRef.current += 1;
    const ts = new Date().toISOString().slice(11, 19) + "Z";
    setMessages((prev) => [
      ...prev.slice(-40),
      { id: `msg-${msgIdRef.current}-${Date.now()}`, ts, dir, from, text, meta },
    ]);
  };

  const handleSend = () => {
    const txt = draft.trim();
    if (!txt) return;
    const rawBytes = TEXT_ENCODER.encode(txt).length;
    const compBytes = Math.max(8, Math.round(rawBytes / 2.6));
    const rv: "RV0" | "RV1" = rawBytes > 120 || seqRef.current % 5 === 4 ? "RV1" : "RV0";
    const snr = rv === "RV1" ? 9.6 + Math.random() * 1.1 : 11.4 + Math.random() * 1.8;
    const frame = appendFrame("TX", activePeer, "MSG", rv === "RV1" ? "MCS 5" : "MCS 6", rawBytes, compBytes, rv, txt, snr);
    pushMsg(
      "TX",
      config.callsign,
      txt,
      `#${frame.seq} · ${rawBytes}→${compBytes}B · ${rv} CRC ${frame.crc32}`
    );
    triggerTxBurst(`MSG #${frame.seq}`, rv, rv === "RV1" ? 1700 : 1350);
    setTxCount((c) => c + 1);
    setDraft("");
  };

  const sendWxBundle = () => {
    if (!bundle) return;
    const m = bundle.metrics;
    const payload = JSON.stringify(bundle.bundle);
    const rv: "RV0" | "RV1" = seqRef.current % 4 === 3 ? "RV1" : "RV0";
    const snr = rv === "RV1" ? 10.1 + Math.random() * 0.9 : 11.9 + Math.random() * 1.4;
    const frame = appendFrame(
      "TX",
      activePeer,
      "WX_BUNDLE_V1",
      "MCS 6",
      m.compact_json_bytes,
      m.fireball_l4_est_bytes,
      rv,
      payload,
      snr
    );
    pushMsg(
      "TX",
      config.callsign,
      `[WX_BUNDLE_V1] ${location.name} (${location.grid}) — JSON ${m.compact_json_bytes}B → L4-RWKV ${m.fireball_l4_est_bytes}B (${m.effective_ratio}x, ~${m.hf_tx_time_s_4kbps}s @ 4.07 kbps)`,
      `#${frame.seq} · HARQ ${rv} · CRC ${frame.crc32}`
    );
    triggerTxBurst(`WX_BUNDLE #${frame.seq}`, rv, 1800);
    setTxCount((c) => c + 1);
  };

  const sendPosBeacon = () => {
    const text = `DE ${config.callsign} QTH ${location.grid} (${location.lat.toFixed(4)}, ${location.lon.toFixed(4)}) SIGNAL LAB WX NODE`;
    const rawBytes = TEXT_ENCODER.encode(text).length;
    const l4Bytes = 24;
    const frame = appendFrame(
      "TX",
      "BEACON",
      "POS BEACON",
      "MCS 3",
      rawBytes,
      l4Bytes,
      "RV0",
      text,
      12.4 + Math.random() * 0.8
    );
    pushMsg("TX", config.callsign, text, `#${frame.seq} · BEACON 24B · CRC ${frame.crc32}`);
    triggerTxBurst(`BEACON #${frame.seq}`, "RV0", 1100);
    setTxCount((c) => c + 1);
  };

  const sendLinkProbe = () => {
    const text = `LINK PROBE ${config.callsign} -> ${activePeer} SC-FDE CH-EST`;
    const snr = 11.2 + Math.random() * 1.4;
    const frame = appendFrame("SYS", activePeer, "LINK PROBE", "MCS 4", 16, 16, "RV0", text, snr);
    pushMsg(
      "SYS",
      "FIREBALL-TNC",
      `LINK PROBE SENT → SNR +${frame.snrDb.toFixed(1)} dB · DOPPLER +0.28 Hz · CRC ${frame.crc32}`,
      `#${frame.seq} · PROBE OK`
    );
    triggerTxBurst("PROBE", "RV0", 900);
  };

  // Cumulative HARQ distribution anchored by realistic prior + live session frames
  const harqStats = useMemo(() => {
    let rv0 = 11;
    let rv1 = 1;
    let rv2 = 0;
    let rv0Count = 0;
    let rv1Count = 0;
    let rv2Count = 0;
    for (const f of frames) {
      if (f.rv === "RV0") {
        rv0 += 1;
        rv0Count += 1;
      } else if (f.rv === "RV1") {
        rv1 += 1;
        rv1Count += 1;
      } else {
        rv2 += 1;
        rv2Count += 1;
      }
    }
    const tot = Math.max(1, rv0 + rv1 + rv2);
    return {
      rv0Pct: Math.round((rv0 / tot) * 100),
      rv1Pct: Math.round((rv1 / tot) * 100),
      rv2Pct: rv2 === 0 ? 0 : Math.round((rv2 / tot) * 100),
      rv0Count,
      rv1Count,
      rv2Count,
    };
  }, [frames]);

  const hexDump = useMemo(
    () => (bundle && streamTab === "hex" ? formatHexDump(JSON.stringify(bundle.bundle), 256) : ""),
    [bundle, streamTab]
  );

  const effRatio = bundle?.metrics.effective_ratio ?? 9.4;

  return (
    <div className="grid-3col">
      {/* LEFT RAIL: Station Directory + Live Weather Mailbox + TX Presets */}
      <div className="col-stack">
        <div className="panel" style={{ flex: "0 0 auto", maxHeight: "46%" }}>
          <div className="panel-head">
            <span>STATION DIRECTORY &amp; LINKS</span>
            <span className="pill warn">SIM LINK</span>
          </div>
          <div className="panel-body tight">
            {contacts.map((c) => (
              <div
                key={c.callsign}
                className={`list-row ${activePeer === c.callsign ? "active" : ""}`}
                style={{ padding: "4px 6px", marginBottom: 2 }}
                onClick={() => setActivePeer(c.callsign)}
              >
                <div style={{ minWidth: 0 }}>
                  <div className="list-title" style={{ fontSize: 11 }}>{c.callsign}</div>
                  <div className="list-sub" style={{ fontSize: 9.5 }}>
                    {(c.freq_hz / 1e6).toFixed(3)} MHz · {c.mode}
                  </div>
                </div>
                <span className={`pill ${c.tone === "ok" ? "ok" : c.tone === "info" ? "info" : ""}`}>
                  {c.status}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div className="panel" style={{ flex: "1 1 0%", minHeight: 110 }}>
          <div className="panel-head">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <Mail size={11} />
              WINLINK &amp; WX MAILBOX
            </span>
            <span className="pill ok">{bulletins.length} LIVE</span>
          </div>
          <div className="panel-body tight">
            <div className="kv-row">
              <span className="kv-label">Sent / Outbox</span>
              <span className="kv-val">{txCount} / 0</span>
            </div>
            <div style={{ marginTop: 6, fontSize: 10, color: "var(--text-dim)", marginBottom: 4 }}>
              LIVE GENERATED WEATHER BULLETINS
            </div>
            {bulletins.map((b) => (
              <div
                key={b.id}
                className="list-row"
                onClick={() => onInspectPayload(b.title, b.body)}
              >
                <div style={{ minWidth: 0 }}>
                  <div className="list-title" style={{ fontSize: 10.5 }}>
                    {b.title}
                  </div>
                  <div className="list-sub">FROM: {b.from}</div>
                </div>
                <span className="pill info">READ</span>
              </div>
            ))}
          </div>
        </div>

        <div className="panel" style={{ flex: "0 0 auto" }}>
          <div className="panel-head">
            <span>QUICK TX COMMANDS</span>
          </div>
          <div className="panel-body tight" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 5 }}>
            <button className="btn-primary" onClick={sendWxBundle}>
              SEND WX BUNDLE
            </button>
            <button className="btn-ghost" onClick={sendPosBeacon}>
              POS BEACON
            </button>
            <button
              className="btn-ghost"
              onClick={() =>
                bundle &&
                onInspectPayload("WX_BUNDLE_V1 PAYLOAD", JSON.stringify(bundle, null, 2))
              }
            >
              INSPECT BUNDLE
            </button>
            <button className="btn-ghost" onClick={sendLinkProbe}>
              LINK PROBE
            </button>
          </div>
        </div>
      </div>

      {/* CENTER STAGE: Live Message Stream + 16-QAM Constellation + HARQ Timeline */}
      <div className="col-stack">
        <div className="panel" style={{ flex: 1.55 }}>
          <div className="panel-head">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <Terminal size={11} />
              LIVE MESSAGE STREAM — PEER: {activePeer}
            </span>
            <div className="bracket-bar">
              <button
                className={`bracket-btn ${streamTab === "session" ? "active" : ""}`}
                onClick={() => setStreamTab("session")}
              >
                [Active Session]
              </button>
              <button
                className={`bracket-btn ${streamTab === "packets" ? "active" : ""}`}
                onClick={() => setStreamTab("packets")}
              >
                [Packets ({frames.length})]
              </button>
              <button
                className={`bracket-btn ${streamTab === "hex" ? "active" : ""}`}
                onClick={() => setStreamTab("hex")}
              >
                [Hex Stream]
              </button>
            </div>
          </div>

          <div className="panel-body tight" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ flex: 1, overflowY: "auto", display: "flex", flexDirection: "column", gap: 5 }}>
              {streamTab === "hex" ? (
                <pre className="code-pre" style={{ flex: 1, fontSize: 10.5, lineHeight: 1.45 }}>
                  {`// LIVE WX_BUNDLE_V1 WIRE HEX + ASCII DUMP (FIRST 256 BYTES)\n${
                    hexDump || "(No WX_BUNDLE_V1 payload loaded yet)"
                  }`}
                </pre>
              ) : streamTab === "packets" ? (
                <div style={{ overflowX: "auto", flex: 1 }}>
                  <table
                    style={{
                      width: "100%",
                      borderCollapse: "collapse",
                      fontSize: 10.5,
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    <thead>
                      <tr
                        style={{
                          position: "sticky",
                          top: 0,
                          background: "var(--bar)",
                          borderBottom: "1px solid var(--border-strong)",
                          color: "var(--text-head)",
                          textAlign: "left",
                        }}
                      >
                        <th style={{ padding: "4px 5px" }}>Seq#</th>
                        <th style={{ padding: "4px 5px" }}>Dir</th>
                        <th style={{ padding: "4px 5px" }}>MCS</th>
                        <th style={{ padding: "4px 5px" }}>Raw→L4 B</th>
                        <th style={{ padding: "4px 5px" }}>Ratio</th>
                        <th style={{ padding: "4px 5px" }}>RV</th>
                        <th style={{ padding: "4px 5px" }}>CRC32</th>
                        <th style={{ padding: "4px 5px", textAlign: "right" }}>SNR</th>
                      </tr>
                    </thead>
                    <tbody>
                      {frames.map((f) => (
                        <tr
                          key={f.seq}
                          title={`${f.ts} · ${f.peer} · ${f.label} — Click to inspect payload`}
                          onClick={() =>
                            onInspectPayload(
                              `ARQ FRAME #${f.seq} (${f.dir} · ${f.label})`,
                              `Timestamp: ${f.ts}\nPeer: ${f.peer}\nMCS: ${f.mcs} (${f.rv})\nBytes: ${f.rawBytes} B raw -> ${f.l4Bytes} B L4 (${f.ratio.toFixed(1)}x)\nCRC32: 0x${f.crc32}\nSNR: +${f.snrDb.toFixed(1)} dB\n\nPayload:\n${f.payload}`
                            )
                          }
                          style={{
                            borderBottom: "1px dashed rgba(255,255,255,0.06)",
                            cursor: "pointer",
                            background: f.dir === "TX" ? "rgba(245, 158, 11, 0.06)" : "transparent",
                          }}
                        >
                          <td style={{ padding: "4px 5px", color: "var(--text-value)", fontWeight: 700 }}>
                            #{f.seq.toString().padStart(2, "0")}
                          </td>
                          <td style={{ padding: "4px 5px" }}>
                            <span
                              className={`pill ${f.dir === "TX" ? "warn" : f.dir === "SYS" ? "info" : "ok"}`}
                              style={{ fontSize: 9, padding: "0px 4px" }}
                            >
                              {f.dir}
                            </span>
                          </td>
                          <td style={{ padding: "4px 5px", color: "var(--text-soft)" }}>{f.mcs}</td>
                          <td style={{ padding: "4px 5px", color: "var(--text-value)" }}>
                            {f.rawBytes}→{f.l4Bytes}
                          </td>
                          <td style={{ padding: "4px 5px", color: "var(--accent)", fontWeight: 700 }}>
                            {f.ratio.toFixed(1)}x
                          </td>
                          <td style={{ padding: "4px 5px" }}>
                            <span
                              className={`pill ${f.rv === "RV0" ? "ok" : f.rv === "RV1" ? "warn" : "info"}`}
                              style={{ fontSize: 9, padding: "0px 4px" }}
                            >
                              {f.rv}
                            </span>
                          </td>
                          <td style={{ padding: "4px 5px", color: "var(--text-dim)", fontWeight: 600 }}>
                            0x{f.crc32}
                          </td>
                          <td style={{ padding: "4px 5px", textAlign: "right", color: f.snrDb >= 11 ? "var(--ok)" : "var(--warn)", fontWeight: 700 }}>
                            +{f.snrDb.toFixed(1)} dB
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                messages.map((m) => (
                  <div
                    key={m.id}
                    style={{
                      padding: "6px 8px",
                      borderRadius: "var(--radius-btn)",
                      background: m.dir === "TX" ? "var(--sel-bg)" : "var(--panel-alt)",
                      border: `1px solid ${
                        m.dir === "TX"
                          ? "var(--sel-border)"
                          : m.dir === "SYS"
                          ? "var(--warn)"
                          : "var(--border)"
                      }`,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        fontSize: 10,
                        marginBottom: 2,
                      }}
                    >
                      <strong
                        style={{
                          color:
                            m.dir === "TX"
                              ? "var(--warn)"
                              : m.dir === "SYS"
                              ? "var(--accent)"
                              : "var(--ok)",
                        }}
                      >
                        [{m.dir}] {m.from} · {m.ts}
                      </strong>
                      <span style={{ color: "var(--text-dim)" }}>{m.meta}</span>
                    </div>
                    <div style={{ color: "var(--text-value)", fontSize: 11.5 }}>{m.text}</div>
                  </div>
                ))
              )}
            </div>

            <div style={{ display: "flex", gap: 6 }}>
              <input
                className="input-field"
                placeholder={`Transmit message to ${activePeer} (Fireball L4 ARQ simulator)…`}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleSend()}
              />
              <button
                className="btn-primary"
                onClick={handleSend}
                style={{ display: "inline-flex", alignItems: "center", gap: 4, whiteSpace: "nowrap" }}
              >
                <Send size={11} />
                SEND
              </button>
            </div>
          </div>
        </div>

        {/* Bottom Center: 16-QAM Constellation + HARQ/FEC Timeline */}
        <div style={{ display: "grid", gridTemplateColumns: "0.9fr 1.1fr", gap: 7, flex: 0.9, minHeight: 0, minWidth: 0 }}>
          <div className="panel" style={{ borderColor: txBurstActive ? "var(--warn)" : undefined }}>
            <div className="panel-head">
              <span>16-QAM CONSTELLATION</span>
              <span
                style={{
                  color: txBurstActive ? "var(--warn)" : "var(--ok)",
                  fontWeight: 700,
                }}
              >
                {txBurstActive ? `TX · EVM ${evmReadout.toFixed(1)}%` : `EVM ${evmReadout.toFixed(1)}%`}
              </span>
            </div>
            <div className="panel-body tight" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <canvas ref={constRef} style={{ width: "100%", flex: 1, minHeight: 90, borderRadius: 3 }} />
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, color: "var(--text-dim)" }}>
                <span>PHASE ERR: {phaseErr.toFixed(1)}°</span>
                <span>CFO: +0.35 Hz</span>
              </div>
            </div>
          </div>

          <div className="panel" style={{ borderColor: txBurstActive ? "var(--warn)" : undefined }}>
            <div className="panel-head">
              <span>HARQ &amp; LDPC FEC TIMELINE</span>
              {txBurstActive ? (
                <span className="pill warn">TX {txBurstLabel}</span>
              ) : (
                <span className="pill ok">2/3 LDPC</span>
              )}
            </div>
            <div className="panel-body tight" style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", gap: 6 }}>
              <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                {[
                  { rv: "RV0" as const, label: "Primary Block (MCS 6 · 16-QAM)", pct: harqStats.rv0Pct, count: harqStats.rv0Count, tone: "ok" },
                  { rv: "RV1" as const, label: "IR Redundancy #1 (Chase Combine)", pct: harqStats.rv1Pct, count: harqStats.rv1Count, tone: "warn" },
                  { rv: "RV2" as const, label: "IR Redundancy #2 (Deep Fade)", pct: harqStats.rv2Pct, count: harqStats.rv2Count, tone: "info" },
                ].map((r) => {
                  const isActiveBurst =
                    txBurstActive &&
                    (r.rv === "RV0" || (txBurstRv === "RV1" && r.rv === "RV1" && txBurstProgress > 42));
                  const fillPct = isActiveBurst
                    ? r.rv === "RV0"
                      ? Math.min(100, txBurstProgress * (txBurstRv === "RV1" ? 1.8 : 1.0))
                      : Math.min(100, (txBurstProgress - 42) * 1.72)
                    : r.pct;
                  return (
                    <div key={r.rv}>
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, marginBottom: 2 }}>
                        <strong style={{ color: isActiveBurst ? "var(--warn)" : "var(--text-value)" }}>
                          {r.rv} — {r.label}
                        </strong>
                        <span style={{ color: isActiveBurst ? "var(--warn)" : "var(--text-soft)" }}>
                          {isActiveBurst ? `TX ${Math.round(fillPct)}%` : `${r.pct}% (${r.count})`}
                        </span>
                      </div>
                      <div style={{ height: 7, background: "var(--meter-weak)", borderRadius: 2, overflow: "hidden" }}>
                        <div
                          style={{
                            width: `${fillPct}%`,
                            height: "100%",
                            background: isActiveBurst
                              ? "var(--warn)"
                              : r.tone === "ok"
                              ? "var(--ok)"
                              : r.tone === "warn"
                              ? "var(--warn)"
                              : "var(--accent)",
                            transition: isActiveBurst ? "width 0.08s linear" : "width 0.25s ease",
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
              <div style={{ fontSize: 10, color: "var(--text-dim)", borderTop: "1px solid var(--border)", paddingTop: 4 }}>
                TNC HOOKUP: <strong style={{ color: "var(--accent)" }}>127.0.0.1:8300</strong> (Fireball Phase 2)
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* RIGHT RAIL: Link Performance + Fireball AI Codec Metrics + System */}
      <div className="col-stack">
        <div className="panel" style={{ flex: 1 }}>
          <div className="panel-head">
            <span>LINK PERFORMANCE &amp; PHY</span>
            <span className="pill info">SC-FDE</span>
          </div>
          <div className="panel-body tight">
            <div className="kv-row">
              <span className="kv-label">Raw PHY Rate</span>
              <span className="kv-val">4.07 kbps</span>
            </div>
            <div
              className="kv-row"
              style={{ alignItems: "center" }}
              title={`Effective Rate (L4) = Raw PHY (4.07 kbps) × Codec Compression Ratio (${effRatio}x) = ${(4.07 * effRatio).toFixed(1)} kbps`}
            >
              <span className="kv-label" style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                <span>Effective Rate (L4)</span>
                <span style={{ fontSize: 9, color: "var(--text-mute)" }}>
                  = Raw PHY × Codec Ratio ({effRatio}x)
                </span>
              </span>
              <span className="kv-val" style={{ color: "var(--ok)" }}>
                {(4.07 * effRatio).toFixed(1)} kbps
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">Doppler Spread</span>
              <span className="kv-val">+0.35 Hz</span>
            </div>
            <div className="kv-row">
              <span className="kv-label">Multipath Delay</span>
              <span className="kv-val">1.4 ms (Good)</span>
            </div>
            <div className="kv-row">
              <span className="kv-label">Block Error Rate</span>
              <span className="kv-val" style={{ color: "var(--ok)" }}>0.00% (CRC-32)</span>
            </div>
            <div className="kv-row">
              <span className="kv-label">QRN Denoiser</span>
              <span className="kv-val" style={{ color: "var(--accent)" }}>CNN-4ms [ACTIVE]</span>
            </div>
          </div>
        </div>

        <div className="panel" style={{ flex: 1.05 }}>
          <div className="panel-head">
            <span>AI CODEC METRICS (FIREBALL L4)</span>
            <span className="pill ok">INT8</span>
          </div>
          <div className="panel-body tight">
            <div className="kv-row">
              <span className="kv-label">Model</span>
              <span className="kv-val">RWKV-8M INT8</span>
            </div>
            <div className="kv-row">
              <span className="kv-label">WX Pretty Size</span>
              <span className="kv-val">{bundle?.metrics.pretty_bytes ?? "—"} B</span>
            </div>
            <div className="kv-row">
              <span className="kv-label">Compact JSON</span>
              <span className="kv-val">{bundle?.metrics.compact_json_bytes ?? "—"} B</span>
            </div>
            <div className="kv-row">
              <span className="kv-label">Zlib Level-9</span>
              <span className="kv-val">
                {bundle?.metrics.zlib_bytes ?? "—"} B ({bundle?.metrics.zlib_ratio ?? "—"}x)
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">Fireball L4 Est</span>
              <span className="kv-val" style={{ color: "var(--ok)" }}>
                {bundle?.metrics.fireball_l4_est_bytes ?? "—"} B ({bundle?.metrics.effective_ratio ?? "—"}x)
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">HF TX Airtime</span>
              <span className="kv-val" style={{ color: "var(--accent)" }}>
                ~{bundle?.metrics.hf_tx_time_s_4kbps ?? "—"} s
              </span>
            </div>
          </div>
        </div>

        <div className="panel" style={{ flex: 0.78 }}>
          <div className="panel-head">
            <span>HOST &amp; PHASE 2 BRIDGE</span>
          </div>
          <div className="panel-body tight">
            <div className="kv-row">
              <span className="kv-label">Backend CPU / RSS</span>
              <span className="kv-val">
                {dashboard?.system.cpu_pct ?? 0}% · {dashboard?.system.mem_mb ?? 0} MB
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">Rigctld Target</span>
              <span className="kv-val">
                {config.radio.rigctld_host}:{config.radio.rigctld_port}
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">Radio State</span>
              <span className="kv-val" style={{ color: "var(--warn)" }}>
                DEFERRED (PHASE 2)
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
