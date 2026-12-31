import type { Content, Draft, Message, Station } from "./types.ts";

// Channel text is rendered as React text nodes. Keep the original casing,
// whitespace and punctuation even when a callsign is highlighted.
export function mentionParts(body: string) {
  const result: {text: string; call?: string}[] = [];
  let pos = 0;
  for (const token of body.matchAll(/(?<![\w@.+/-])@([a-z0-9]+(?:[-/][a-z0-9]+)*)\b/gi)) {
    const from = token.index!;
    if (from > pos) result.push({text: body.slice(pos, from)});
    result.push({text: token[0], call: token[1].toUpperCase()});
    pos = from + token[0].length;
  }
  if (pos < body.length) result.push({text: body.slice(pos)});
  return result;
}

export function mentionAt(body: string, cursor: number) {
  const match = /(?:^|\s)@([a-z0-9/-]*)$/i.exec(body.slice(0, cursor));
  if (!match || /[a-z0-9/-]/i.test(body.charAt(cursor))) return null;
  return {start: cursor - match[1].length - 1, end: cursor, prefix: match[1].toUpperCase()};
}

export const slugPattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const reactions = ["👍", "❤️", "👀", "✅", "📡", "🙏"];
export const isDM = (key: string) => key.startsWith("@");
export const label = (key: string) => isDM(key) ? key : "#" + key.split("/")[1];
export const byteLength = (text: string) => new TextEncoder().encode(text).length;

export function uploadSize(data: string) {
  return Math.floor(data.length * .75) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
}

export function targetContent(key: string, parent?: string): Partial<Content> {
  return {...(isDM(key) ? {to:key.slice(1)} : {topic:key}), ...(parent && {parent})};
}

export function draftId(call: string, key: string, parent?: string) {
  return ["chat",call,isDM(key) ? "dm" : "post",isDM(key) ? key.slice(1) : key,parent ?? ""].join(":");
}

export function messageRoom(m: Message, self: string) {
  if (m.kind === "mail" || m.trashed || m.archived) return "";
  if (m.topic) return m.topic;
  if (m.sender === self && m.to) return "@" + m.to;
  return m.to === self ? "@" + m.sender : "";
}

export function roomDrafts(drafts: Draft[]) {
  const map = new Map<string,Set<string>>();
  for (const d of drafts) {
    if (d.kind !== "post" && d.kind !== "dm") continue;
    const key = d.topic || (d.to ? "@"+d.to : "");
    if (!key) continue;
    if (!map.has(key)) map.set(key,new Set());
    map.get(key)!.add(d.parent ?? "");
  }
  return map;
}

export function directory(station: Station) {
  const rooms = new Map<string,Message[]>();
  const unread = new Map<string,string[]>();
  const entries = new Map<string,Message>();
  const reactions = new Map<string,Map<string,Set<string>>>();
  const groups = new Map<string,string[]>();
  const peers = new Set<string>();
  const drafts = roomDrafts(station.drafts);
  for (const {topic,joined} of station.topics) {
    if (!joined) continue;
    const [group] = topic.split("/");
    if (!groups.has(group)) groups.set(group,[]);
    groups.get(group)!.push(topic);
  }
  for (const m of station.messages) {
    const key = messageRoom(m,station.callsign);
    if (!key) continue;
    if (isDM(key)) peers.add(key);
    if (m.status === "received" && !m.read) {
      if (!unread.has(key)) unread.set(key,[]);
      unread.get(key)!.push(m.id);
    }
    if (m.kind === "reaction") continue;
    entries.set(m.id,m);
    if (!rooms.has(key)) rooms.set(key,[]);
    rooms.get(key)!.push(m);
  }
  for (const key of drafts.keys()) if (isDM(key)) peers.add(key);
  for (const m of station.messages) {
    if (m.kind !== "reaction" || !m.parent) continue;
    const target = entries.get(m.parent);
    if (!target || messageRoom(m,station.callsign) !== messageRoom(target,station.callsign)) continue;
    if (!reactions.has(m.parent)) reactions.set(m.parent,new Map());
    const list = reactions.get(m.parent)!;
    if (!list.has(m.body)) list.set(m.body,new Set());
    list.get(m.body)!.add(m.sender);
  }
  return {rooms, entries, unread, groups, peers, drafts, reactions};
}

export type Directory = ReturnType<typeof directory>;

// Delayed packets can arrive before their parent. Keep orphaned replies
// visible and avoid following foreign threads or malformed cycles.
export function threadIndex(messages: Message[]) {
  const byId = new Map(messages.map(m => [m.id,m]));
  const roots = new Map<string,string>();
  const threads = new Map<string,Message[]>();
  for (const m of messages) {
    let item = m;
    const seen = new Set<string>();
    while (!roots.has(item.id) && item.parent && byId.has(item.parent) && !seen.has(item.id)) {
      seen.add(item.id);
      item = byId.get(item.parent)!;
    }
    const root = roots.get(item.id) ?? item.id;
    for (const id of seen) roots.set(id,root);
    roots.set(m.id,root);
    if (!threads.has(root)) threads.set(root,[]);
    threads.get(root)!.push(m);
  }
  // Display the root first even when the message timestamps disagree.
  for (const [id,list] of threads) {
    const pos = list.findIndex(item => item.id === id);
    if (pos > 0) list.unshift(...list.splice(pos,1));
  }
  return {byId,roots,threads};
}

export function searchMessages(list: Message[], query: string, mention: string) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return list.filter(m => {
    if (mention && !mentionParts(m.body).some(part => part.call === mention)) return false;
    const text = [m.sender,m.topic,m.body,...m.files.map(f=>f.name)].join(" ").toLowerCase();
    return terms.every(term => text.includes(term));
  }).reverse();
}

export const statusLabels: Record<Message["status"],string> = {
  received:"Received", delivered:"Delivered", queued:"Queued locally", forwarded:"Awaiting receipt",
  failed:"Failed", published:"Published locally", expired:"Expired",
};

export function channelDelivery(m:Pick<Message,"status"|"handoff">) {
  const ack=m.handoff;
  if (ack && m.status==="published") return ack.count===1
    ? "Confirmed by "+ack.peer : ack.count+" peers confirmed";
  if (ack && m.status==="forwarded") return "Handed to "+ack.peer;
  return statusLabels[m.status];
}

export function utcStamp(timestamp: number) {
  return new Date(timestamp*1000).toISOString().slice(0,16).replace("T"," ")+" UTC";
}
