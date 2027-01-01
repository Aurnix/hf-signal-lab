import { dateLabel, isDraft, isUnread, needsAttention, type Folder, type Letter } from "./mailModel.ts";

export interface MailAction {
  kind: "unread" | "draft" | "issue" | "queued" | "open";
  folder: Folder;
  row: Letter;
  count: number;
}

// Folder rows are already newest first. Only the unfiltered Inbox can point
// to work in other folders. Viewing the summary never opens or marks mail.
export function mailActions(groups: Record<Folder, Letter[]>, folder: Folder, rows: Letter[], filtered: boolean) {
  const actions: MailAction[] = [];
  const add = (kind: MailAction["kind"], source: Folder, matches: Letter[]) => {
    if (matches.length) actions.push({kind, folder: source, row: matches[0], count: matches.length});
  };
  const overview = folder === "Inbox" && !filtered;
  if (folder === "Inbox") add("unread", folder, rows.filter(isUnread));
  const outbox = overview ? groups.Outbox : folder === "Outbox" ? rows : [];
  add("issue", "Outbox", outbox.filter(needsAttention));
  if (overview || folder === "Drafts") add("draft", "Drafts", overview ? groups.Drafts : rows);
  add("queued", "Outbox", outbox.filter(row => !isDraft(row) && row.status === "queued"));
  if (!actions.length) add("open", folder, rows);
  return actions;
}

// Match the UTC day boundaries used in Channels, including around midnight.
export function mailTime(seconds: number, now = new Date()) {
  const full = dateLabel(seconds, true);
  if (full === "Unknown") return { full, short: full, iso: undefined };
  const iso = new Date(seconds * 1000).toISOString();
  const today = now.toISOString().slice(0, 10);
  const date = iso.slice(0, 10);
  const prefix = date === today ? "" : (date.slice(0, 4) === today.slice(0, 4) ? date.slice(5) : date) + " · ";
  return {full, short: prefix + iso.slice(11, 16) + "Z", iso};
}
