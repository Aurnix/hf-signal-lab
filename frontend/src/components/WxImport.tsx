import { useInbox } from "../inboxContext";
import { useRef, useState } from "react";
import { Upload, ShieldCheck } from "lucide-react";
import { extractErrorMessage } from "../dispatch";
import { api } from "../api";
import type { WxGridV2Decoded } from "../types";

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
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

interface Props {
  saved: () => void;
  open: (id: string) => void;
}

export function WxImport({ saved, open }: Props) {
  const { store, packets } = useInbox();
  const [sender, setSender] = useState("");
  const [wire, setWire] = useState("");
  const [filename, setFilename] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<WxGridV2Decoded | null>(null);
  const [packet, setPacket] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const sequence = useRef(0);
  const clean = wire.replace(/\s+/g, "");

  const reset = (value = "") => {
    sequence.current++;
    setWire(value);
    setFilename("");
    setPreview(null);
    setError("");
    setBusy("");
    setPacket(null);
  };

  const read = async (file: File) => {
    reset();
    setSender("");
    const id = sequence.current;
    setBusy("Reading file…");
    try {
      const value = await readWx2FileToBase64(file);
      if (id !== sequence.current) return;
      if (!value) throw new Error("The selected file is empty.");
      setWire(value);
      setFilename(file.name);
    } catch (err) {
      if (id === sequence.current) setError(extractErrorMessage(err));
    } finally {
      if (id === sequence.current) setBusy("");
    }
  };

  const submit = async () => {
    if (busy || !clean) return;
    setError("");
    setBusy(preview ? "Saving…" : "Verifying…");
    try {
      if (!preview) {
        const decoded = await api.decodeWxGridV2(clean);
        if (!decoded.crc_ok) throw new Error("WX2 checksum mismatch.");
        setPreview(decoded);
        return;
      }
      const result = await store.save(api.ingestWxPacket({
        origin: "import", wire_b64: clean, from_callsign: sender.trim().toUpperCase() || undefined,
      }));
      reset();
      setSender("");
      setPacket(result.packet.id);
      saved();
    } catch (err) { setError(extractErrorMessage(err)); }
    finally { setBusy(""); }
  };

  return <form className="wxd-import-form" onSubmit={e => { e.preventDefault(); void submit(); }}>
    <div className="wxd-import-row">
      <label className="wxd-field">
        <span className="wxd-field-lbl">Sender · optional</span>
        <input className="input-field wxd-coord-input" placeholder="Callsign" value={sender}
          disabled={!!busy} onChange={e => setSender(e.target.value)} maxLength={24} />
      </label>
      <input type="file" hidden ref={fileInput} accept=".wx2,.txt,.bin" onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = "";
        if (file) void read(file);
      }} />
      <button type="button" className="chrome-btn" disabled={!!busy} onClick={() => fileInput.current?.click()}>
        <Upload size={11} /> .wx2 file
      </button>
    </div>
    {filename && <span className="wxd-filename">{filename}</span>}
    <label className="wxd-field">
      <span className="wxd-field-lbl">WX2 Base64</span>
      <textarea className="input-field wxd-b64-input" rows={2} value={wire} spellCheck={false}
        disabled={!!busy} onChange={e => reset(e.target.value)} placeholder="Paste a WX2 frame" />
    </label>
    {preview && <div className="wxd-inline-ok" role="status">
      CRC OK · {preview.crc32_hex} · {preview.wire_bytes} B · {preview.qth.grid}
    </div>}
    {error && <div className="wxd-inline-err" role="alert">{error}</div>}
    {packet && packets.some(p => p.id === packet) && <div className="wxd-inline-ok" role="status">Saved
      <button type="button" className="chrome-btn" onClick={() => open(packet)}>Open in Weather</button>
    </div>}
    <div className="wxd-tx-row">
      <button type="submit" className="btn-primary wxd-tx-btn" disabled={!!busy || !clean}>
        <ShieldCheck size={12} />{busy || (preview ? "Save to inbox" : "Verify & preview")}
      </button>
      {(wire || error) && <button type="button" className="chrome-btn" disabled={!!busy}
        onClick={() => { reset(); setSender(""); }}>Clear</button>}
    </div>
  </form>;
}
