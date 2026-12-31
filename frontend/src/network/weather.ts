import type { HfRxPacketRecord, WxGridV2Decoded } from "../types";
import type { Content } from "./types";
import { base64 } from "./shared.ts";
import { fmtBaro, fmtSpeed, fmtTemp } from "../units.ts";
import type { UnitSystem } from "../types";

export interface WeatherSource {
  title: string;
  wire: string;
  crc: string;
  simulated: boolean;
  from?: string;
}

export function packetSource(packet: HfRxPacketRecord): WeatherSource {
  return {title: "Saved WX2 · " + (packet.qth?.grid || "Grid") + " · " + packet.from_callsign,
    from: packet.from_callsign, crc: packet.crc32_hex, wire: packet.wire_b64, simulated: packet.origin === "simulation"};
}

export function weatherMail(source: WeatherSource): Content {
  const mark = source.simulated ? "SIMULATED " : "";
  const title = mark + source.title;
  return { kind: "mail", body: title + "\nWeather grid and station coordinates attached. CRC-32 " + source.crc + ".",
    subject:title, files:[weatherFile(source)] };
}

export function weatherFile(source: WeatherSource) {
  const crc = source.crc.replace(/[^a-f0-9]/gi,"").slice(-8) || "grid";
  return {name: (source.simulated ? "SIMULATED_" : "") + "WX2_" + crc + ".wx2", data:source.wire};
}

// Accept raw WX2Z bytes and the Base64 text saved by the older packet inbox.
export function attachmentWire(raw: Uint8Array) {
  if (raw.length > 96*1024) throw Error("This file exceeds the WX2 size limit.");
  const magic = (p: Uint8Array) => p[0]===87 && p[1]===88 && p[2]===50 && p[3]===90;
  let bytes = raw;
  if (!magic(raw)) {
    const b64 = new TextDecoder("ascii").decode(raw).replace(/\s/g,"");
    try { bytes = Uint8Array.from(atob(b64), c=>c.charCodeAt(0)); }
    catch { throw Error("Expected a WX2 frame or its Base64 export."); }
  }
  if (!magic(bytes) || bytes.length < 12 || bytes.length !== 12 + bytes[6]*256 + bytes[7])
    throw Error("Incomplete or unexpected WX2 data.");
  return base64(bytes);
}

export function weatherConditions(frame: WxGridV2Decoded, units: UnitSystem) {
  const get = (k:string) => typeof frame.current?.[k] === "number" ? frame.current[k] as number : null;
  return [fmtTemp(null,get("temp_c"),units), fmtBaro(get("baro_hpa"),null,units),
    fmtSpeed(get("wind_kt"),units)].filter(v=>v!=="—").join(" · ");
}
