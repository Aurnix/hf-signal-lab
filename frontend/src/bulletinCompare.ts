import { normalizeText, type SectionPin } from "./bulletinHistory.ts";

type Section = SectionPin & { body: string; repeated: boolean };
export type Change = {
  id: string;
  title: string;
  kind: "Revised" | "Section added" | "Section removed" | "Heading changed" | "Repeated heading";
  before: string;
  after: string;
  otherId?: string;
};

const zoneLine = /^([A-Z]{2}[CZ]\d{3}(?:[>-](?:[A-Z]{2}[CZ])?\d{3})*)-\d{6}-$/;
// Skip only complete timestamp lines. A correction or advisory following a
// timestamp is real text and must remain visible in the comparison.
const issueLine = /^(?:[A-Z]{4}\d{2}\s+[A-Z]{4}\s+\d{6}|:Issued:\s+\d{4}\s+[A-Z]{3}\s+\d{1,2}\s+\d{4}\s+UTC|\d{3,4}\s+(?:(?:AM|PM)\s+)?[A-Z]{2,4}\s+(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+[A-Z]{3}\s+\d{1,2}\s+\d{4})$/i;

// Only infer a heading from an explicit marker. Unknown formats stay readable
// as one text block. Never turn a wind change into an inferred weather verdict.
function heading(line: string) {
  return /^\.([A-Z][A-Z &/-]{2,55})\.$/.exec(line)?.[1] ??
    /^([A-Z]\. NOAA .{3,110})$/.exec(line)?.[1] ??
    /^([A-Za-z][^:]{0,85}):$/.exec(line)?.[1] ??
    /^\[([^\]]{1,85})\]$/.exec(line)?.[1];
}

