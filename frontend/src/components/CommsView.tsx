import React, { useEffect, useRef, useState } from "react";
import { Mail, Send, Terminal } from "lucide-react";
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
  const constRef = useRef<HTMLCanvasElement | null>(null);

  const bulletins: BulletinItem[] = dashboard?.bulletins ?? [];
  const bundle = dashboard?.wx_bundle;

  // Seed initial realistic session exchange from real live QTH weather
  useEffect(() => {
    if (!dashboard || messages.length > 0) return;
    const now = new Date().toISOString().slice(11, 19) + "Z";
    const cur = dashboard.weather.current;
    const m = dashboard.wx_bundle.metrics;
    setMessages([
      {
        id: "m1",
        ts: now,
        dir: "SYS",
        from: "FIREBALL-TNC",
        text: `ARQ LINK READY [SIMULATED] · PEER ${activePeer} · MCS 6 (16-QAM / LDPC 2/3 IR-HARQ)`,
        meta: "READY FOR PHASE 2 DAEMON",
      },
      {
        id: "m2",
        ts: now,
        dir: "RX",
        from: activePeer,
        text: `WX PKT #01: ${location.name} (${location.grid}) ${cur.temp_f}°F | ${cur.baro_hpa} hPa | ${cur.wind_dir_card} ${cur.wind_kt}kt | ${cur.condition}`,
        meta: `CRC-OK · ${m.fireball_l4_est_bytes} B L4-RWKV (${m.effective_ratio}x)`,
      },
      {
        id: "m3",
        ts: now,
        dir: "RX",
        from: "NOAA-SWPC",
        text: `PROP BULLETIN: SFI ${Math.round(dashboard.space_weather.sfi)} · Kp ${dashboard.space_weather.kp} · X-Ray ${dashboard.space_weather.xray_class} · MUF ${dashboard.space_weather.propagation.muf_mhz} MHz`,
        meta: "VERIFIED LIVE SWPC",
      },
    ]);
  }, [dashboard, activePeer, location.grid, location.name, messages.length]);

  // Live animated 16-QAM Constellation Plot (Canvas)
  useEffect(() => {
    const canvas = constRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const points = [-3, -1, 1, 3];

    const render = () => {
      const w = canvas.clientWidth || 180;
      const h = canvas.clientHeight || 120;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }

      ctx.fillStyle = "#080c12";
      ctx.fillRect(0, 0, w, h);

      // Axes
      ctx.strokeStyle = "rgba(148,175,205,0.18)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(w / 2, 4);
      ctx.lineTo(w / 2, h - 4);
      ctx.moveTo(4, h / 2);
      ctx.lineTo(w - 4, h / 2);
      ctx.stroke();

      const scaleX = (w * 0.39) / 3;
      const scaleY = (h * 0.39) / 3;

      // Constellation cluster scatter (SNR ~ +12 dB -> ~4.2% EVM)
      for (const xi of points) {
        for (const yi of points) {
          const cx = w / 2 + xi * scaleX;
          const cy = h / 2 + yi * scaleY;
          for (let k = 0; k < 5; k++) {
            const jx = (Math.random() - 0.5) * 8.5;
            const jy = (Math.random() - 0.5) * 8.5;
            ctx.fillStyle = k === 0 ? "#38bdf8" : "rgba(56, 189, 248, 0.55)";
            ctx.fillRect(cx + jx, cy + jy, 1.8, 1.8);
          }
          // Ideal target crosshair dot
          ctx.fillStyle = "rgba(245, 158, 11, 0.65)";
          ctx.fillRect(cx - 1, cy - 1, 2, 2);
        }
      }
    };
    render();
    const timer = window.setInterval(render, 120);
    return () => window.clearInterval(timer);
  }, []);

  const pushMsg = (dir: "TX" | "RX" | "SYS", from: string, text: string, meta: string) => {
    const ts = new Date().toISOString().slice(11, 19) + "Z";
    setMessages((prev) => [
      ...prev.slice(-40),
      { id: `${Date.now()}-${Math.random()}`, ts, dir, from, text, meta },
    ]);
  };

  const handleSend = () => {
    const txt = draft.trim();
    if (!txt) return;
    const rawBytes = new TextEncoder().encode(txt).length;
    const compBytes = Math.max(8, Math.round(rawBytes / 2.6));
    pushMsg(
      "TX",
      config.callsign,
      txt,
      `RAW ${rawBytes}B -> L4 ${compBytes}B · ARQ RV0 ACK`
    );
    setTxCount((c) => c + 1);
    setDraft("");
  };

  const sendWxBundle = () => {
    if (!bundle) return;
    const m = bundle.metrics;
    pushMsg(
      "TX",
      config.callsign,
      `[WX_BUNDLE_V1] ${location.name} (${location.grid}) — JSON ${m.compact_json_bytes}B -> L4-RWKV ${m.fireball_l4_est_bytes}B (${m.effective_ratio}x, ~${m.hf_tx_time_s_4kbps}s @ 4.07 kbps)`,
      "HARQ RV0 · CRC32 OK"
    );
    setTxCount((c) => c + 1);
  };

  const sendPosBeacon = () => {
    pushMsg(
      "TX",
      config.callsign,
      `DE ${config.callsign} QTH ${location.grid} (${location.lat.toFixed(4)}, ${location.lon.toFixed(4)}) SIGNAL LAB WX NODE`,
      "BEACON · 24B"
    );
    setTxCount((c) => c + 1);
  };

  const hexPreview = bundle
    ? Array.from(new TextEncoder().encode(JSON.stringify(bundle.bundle).slice(0, 160)))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join(" ")
    : "";

  return (
    <div className="grid-3col">
      {/* LEFT RAIL: Station Directory + Live Weather Mailbox + TX Presets */}
      <div className="col-stack">
        <div className="panel" style={{ flex: 0.95 }}>
          <div className="panel-head">
            <span>STATION DIRECTORY &amp; LINKS</span>
            <span className="pill warn">SIM LINK</span>
          </div>
          <div className="panel-body tight">
            {contacts.map((c) => (
              <div
                key={c.callsign}
                className={`list-row ${activePeer === c.callsign ? "active" : ""}`}
                onClick={() => setActivePeer(c.callsign)}
              >
                <div>
                  <div className="list-title">{c.callsign}</div>
                  <div className="list-sub">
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

        <div className="panel" style={{ flex: 1.15 }}>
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

        <div className="panel" style={{ flex: 0.72 }}>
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
            <button
              className="btn-ghost"
              onClick={() =>
                pushMsg("SYS", "FIREBALL-TNC", "LINK PROBE SENT -> SNR +11.8 dB · DOPPLER +0.28 Hz", "PROBE OK")
              }
            >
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
                [Packets]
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
                <pre className="code-pre" style={{ flex: 1 }}>
                  {`// LIVE WX_BUNDLE_V1 HEADER + PAYLOAD PREVIEW\n${hexPreview}`}
                </pre>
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
        <div style={{ display: "grid", gridTemplateColumns: "0.9fr 1.1fr", gap: 7, flex: 0.9 }}>
          <div className="panel">
            <div className="panel-head">
              <span>16-QAM CONSTELLATION</span>
              <span style={{ color: "var(--ok)" }}>EVM 4.2%</span>
            </div>
            <div className="panel-body tight" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <canvas ref={constRef} style={{ width: "100%", flex: 1, minHeight: 90, borderRadius: 3 }} />
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, color: "var(--text-dim)" }}>
                <span>PHASE ERR: 1.2°</span>
                <span>CFO: +0.35 Hz</span>
              </div>
            </div>
          </div>

          <div className="panel">
            <div className="panel-head">
              <span>HARQ &amp; LDPC FEC TIMELINE</span>
              <span className="pill ok">2/3 LDPC</span>
            </div>
            <div className="panel-body tight" style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", gap: 6 }}>
              <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                {[
                  { rv: "RV0", label: "Primary Block (MCS 6 · 16-QAM)", pct: 92, tone: "ok" },
                  { rv: "RV1", label: "IR Redundancy #1 (Chase Combine)", pct: 7, tone: "warn" },
                  { rv: "RV2", label: "IR Redundancy #2 (Deep Fade)", pct: 1, tone: "info" },
                ].map((r) => (
                  <div key={r.rv}>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, marginBottom: 2 }}>
                      <strong style={{ color: "var(--text-value)" }}>{r.rv} — {r.label}</strong>
                      <span style={{ color: "var(--text-soft)" }}>{r.pct}%</span>
                    </div>
                    <div style={{ height: 7, background: "var(--meter-weak)", borderRadius: 2, overflow: "hidden" }}>
                      <div
                        style={{
                          width: `${r.pct}%`,
                          height: "100%",
                          background:
                            r.tone === "ok"
                              ? "var(--ok)"
                              : r.tone === "warn"
                              ? "var(--warn)"
                              : "var(--accent)",
                        }}
                      />
                    </div>
                  </div>
                ))}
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
            <div className="kv-row">
              <span className="kv-label">Effective Rate (L4)</span>
              <span className="kv-val" style={{ color: "var(--ok)" }}>
                {bundle ? `${(4.07 * bundle.metrics.effective_ratio).toFixed(1)} kbps` : "38.2 kbps"}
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
