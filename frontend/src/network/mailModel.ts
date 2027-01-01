import { nextPrompt } from "../mailTools.ts";
import type { Contact, Content, Draft, Message, Station, StationActions, Upload } from "./types.ts";

export const folders = ["Inbox", "Starred", "Drafts", "Outbox", "Sent", "Archive", "Trash"] as const;
export type Folder = typeof folders[number];
export const filters = ["All", "Unread", "Starred", "Has files", "High priority", "Needs attention"] as const;
export type Filter = typeof filters[number];
export type Letter = Message | Draft;
export const isDraft = (row: Letter): row is Draft => "version" in row;
export const when = (row: Letter) => isDraft(row) ? row.updated : row.created;
export const peer = (row: Letter, me: string) => isDraft(row) || row.sender === me ? row.to || "" : row.sender;
export const fileSize = (file: Upload) => file.data.length * 3 / 4 - (file.data.match(/=*$/)?.[0].length ?? 0);
export const bytes = (text: string) => new TextEncoder().encode(text).length;
export const label = (contacts: Contact[], call: string) => contacts.find(c => c.call === call)?.name || call;
export const isUnread = (row: Letter) => !isDraft(row) && !row.read;
export const needsAttention = (row: Letter) => !isDraft(row) && (row.status === "failed" || row.status === "expired");
export const statusNames = {
  received: "Received", queued: "Queued", forwarded: "Awaiting receipt", delivered: "Delivered",
  failed: "Failed", expired: "Expired", published: "Published",
};

export function folderFor(row: Letter): Folder {
  if (isDraft(row)) return "Drafts";
  if (row.trashed) return "Trash";
  if (row.archived) return "Archive";
  if (row.status === "received") return "Inbox";
  if (row.status === "forwarded" || row.status === "delivered") return "Sent";
  return "Outbox";
}

export function groupMail(station: Station) {
  const groups: Record<Folder, Letter[]> = {
    Inbox: [], Starred: [], Drafts: [], Outbox: [], Sent: [], Archive: [], Trash: [],
  };
  for (const row of [...station.messages, ...station.drafts]) {
    if (row.kind !== "mail") continue;
    groups[folderFor(row)].push(row);
    if (!isDraft(row) && row.starred && !row.trashed) groups.Starred.push(row);
  }
  for (const group of Object.values(groups)) group.sort((a, b) => when(b) - when(a));
  return groups;
}

export function filterMail(rows: Letter[], query: string, filter: Filter, station: Station) {
  const terms = query.toLowerCase().trim().split(/\s+/);
  return rows.filter(row => {
    if (filter === "Unread" && !isUnread(row)) return false;
    if (filter === "Starred" && (isDraft(row) || !row.starred)) return false;
    if (filter === "Has files" && !row.files?.length) return false;
    if (filter === "High priority" && row.priority !== 2) return false;
    if (filter === "Needs attention" && !needsAttention(row)) return false;
    if (!terms[0]) return true;
    const call = peer(row, station.callsign);
    const text = [call, label(station.contacts, call), row.subject, row.body, ...(row.files ?? []).map(f => f.name)]
      .join("\n").toLowerCase();
    return terms.every(term => text.includes(term));
  });
}

// Traverse both directions so missing roots and cycles cannot lose replies.
// A forged parent ID must not pull another correspondent into the conversation.
export function conversation(selected: Message, station: Station) {
  const call = peer(selected, station.callsign);
  const rows = station.messages.filter(m => m.kind === "mail" && m.trashed === selected.trashed &&
    peer(m, station.callsign) === call);
  const edges = new Map<string, string[]>();
  for (const m of rows) {
    if (!m.parent) continue;
    for (const [a,b] of [[m.id, m.parent], [m.parent, m.id]]) {
      if (!edges.has(a)) edges.set(a, []);
      edges.get(a)!.push(b);
    }
  }
  const ids = new Set([selected.id]);
  for (const id of ids) for (const neighbor of edges.get(id) ?? []) ids.add(neighbor);
  return rows.filter(m => ids.has(m.id) && m.id !== selected.id).sort((a,b) => b.created - a.created);
}

export function newMail(input: Partial<Content> = {}): Content {
  return { kind: "mail", to: "", subject: "", body: "", priority: 1, files: [], ...input };
}

// Releasing the old editor's busy flag can render it again before React has
// cleared the parent request. Claim each request once, after a successful save.
type MailRequest = Pick<StationActions, "target" | "stagedMail">;
export function composeRequests() {
  let opened: MailRequest | undefined;
  const same = (a: MailRequest, b?: MailRequest) => a.target === b?.target && a.stagedMail === b.stagedMail;
  function pending(request: MailRequest) {
    if (!request.target) opened = undefined;
    return !!request.target && !same(request, opened);
  }
  function take(request: MailRequest, current: MailRequest) {
    if (!same(request, current) || !pending(request)) return;
    const { target, stagedMail } = request;
    opened = { target, stagedMail };
    return newMail(target === ":compose" ? stagedMail : { to: target });
  }
  return { pending, take };
}

