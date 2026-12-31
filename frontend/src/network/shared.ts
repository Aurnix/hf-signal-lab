import type { Message, Upload } from "./types";

const links = new Map([
  ["local","Local profile"], ["hf","HF simulation"], ["resume","Resumable HF simulation"],
  ["wideband","Wideband simulation"], ["file","Exchange file"], ["courier","Courier node"],
  ["ip","IP node"], ["tnc","TNC"],
]);

export function lastLink(m: Pick<Message,"arrival">, withPeer=false) {
  const route=m.arrival;
  if (!route) return "";
  return (links.get(route.link) ?? "Other link") + (withPeer ? " via "+route.peer : "");
}

export function validCall(value: string) {
  return /^[a-z0-9/-]{1,8}$/i.test(value.trim()) && /[a-z0-9]/i.test(value);
}

export function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
}

export function formatBytes(n: number) {
  if (n < 1024) return n.toLocaleString() + " B";
  return n < 1048576 ? (n / 1024).toFixed(1) + " KiB" : (n / 1048576).toFixed(1) + " MiB";
}

export function base64(bytes: Uint8Array) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 16384) {
    s += String.fromCharCode(...bytes.subarray(i, i + 16384));
  }
  return btoa(s);
}

export async function readUploads(files: File[]): Promise<Upload[]> {
  if (files.length > 4 || files.reduce((n, f) => n + f.size, 0) > 1048576)
    throw new Error("Attach up to four files totaling 1 MiB.");
  for (const f of files) {
    if (!f.name.trim() || f.name === "." || f.name === ".." || /[\\/:\x00-\x1f\x7f]/.test(f.name)
        || new TextEncoder().encode(f.name).length > 120) throw new Error("Choose a shorter, plain file name.");
  }
  return Promise.all(files.map(async f => ({ name: f.name, data: base64(new Uint8Array(await f.arrayBuffer())) })));
}
