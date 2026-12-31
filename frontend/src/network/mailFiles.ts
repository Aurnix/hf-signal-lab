import { expressTemplate, type MessageDraft } from "../winlink.ts";
import { maxMessageBytes, parseB2 } from "../winlinkReader.ts";
import { base64, validCall } from "./shared.ts";
import { bytes, fileError, newMail } from "./mailModel.ts";
import type { Content, Message, StationActions } from "./types.ts";

export interface MailImport { content: Content; warnings: string[] }

// Forward and export only complete, local copies. A read failure leaves the
// original message open instead of silently dropping one of its attachments.
export async function copyMailFiles(source: Message, fileUrl: StationActions["fileUrl"], read = fetch) {
  if (source.files.length > 4 || source.files.reduce((n,f) => n + f.size, 0) > 1048576)
    throw Error("Attachments exceed the station mail limit.");
  const files = await Promise.all(source.files.map(async (file, index) => {
    const url = fileUrl(source.id, index);
    if (!url.startsWith("/api/network/attachment?")) throw Error("Unknown attachment location.");
    const response = await read(url, { cache: "no-store", redirect: "error",
      headers: { "X-Signal-Lab": "network" } });
    if (!response.ok) throw Error("Could not read " + file.name + ". Try again.");
    const data = new Uint8Array(await response.arrayBuffer());
    if (data.length !== file.size) throw Error("Attachment size changed. Try again.");
    return { name: file.name, data: base64(data) };
  }));
  const problem = fileError(files);
  if (problem) throw Error(problem);
  return files;
}

export function reviewImport(draft: MailImport, station: string): MailImport {
  const content = { ...draft.content };
  const warnings = [...draft.warnings];
  const problem = fileError(content.files ?? []);
  if (problem) throw Error(problem);
  if (bytes(content.subject ?? "") > 180 || bytes(content.body) > 32768 ||
      /[\r\n\0]/.test(content.subject ?? "") || content.body.includes("\0"))
    throw Error("Choose plain mail with a subject up to 180 UTF-8 bytes and a body up to 32 KiB.");
  const to = (content.to ?? "").trim();
  const winlink = /^(?:SMTP: *)?([A-Za-z0-9/-]{1,8})@(?:winlink\.org|fireball\.invalid)$/i.exec(to);
  const call = winlink?.[1] ?? to;
  if (validCall(call) && call.toUpperCase() !== station) content.to = call.toUpperCase();
  else {
    if (call) warnings.push("Choose another station. The original recipient cannot be used here.");
    content.to = "";
  }
  return { content, warnings };
}

export function importB2(data: Uint8Array): MailImport {
  const message = parseB2(data);
  const warnings: string[] = [];
  // Keep exactly the reader's existing GRIB signature and filename policy.
  const supported = message.attachments.filter(f => f.download);
  if (supported.length > 4 || supported.reduce((sum,f) => sum + f.data.length, 0) > 1048576)
    throw Error("Use a message with up to four GRIB files totaling 1 MiB or less.");
  const files = message.attachments.flatMap(f => {
    if (!f.download) {
      warnings.push("Skipped unsupported attachment · " + f.name);
      return [];
    }
    return [{ name: f.download, data: base64(f.data) }];
  });
  if (message.cc) warnings.push("Cc addresses were omitted. Choose one recipient.");
  return {
    content: newMail({ to: message.cc ? "" : message.to, subject: message.subject, body: message.body, files }),
    warnings,
  };
}

export async function readMailFile(file: File, station: string, parseEml: (data: string) => Promise<MailImport>) {
  let result: MailImport;
  if (/\.eml$/i.test(file.name)) {
    if (file.size > 2 * 1024 * 1024) throw Error("Choose an .eml file up to 2 MiB.");
    result = await parseEml(base64(new Uint8Array(await file.arrayBuffer())));
  } else if (/\.b2f?$/i.test(file.name)) {
    if (file.size > maxMessageBytes) throw Error("Choose a B2F message up to 8 MiB.");
    result = importB2(new Uint8Array(await file.arrayBuffer()));
  } else if (/\.txt$/i.test(file.name)) {
    if (file.size > 65536) throw Error("Choose a Winlink text template up to 64 KiB.");
    result = { content: newMail(parseMailTemplate(await file.text())), warnings: [] };
  } else throw Error("Choose an .eml, .b2f, .b2 or Winlink .txt file.");
  return reviewImport(result, station);
}

// Only import the literal, single-recipient text format that Skywave exports.
// Never run a Winlink macro or treat a filename in the template as an attachment.
export function parseMailTemplate(source: string): MessageDraft {
  const text = source.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const match = /^Type: Winlink\nTo: ([^\n]+)\nCc:\nSubj: ([^\n]+)\nMsg: ([\s\S]*)$/.exec(text);
  if (!match) throw Error("Choose a plain Winlink .txt template exported by Skywave.");
  const draft = { to: match[1], subject: match[2], body: match[3].replace(/\n$/, "") };
  const result = expressTemplate(draft);
  if (result.error !== null) throw Error(result.error);
  return draft;
}

export function decodeFile(value: string) {
  return Uint8Array.from(atob(value), char => char.charCodeAt(0));
}

export function saveMailFile(name: string, bytes: Uint8Array) {
  // Local, explicit download only. Never interpret content as HTML or a URL.
  const link = document.createElement("a");
  link.download = name.replace(/[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "_")
    .replace(/^\.+|[. ]+$/g, "") || "attachment.bin";
  const url = URL.createObjectURL(new Blob([bytes.slice()], { type: "application/octet-stream" }));
  link.href = url;
  try { link.click(); } finally { window.setTimeout(() => URL.revokeObjectURL(url), 15000); }
}