// Before first-run station setup there is no owner yet. Claim that request
// once, before opening an editor, even if that profile has a draft conflict.
export type StagedMail = ReadonlyMap<string, Content>;
export function bindMailProfile(pending: StagedMail, profile: string): StagedMail {
  const first = pending.get("");
  if (!profile || !first) return pending;
  const next = new Map(pending);
  next.delete("");
  return next.set(profile, first);
}

export function finishStagedMail(pending: StagedMail, profile: string, handled: Content | null): StagedMail {
  // A slow flush must not clear a newer request or another station's mail.
  if (!handled || pending.get(profile) !== handled) return pending;
  const next = new Map(pending);
  next.delete(profile);
  return next;
}

export function openDraft({ id: _id, version: _version, updated: _time, ...content }: Draft) {
  return newMail(content);
}

// Compare the actual mail fields. Two identically named files of the same
// size can contain different data, and omitted delivery options use defaults.
export function draftDifferences(local: Content, other: Content) {
  const changed: string[] = [];
  const files = local.files ?? [], saved = other.files ?? [];
  if ((local.to ?? "") !== (other.to ?? "")) changed.push("recipient");
  if ((local.subject ?? "") !== (other.subject ?? "")) changed.push("subject");
  if (local.body !== other.body) changed.push("body");
  if ((local.priority ?? 1) !== (other.priority ?? 1)) changed.push("priority");
  if ((local.ttl_days ?? 14) !== (other.ttl_days ?? 14)) changed.push("expiry");
  if ((local.hop_limit ?? 5) !== (other.hop_limit ?? 5)) changed.push("hop limit");
  if (local.kind !== other.kind || (local.parent ?? "") !== (other.parent ?? "") ||
      (local.topic ?? "") !== (other.topic ?? "")) changed.push("conversation");
  if (files.length !== saved.length || files.some((f, i) => f.name !== saved[i].name || f.data !== saved[i].data))
    changed.push("attachments");
  return changed;
}

export function isDraftSaveKey(event: {
  key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; isComposing: boolean;
}) {
  return event.key.toLowerCase() === "s" && (event.ctrlKey || event.metaKey) &&
    !event.altKey && !event.shiftKey && !event.isComposing;
}

export function respond(row: Message, me: string, forward: boolean): Content {
  const subject = row.subject.trim() || "(No subject)";
  // Preserve the original, even when adding a prefix would exceed draft limits.
  const prefix = forward ? (/^fw(?:d)?:/i.test(subject) ? "" : "Fwd: ") : (/^re:/i.test(subject) ? "" : "Re: ");
  const title = bytes(prefix + subject) <= 180 ? prefix + subject : subject;
  const quoted = "\n\n--- Forwarded from " + row.sender + " · " + dateLabel(row.created, true) + " ---\n" + row.body;
  return forward ? newMail({
    subject: title, body: bytes(quoted) <= 32768 ? quoted : row.body,
  }) : newMail({
    to: peer(row, me), parent: row.id, subject: title,
  });
}

