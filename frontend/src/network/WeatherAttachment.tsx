import { useEffect, useRef, useState } from "react";
import { CloudSun, ShieldCheck, X } from "lucide-react";
import { createPortal } from "react-dom";
import { useInbox } from "../inboxContext";
import { api } from "../api";
import { formatUtc } from "../inbox";
import { errorText } from "./api";
import { useStation } from "./station";
import { formatBytes } from "./shared";
import { attachmentWire, packetSource, weatherConditions, weatherFile } from "./weather";
import type { WxGridV2Decoded } from "../types";
import type { Message, Upload } from "./types";

export function AttachWeather({add,disabled,compact=false}:{
  add:(file:Upload)=>void; disabled:boolean; compact?:boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const {packets,weather,store,loading,error,standalone} = useInbox();
  if (standalone) return null;
  const choices = [...(weather ? [weather] : []), ...packets.filter(p=>p.wire_b64).map(packetSource)];
  return <>
    <button type="button" className={compact?"ch-icon":""} disabled={disabled}
      onClick={()=>{ref.current?.showModal();void store.refresh();}}
      title="Attach a WX2 weather grid" aria-label="Attach WX2 weather grid">
      <CloudSun size={compact?18:15}/>{!compact && "WX2"}</button>
    {createPortal(<dialog className="fn-dialog fn-wx" ref={ref} aria-label="Attach weather">
      <header><h2>Attach weather</h2><button type="button" aria-label="Close weather picker" onClick={()=>ref.current?.close()}><X size={17}/></button></header>
      <div className="fn-scroll"><fieldset>
        <p>WX2 includes station coordinates, time, observations and any available grid. Anyone who receives it can read this data. Choose a snapshot to add to your draft.</p>
        {choices.map((c,i)=><button type="button" key={i} disabled={disabled}
          onClick={()=>{add(weatherFile(c));ref.current?.close();}}>
          <CloudSun size={17}/><span>{c.simulated && "Simulated · "}{c.title}
            <small>CRC {c.crc} · {formatBytes(Math.floor(c.wire.replace(/=+$/,"").length*3/4))}</small></span></button>)}
        {!choices.length && <p>{loading?"Loading saved packets…":"No WX2 packets available. Preview a forecast in Dispatch or save a weather packet first."}</p>}
        {error && <p role="alert">{error}</p>}
      </fieldset></div>
    </dialog>,document.querySelector(".app-shell") ?? document.body)}
  </>;
}

export function WeatherAttachment({message,index}:{message: Message; index: number}) {
  const {fileUrl} = useStation();
  const {packets,units,store,open,standalone} = useInbox();
  const {name,size} = message.files[index];
  const [decoded, setDecoded] = useState<WxGridV2Decoded>();
  const [wire,setWire] = useState("");
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const mounted = useRef(true);
  useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false;};},[]);
  const simulated = /^SIMULATED_/i.test(name);
  const saved = packets.find(p=>p.wire_b64===wire && p.from_callsign===message.sender);
  async function verify() {
    if (busy) return;
    dialog.current?.showModal();
    if (decoded) return;
    setBusy(true);setError("");
    try {
      if (size>96*1024) throw Error("This file exceeds the WX2 size limit.");
      const response = await fetch(fileUrl(message.id,index),{headers:{"X-Signal-Lab":"network"},cache:"no-store"});
      if (!response.ok) throw Error("Could not read the attached file.");
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength!==size) throw Error("Attachment length mismatch.");
      const frame = attachmentWire(bytes);
      const result = await api.decodeWxGridV2(frame);
      if (!result.crc_ok) throw Error("WX2 checksum mismatch.");
      setWire(frame);setDecoded(result);
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  async function show() {
    if (busy || !decoded || !wire) return;
    setBusy(true);setError("");
    try {
      const id = saved?.id ?? (await store.save(api.ingestWxPacket({
        wire_b64:wire, origin:simulated?"simulation":"import", from_callsign:message.sender,
        station_name:"Fireball · "+message.sender, mode:"Fireball Network",
      }))).packet.id;
      if (mounted.current && dialog.current?.open) {dialog.current.close();open(id);}
    } catch (e) { setError(errorText(e)); }
    finally {setBusy(false);}
  }
  return <>
    <button type="button" className="fn-wx-open" aria-label={"Verify weather "+name} disabled={busy}
      onClick={()=>void verify()}><CloudSun size={15}/>Verify WX2</button>
    {createPortal(<dialog className="fn-dialog fn-wx" ref={dialog} aria-label="WX2 attachment">
      <header><h2>Weather · {message.sender}</h2>
        <button type="button" aria-label="Close weather" onClick={()=>dialog.current?.close()}><X size={17}/></button></header>
      <div className="fn-scroll"><fieldset>
        {busy && <p role="status">{decoded?"Saving packet…":"Checking frame and CRC…"}</p>}
        {error && <p role="alert" className="fn-warning">{error}</p>}
        {decoded && <>
          <section>
            <h3><ShieldCheck size={16}/> CRC OK · {decoded.crc32_hex}</h3>
            <strong>{simulated && "Simulated · "}{decoded.qth.grid || "Unknown grid"} · {decoded.qth.icao} {decoded.qth.timestamp ? formatUtc(decoded.qth.timestamp*1000) : "Time unknown"}</strong>
            <div>{weatherConditions(decoded,units)}</div>
            <p>{formatBytes(decoded.wire_bytes)} · {decoded.forecast_48h.length} forecast points
              {decoded.synoptic ? " · "+decoded.synoptic.ny+" × "+decoded.synoptic.nx+" grid" : ""}</p>
          </section>
          {standalone ? <p>Check the sender, location and time. For a map, save the attachment and open it in Skywave’s weather workstation.</p> : <>
            <p>The checksum verifies the bytes. Check the sender, location and time. This will open a saved packet view and keep your Home location.</p>
            <button type="button" className="fn-primary" disabled={busy} onClick={()=>void show()}>
              {saved?"Open in Weather":"Save to WX2 inbox and open in Weather"}</button>
          </>}
        </>}
      </fieldset></div>
    </dialog>,document.querySelector(".app-shell") ?? document.body)}
  </>;
}