function parse(text: string) {
  const lines = text.split(/\r\n?|\n/).map(s => s.trim());
  const sections = new Map<string, Section>();
  const stamps: string[] = [];
  let id = "text", title = "Bulletin text", block: string[] = [];
  function finish() {
    const body = normalizeText(block.join(" "));
    block = [];
    if (!body && (id === "text" || id === "footer")) return;
    const existing = sections.get(id);
    if (existing) {
      existing.repeated = true;
      existing.body += " / " + title + " " + body;
    } else {
      sections.set(id, { id, title, body, repeated: false });
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (line === "$$") {
      finish();
      id = "footer";
      title = "Closing text";
      continue;
    }
    const zone = zoneLine.exec(line);
    if (zone) {
      finish();
      id = "zone:" + zone[1];
      stamps.push(line);
      // Offshore products put a possibly wrapped place name between the
      // zone code and its time stamp. Do not consume forecast prose.
      const names: string[] = [];
      let j = i + 1;
      while (j < lines.length && j <= i + 4 && lines[j] && !/^[.$]/.test(lines[j])
          && !issueLine.test(lines[j]) && !zoneLine.test(lines[j])) {
        names.push(lines[j++]);
        if (names.at(-1)?.endsWith("-")) break;
      }
      const name = normalizeText(names.join(" "));
      const hasName = names.length && (name.endsWith("-") || issueLine.test(lines[j] ?? ""));
      title = zone[1] + (hasName ? " · " + name.replace(/-$/, "") : "");
      if (hasName) i = j - 1;
      continue;
    }
    if (issueLine.test(line)) {
      stamps.push(line);
      continue;
    }
    const label = heading(line);
    if (label) {
      finish();
      title = normalizeText(label);
      id = "section:" + title.toUpperCase();
    } else {
      block.push(line);
    }
  }
  finish();
  return { sections, stamps: stamps.join(" ") };
}

// Trim unchanged ends and align the remaining sentences. Bound the work for
// very long or entirely replaced notices, which can always be read in full.
function changedPassages(before: string, after: string) {
  const phrases = (s: string) => s ? s.split(/(?<=[^.!?][.!?])\s+|\s+(?=\.[A-Z][A-Z ]{1,25}\.\.\.|\d{2}-\d{2}UT\b)/) : [];
  const a = phrases(before), b = phrases(after);
  let i = 0, j = 0, endA = a.length, endB = b.length;
  while (i < endA && j < endB && a[i] === b[j]) { i++; j++; }
  while (endA > i && endB > j && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const span = (x: number, y: number) => ({
    before: a.slice(i, x).join(" "), after: b.slice(j, y).join(" "),
  });
  if (i === endA && j === endB) return [];
  if (!a.length || !b.length || (endA - i + 1) * (endB - j + 1) > 65_536) return [span(endA, endB)];
  const lengths = Array.from({ length: endA - i + 1 }, () => new Uint16Array(endB - j + 1));
  const startA = i, startB = j;
  const at = (x: number, y: number) => lengths[x - startA][y - startB];
  for (let x = endA - 1; x >= i; x--) {
    for (let y = endB - 1; y >= j; y--) {
      lengths[x - i][y - j] = a[x] === b[y] ? 1 + at(x + 1, y + 1)
        : Math.max(at(x + 1, y), at(x, y + 1));
    }
  }
  const changes: { before: string; after: string }[] = [];
  function emit(x: number, y: number) {
    if (x - i === y - j) {
      for (let n = 0; n < x - i; n++) changes.push({ before: a[i+n], after: b[j+n] });
    } else changes.push(span(x, y));
  }
  while (i < endA || j < endB) {
    let x = i, y = j;
    while (x < endA && y < endB && a[x] !== b[y]) {
      if (at(x + 1, y) >= at(x, y + 1)) x++;
      else y++;
    }
    if (x === endA || y === endB) {
      emit(endA, endB);
      break;
    }
    emit(x, y);
    i = x + 1;
    j = y + 1;
  }
  return changes;
}

// Keep both original strings intact, marking just the differing word range.
export function wordChange(value: string, opposite: string) {
  const a = value.split(" "), b = opposite.split(" ");
  let first = 0, end = a.length;
  while (first < end && a[first] === b[first]) first++;
  while (end > first && b.length - (a.length - end) > first && a[end-1] === b[b.length - 1 - (a.length - end)]) end--;
  return { start: a.slice(0, first).join(" "), changed: a.slice(first, end).join(" "), end: a.slice(end).join(" ") };
}

export function compareBulletins(before: string | undefined, after: string) {
  const left = parse(before ?? ""), right = parse(after);
  const all = new Map([...right.sections, ...left.sections]);
  const sections = Array.from(all.keys(), id => {
    const item = right.sections.get(id) ?? left.sections.get(id)!;
    return { id, title: item.title, missing: !right.sections.has(id) };
  });
  const changes: Change[] = [];
  const result = { sections, changes, metadataChanged: !!before && left.stamps !== right.stamps };
  if (!before || normalizeText(before) === normalizeText(after)) return result;
  const removed = [...left.sections.values()].filter(s => !right.sections.has(s.id));
  const added = [...right.sections.values()].filter(s => !left.sections.has(s.id));
  const paired = new Set<string>();
  for (const { id, title } of sections) {
    const prev = left.sections.get(id), next = right.sections.get(id);
    if (!next || !prev) {
      if (paired.has(id)) continue;
      // Match a renamed free-text heading only if both sides are unique.
      const matches = next && next.body && !next.repeated && !id.startsWith("zone:")
        ? removed.filter(s => !s.repeated && !s.id.startsWith("zone:") && s.body === next.body) : [];
      if (next && matches.length === 1 && added.filter(s => s.body === next.body).length === 1) {
        paired.add(matches[0].id);
        changes.push({ id, title, otherId: matches[0].id, kind: "Heading changed", before: matches[0].title, after: title });
      } else {
        changes.push({ id, title, kind: next ? "Section added" : "Section removed",
          before: prev?.body ?? "", after: next?.body ?? "" });
      }
      continue;
    }
    if (prev.title !== next.title) {
      changes.push({ id, title, kind: "Heading changed", before: prev.title, after: title });
    }
    if (prev.body === next.body) continue;
    if (prev.repeated || next.repeated) {
      changes.push({ id, title, kind: "Repeated heading", before: prev.body, after: next.body });
    } else {
      for (const delta of changedPassages(prev.body, next.body)) {
        changes.push({ id, title, kind: "Revised", ...delta });
      }
    }
  }
  return result;
}