export function dateLabel(seconds: number, full = false) {
  const date = new Date(seconds * 1000);
  if (!Number.isFinite(date.valueOf())) return "Unknown";
  if (full) return date.toISOString().slice(0,16).replace("T", " ") + " UTC";
  if (new Date().toDateString() === date.toDateString())
    return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function fileError(files: Upload[]) {
  if (files.length > 4) return "Attach up to four files.";
  if (files.some(f => !f.name.trim() || [".", ".."].includes(f.name) || bytes(f.name) > 120 ||
      /[\\/:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(f.name)))
    return "Choose filenames up to 120 UTF-8 bytes without slashes or control characters.";
  if (files.reduce((n,f) => n + fileSize(f), 0) > 1048576) return "Attachments must total 1 MiB or less.";
  return "";
}

export function queueError(mail: Content, me: string, validCall: (call: string) => boolean) {
  if (!validCall(mail.to ?? "")) return "Enter one station callsign.";
  if (mail.to === me) return "Choose a station other than your own.";
  if (!mail.subject?.trim()) return "Add a subject.";
  if (bytes(mail.subject) > 180) return "Shorten the subject to 180 UTF-8 bytes.";
  if (!mail.body.trim() && !mail.files?.length) return "Write a message or attach a file.";
  if (nextPrompt(mail.body)) return "Complete the highlighted blanks before queuing.";
  if (bytes(mail.body) > 32768) return "Shorten the body to 32 KiB.";
  return fileError(mail.files ?? []);
}

// Every write uses the last acknowledged version. Debounced edits shrink
// into one pending snapshot, even while the preceding save is in flight.
export function draftSession(id: string, content: Content, save: StationActions["saveDraft"], version = 0) {
  let snapshot = { content, version, dirty: false, saving: false, error: "", busy: false, closed: false, paused: "" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let copying: Promise<Draft> | undefined;
  let sendId = "";
  const listeners = new Set<() => void>();
  // The session outlives the view. Keep failures protected after switching
  // stations or opening Channels, and release the guard as soon as saved.
  const protect = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = true;
  };
  const needsProtection = () => !snapshot.closed && (snapshot.dirty || snapshot.busy);
  const update = (patch: Partial<typeof snapshot>) => {
    const before = needsProtection();
    snapshot = { ...snapshot, ...patch };
    if (before !== needsProtection() && typeof window !== "undefined") {
      if (before) window.removeEventListener("beforeunload", protect);
      else window.addEventListener("beforeunload", protect);
    }
    listeners.forEach(fn => fn());
  };
  const flush = async (): Promise<void> => {
    clearTimeout(timer);
    if (copying) { await copying; return; }
    while (!snapshot.closed && (snapshot.dirty || inFlight)) {
      if (!inFlight) {
        if (snapshot.paused) throw Error(snapshot.paused);
        const current = snapshot.content;
        update({ saving: true, error: "" });
        inFlight = Promise.resolve().then(() => save({ ...current, id, version: snapshot.version }))
          .then(saved => update({ version: saved.version, dirty: current !== snapshot.content }))
          .catch(err => {
            update({ error: err instanceof Error ? err.message : "Draft could not be saved." });
            throw err;
          }).finally(() => { inFlight = undefined; update({ saving: false }); });
      }
      await inFlight;
    }
  };
  const observe = (other?: Draft) => {
    // A successful save refreshes the station before returning its version.
    // Wait for that operation to settle before treating a refresh as external.
    if (snapshot.closed || snapshot.saving || snapshot.busy ||
        (other && (other.id !== id || other.version < snapshot.version))) return;
    if (other && other.version > snapshot.version && !draftDifferences(snapshot.content, other).length) {
      // Our save committed but its response may have been lost.
      clearTimeout(timer);
      update({ version: other.version, dirty: false, paused: "", error: "" });
      return;
    }
    const paused = other && other.version > snapshot.version
      ? "Autosave paused. Review the newer draft or choose Keep both."
      : !other && snapshot.version ? "Autosave paused. Save your edits as a new draft." : "";
    if (paused) clearTimeout(timer);
    if (paused !== snapshot.paused) {
      update({ paused });
      if (!paused && snapshot.dirty) timer = setTimeout(() => { void flush().catch(() => {}); }, 500);
    }
  };
  const close = () => { clearTimeout(timer); update({ closed: true, busy: false }); };
  return {
    id, flush, observe,
    get: () => snapshot,
    hasNewerDraft(other?: Draft) {
      return !!other && other.id === id && !snapshot.saving && other.version > snapshot.version;
    },
    missingFromList(other?: Draft) {
      return !other && snapshot.version > 0 && !snapshot.saving && !snapshot.busy && !snapshot.closed;
    },
    async saveCopy(copyId: string) {
      if (snapshot.closed || snapshot.saving || copying) throw Error("Wait for this draft to finish saving.");
      if (copyId === id) throw Error("Choose a different draft ID for the copy.");
      clearTimeout(timer);
      const current = snapshot.content;
      copying = save({ ...current, id: copyId, version: 0 });
      try {
        const copy = await copying;
        if (current !== snapshot.content) throw Error("Earlier copy saved. Review your latest edits.");
        return copy;
      } finally { copying = undefined; }
    },
    bindSave(next: StationActions["saveDraft"]) { save = next; },
    setBusy(busy: boolean) { update({ busy }); },
    close,
    sendKey: (generate: () => string) => sendId ||= generate(),
    get pendingMessage() { return sendId; },
    recoverQueued(station: Station) {
      // A timed-out send may already have atomically removed its draft.
      // Only the exact outbound ID confirms it. An edit invalidates sendId.
      if (!sendId || snapshot.closed || snapshot.busy || snapshot.dirty || snapshot.saving) return;
      const message = station.messages.find(m => m.id === sendId && m.kind === "mail" &&
        m.sender === station.callsign && m.to === snapshot.content.to);
      if (message) close();
      return message;
    },
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    change(next: Content, latest?: Draft) {
      if (snapshot.closed) return;
      sendId = "";
      update({ content: next, dirty: true, error: "" });
      clearTimeout(timer);
      if (latest) observe(latest);
      if (snapshot.paused || !snapshot.dirty) return;
      timer = setTimeout(() => { void flush().catch(() => {}); }, 500);
    },
  };
}

export type DraftSession = ReturnType<typeof draftSession>;
