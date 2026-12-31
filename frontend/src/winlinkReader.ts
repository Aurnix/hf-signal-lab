// Winlink Data Flow and Data Packaging, p. 3, and wl2k-go/fbb/message.go.
// This reads an assembled message. It never parses the compressed radio transport.
export const maxMessageBytes = 8 * 1024 * 1024;
const maxHeader = 64 * 1024;
const maxBody = 1024 * 1024;
const crlf = (bytes: Uint8Array, i: number) => bytes[i] === 13 && bytes[i+1] === 10;

function decode(bytes: Uint8Array, charset?: string) {
  // RMS commonly emits Latin-1 without a charset. Prefer intact UTF-8 when unspecified.
  if (!charset) {
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { charset = "windows-1252"; }
  }
  try { return new TextDecoder(charset).decode(bytes); }
  catch { throw Error("Unsupported message character set."); }
}

function wordDecode(value: string) {
  // Some clients use RFC 2047 for a subject or filename. Leave unknown words literal.
  return value.replace(/\?=[ \t]+(?==\?)/g, "?=").replace(/=\?([^?\s]+)\?([bq])\?([^?]*)\?=/gi,
    (literal, charset: string, mode: string, encoded: string) => {
      try {
        const binary = mode.toLowerCase() === "b" ? atob(encoded)
          : encoded.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_, v) => String.fromCharCode(parseInt(v, 16)));
        return decode(Uint8Array.from(binary, c => c.charCodeAt(0)), charset);
      } catch { return literal; }
    }).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "�");
}

function lengthOf(value: string) {
  if (!/^\d+$/.test(value) || Number(value) > maxMessageBytes) throw Error("Invalid or oversized section length.");
  return Number(value);
}

function gribDownload(name: string, bytes: Uint8Array) {
  const ext = /\.(grb2?|grib2?)$/i.exec(name);
  if (!ext || bytes.length < 8 || bytes[0] !== 71 || bytes[1] !== 82 || bytes[2] !== 73 || bytes[3] !== 66) return null;
  // Use a fresh basename for the download. Never use the sender's path or control characters.
  const stem = name.slice(0, ext.index).replace(/[^a-z0-9_-]+/gi, "-").slice(0, 72);
  return "winlink-" + (stem || "forecast") + "." + ext[1].toLowerCase();
}

export function parseB2(bytes: Uint8Array) {
  if (bytes.length > maxMessageBytes) throw Error("Message exceeds the 8 MiB reader limit.");
  let start = 0;
  while (start < maxHeader && crlf(bytes, start)) start += 2;
  let cursor = start;
  while (cursor < Math.min(maxHeader, bytes.length) && !(crlf(bytes, cursor) && crlf(bytes, cursor+2))) cursor++;
  if (cursor >= maxHeader || cursor >= bytes.length) {
    throw Error("No B2 header found. Choose an uncompressed message with CRLF line endings.");
  }

  const header = decode(bytes.subarray(start, cursor)).replace(/\r\n[ \t]+/g, " ");
  const fields = new Map<string, string[]>();
  for (const line of header.split("\r\n")) {
    const match = /^([A-Za-z0-9-]+):[ \t]*([^\r\n\0]*)$/.exec(line);
    if (!match) throw Error("Malformed B2 header.");
    const key = match[1].toLowerCase();
    if (!fields.has(key)) fields.set(key, []);
    fields.get(key)!.push(match[2].trim());
  }
  const all = (key: string) => fields.get(key) ?? [];
  const label = (key: string) => all(key).map(wordDecode).join(", ");
  if (all("body").length !== 1) throw Error("Expected exactly one Body byte count.");
  if (!label("mid") || !label("from")) throw Error("Message has no Winlink ID or sender.");
  if (all("file").length > 64) throw Error("More than 64 attachments.");
  const bodyLength = lengthOf(all("body")[0]);
  if (bodyLength > maxBody) throw Error("Body exceeds the 1 MiB display limit.");
  cursor += 4;
  function section(count: number, more: boolean) {
    if (cursor + count > bytes.length) throw Error("Message is shorter than the declared byte count.");
    const sectionBytes = bytes.subarray(cursor, cursor + count);
    cursor += count;
    if (crlf(bytes, cursor)) cursor += 2;
    else if (more || cursor !== bytes.length) throw Error("Section boundary does not match the B2 byte count.");
    return sectionBytes;
  }
  const files = all("file");
  const bodyBytes = section(bodyLength, !!files.length);
  const attachments = files.map((file, i) => {
    const parts = /^(\d+)[ \t]+(.+)$/.exec(file);
    if (!parts) throw Error("Invalid File header. Expected size and filename.");
    const name = wordDecode(parts[2]);
    const data = section(lengthOf(parts[1]), i < files.length - 1);
    return { name, data, download: gribDownload(name, data) };
  });
  if (cursor !== bytes.length) throw Error("Extra data after the last message section.");
  const charset = /\bcharset\s*=\s*["']?([^;\s"']+)/i.exec(label("content-type"))?.[1];
  return {
    id: label("mid"), from: label("from"), to: label("to"), cc: label("cc"),
    subject: label("subject"), date: label("date"), body: decode(bodyBytes, charset),
    bodyLength, attachments,
  };
}
