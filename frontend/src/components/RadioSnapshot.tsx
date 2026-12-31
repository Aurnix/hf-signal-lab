import { useRef, useState } from "react";
import { Radio, X } from "lucide-react";
import { fmtFreqMHz } from "../api";

type Snapshot = {
  hz: number;
  mode: string;
  passband_hz: number | null;
  strength_db_s9: number | null;
  checked_at: string;
};

export function RadioSnapshot({ children }: { children: React.ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const controller = useRef<AbortController | null>(null);
  const [sample, setSample] = useState<Snapshot | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function read() {
    if (controller.current) return;
    const request = controller.current = new AbortController();
    setSample(null);
    setError("");
    setPending(true);
    try {
      const response = await fetch("/api/radio/snapshot", {
        method: "POST", headers: { "X-Skywave": "radio" }, signal: request.signal, cache: "no-store"
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || "Could not read rigctld.");
      if (!request.signal.aborted) setSample(data);
    } catch (e) {
      if (!request.signal.aborted) setError(e instanceof Error ? e.message : "Radio unavailable");
    } finally {
      if (controller.current === request) {
        setPending(false);
        controller.current = null;
      }
    }
  }

  return <>
    <button className="chrome-btn sky-radio" aria-haspopup="dialog" data-help="radio"
      title="Read a local radio or adjust the simulator" onClick={() => dialog.current?.showModal()}>
      <Radio size={16} /> Radio
    </button>
    <dialog ref={dialog} className="display-dialog sky-rig" aria-label="Radio monitor" data-help="radio"
      onClose={() => {
        controller.current?.abort();
        controller.current = null;
        setSample(null); setPending(false); setError("");
      }}>
      <header><h2>Radio monitor</h2>
        <button className="chrome-btn" aria-label="Close radio" onClick={() => dialog.current?.close()}><X size={16}/></button>
      </header>
      <section>
        <strong>Hamlib · Read only</strong>
        <p>Start rigctld on this computer at 127.0.0.1:4532 using its default protocol.
          Each click reads one snapshot. Skywave never tunes the rig, keys PTT or starts polling.</p>
        <button className="btn-primary" disabled={pending} onClick={read}>{pending ? "Reading…" : "Read radio"}</button>
        {error && <p role="alert">{error}</p>}
        {sample && <div role="status">
          <p>Snapshot · {sample.checked_at.slice(0,19).replace("T"," ")} UTC</p>
          <strong className="vfo-main">{fmtFreqMHz(sample.hz)} MHz · {sample.mode}</strong>
          <p>Passband {sample.passband_hz ? sample.passband_hz + " Hz" : "unavailable"} · Signal {sample.strength_db_s9 == null
            ? "unavailable" : (sample.strength_db_s9 > 0 ? "+" : "") + sample.strength_db_s9 + " dB relative to S9"}</p>
        </div>}
      </section>
      <section>
        <strong>Simulator · No RF</strong>
        <p>These controls, the waterfall and Comms use a simulated station. Radio readings stay separate.</p>
        {children}
      </section>
    </dialog>
  </>;
}
