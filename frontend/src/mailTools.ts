import { oneRecipient, type MessageDraft } from "./winlink.ts";
import { maxMessageBytes, parseB2 } from "./winlinkReader.ts";

export const starters = [
  { name: "Check-in", subject: "Station check-in", fields: ["Time UTC", "Location", "Status", "Next contact"] },
  { name: "Weather", subject: "Weather observation", fields: ["Time UTC", "Location", "Wind", "Visibility", "Conditions"] },
  { name: "Supplies", subject: "Supply request", fields: ["Location", "Items and quantities", "Needed by", "Contact"] },
];

export function startMessage(draft: MessageDraft, starter: typeof starters[number]): MessageDraft {
  if (draft.body) return draft;
  return {
    ...draft, subject: draft.subject || starter.subject,
    body: starter.fields.map(field => field + ": [fill in]").join("\n"),
  };
}

export function nextPrompt(body: string) {
  const placeholder = "[fill in]";
  for (const match of body.matchAll(/^([^:\r\n]+): \[fill in\]/gm)) {
    if (!starters.some(starter => starter.fields.includes(match[1]))) continue;
    const start = match.index + match[1].length + 2;
    return { start, end: start + placeholder.length };
  }
  return null;
}

// Substitute punctuation only on request. Never transliterate a recipient,
// remove unsupported letters or attempt to bypass Express template checks.
export function plainPunctuation(draft: MessageDraft): MessageDraft {
  const replace = (s: string) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .replace(/[–—‒‑]/g, "-").replace(/…/g, "...").replace(/[\t\u00a0\u202f]/g, " ");
  return { to: draft.to, subject: replace(draft.subject), body: replace(draft.body) };
}

type Message = ReturnType<typeof parseB2>;

export function replyDraft(message: Pick<Message, "from" | "subject">): MessageDraft {
  // A single unambiguous SMTP address or bare callsign can seed the editor.
  // Never guess from display names, lists or the original To/Cc headers.
  const sender = message.from;
  const address = /^smtp: *([^\s]+@[^\s]+)$/i.exec(sender)?.[1] ?? sender;
  const to = /^[\x20-\x7e]+$/.test(sender) && oneRecipient(address) ? address : "";
  const subject = message.subject.trim().replace(/^(?:re:\s*)+/i, "");
  return { to, subject: "Re: " + (subject || "(No subject)"), body: "" };
}

export function replyExcerpt(body: string) {
  // Prefix every line, including lines that look like Express commands.
  // The final draft still passes through the ordinary export validator.
  const lines = body.replace(/\r\n?/g, "\n").trim().split("\n", 7);
  const first = lines.slice(0, 6).join("\n");
  if (!first) return "";
  const clipped = first.length > 480 || lines.length > 6;
  const excerpt = first.slice(0, 480).replace(/[\ud800-\udbff]$/, "");
  return excerpt.split("\n").map(line => "| " + line).join("\n") + (clipped ? "\n| [...]" : "");
}

export const maxFiles = 24;
export const maxTotalBytes = 24 * 1024 * 1024;
export interface LocalMessage {
  name: string;
  size: number;
  message: Message;
}

export async function readMessages(
  files: readonly Pick<File, "name" | "size" | "arrayBuffer">[],
  existing: LocalMessage[],
  cancelled: () => boolean,
) {
  const added: LocalMessage[] = [];
  const errors: string[] = [];
  let bytes = existing.reduce((total, file) => total + file.size, 0);
  for (let i = 0; i < files.length; i++) {
    if (cancelled()) return null;
    if (i >= maxFiles || existing.length + added.length >= maxFiles) {
      errors.push("Reader limit reached. Skipped " + (files.length - i) + " file(s).");
      break;
    }
    const file = files[i];
    try {
      if (file.size > maxMessageBytes) throw Error("Choose a message up to 8 MiB.");
      if (bytes + file.size > maxTotalBytes) throw Error("The reader holds up to 24 MiB total.");
      const data = await file.arrayBuffer();
      if (cancelled()) return null;
      const message = parseB2(new Uint8Array(data));
      added.push({ name: file.name, size: file.size, message });
      bytes += file.size;
    } catch (err) {
      errors.push(file.name + " · " + (err instanceof Error ? err.message : "Could not read this file."));
    }
  }
  return cancelled() ? null : { added, errors };
}

export type MailFilter = "all" | "attachments" | "grib" | "drafts";

export function matchesMail(file: LocalMessage, query: string, filter: Exclude<MailFilter, "drafts">) {
  const m = file.message;
  if (filter === "attachments" && !m.attachments.length) return false;
  if (filter === "grib" && !m.attachments.some(a => a.download)) return false;
  const term = query.trim().toLowerCase();
  return !term || [file.name, m.from, m.subject, m.to, m.cc, m.id, m.date, ...m.attachments.map(a => a.name), m.body]
    .some(value => value.toLowerCase().includes(term));
}
