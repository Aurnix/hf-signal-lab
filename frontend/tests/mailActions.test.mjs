import assert from "node:assert/strict";
import test from "node:test";
import { mailActions, mailTime } from "../src/network/mailActions.ts";
import { filterMail, groupMail, newMail } from "../src/network/mailModel.ts";

const incoming = { ...newMail({ subject: "Ridge report", to: "FIELD1" }), sender: "FIELD2",
  id: "a", status: "received", read: false, created: 120 };
const outgoing = { ...incoming, sender: "FIELD1", to: "FIELD2", id: "b", status: "queued", read: true };
const draft = { ...newMail({ subject: "Morning net" }), id: "d", version: 2, updated: 100 };
const station = { callsign: "FIELD1", contacts: [], messages: [
  incoming, outgoing, { ...incoming, id: "recent", created: 300 }, { ...incoming, id: "read", created: 400, read: true },
  { ...outgoing, id: "issue", status: "expired" }, { ...outgoing, id: "failed", status: "failed", created: 250 },
], drafts: [draft, { ...draft, id: "saved", updated: 200, subject: "Evening net" }] };

test("Inbox previews the latest unread, then delivery issues, drafts and queued mail without opening any", () => {
  const groups = groupMail(station);
  const before = structuredClone(groups);
  const actions = mailActions(groups, "Inbox", groups.Inbox, false);
  assert.deepEqual(actions.map(a => [a.kind, a.folder, a.row.id, a.count]), [
    ["unread", "Inbox", "recent", 2], ["issue", "Outbox", "failed", 2],
    ["draft", "Drafts", "saved", 2], ["queued", "Outbox", "b", 1],
  ]);
  assert.deepEqual(groups, before);
});

test("a new station has no suggested messages, even if it has Channel activity", () => {
  const groups = groupMail({ messages: [{ ...incoming, kind: "dm" }], drafts: [{ ...draft, kind: "post" }] });
  assert.deepEqual(mailActions(groups, "Inbox", groups.Inbox, false), []);
});

test("empty Inbox can resume drafts and open queued mail, including when there are no unread messages", () => {
  const groups = groupMail({ messages: [outgoing], drafts: [draft] });
  assert.deepEqual(mailActions(groups, "Inbox", [], false).map(a => a.kind), ["draft", "queued"]);
  assert.deepEqual(mailActions(groups, "Outbox", groups.Outbox, false).map(a => a.kind), ["queued"]);
  assert.deepEqual(mailActions(groups, "Archive", [], false), []);
});

test("search and filters stay within the visible rows and never suggest another folder", () => {
  const groups = groupMail(station);
  const find = (folder, query, filter) =>
    mailActions(groups, folder, filterMail(groups[folder], query, filter, station), true);
  assert.deepEqual(find("Inbox", "", "Unread").map(a => a.kind), ["unread"]);
  assert.deepEqual(find("Drafts", "Morning", "All").map(a => a.row.id), ["d"]);
  assert.deepEqual(find("Outbox", "", "Needs attention").map(a => a.kind), ["issue"]);
  assert.deepEqual(find("Inbox", "missing", "All"), []);
});

test("archived, trashed and handed-off mail cannot become pending Inbox actions", () => {
  const groups = groupMail({ messages: [
    { ...incoming, archived: true }, { ...outgoing, trashed: true },
    { ...outgoing, id: "forwarded", status: "forwarded" }, { ...incoming, id: "read", read: true },
  ], drafts: [] });
  const [only] = mailActions(groups, "Inbox", groups.Inbox, false);
  assert.deepEqual([only.kind, only.row.id], ["open", "read"]);
  assert.deepEqual(mailActions(groups, "Trash", groups.Trash, false).map(a => a.kind), ["open"]);
});

test("compact mail times follow UTC at midnight, across years and for the full accessible label", () => {
  const now = new Date("2027-01-02T00:01:00Z");
  const stamp = iso => mailTime(Date.parse(iso) / 1000, now);
  assert.deepEqual(stamp("2027-01-01T19:00:15-05:00"), {
    short: "00:00Z", full: "2027-01-02 00:00 UTC", iso: "2027-01-02T00:00:15.000Z",
  });
  assert.equal(stamp("2027-01-01T23:59:59Z").short, "01-01 · 23:59Z");
  assert.equal(stamp("2026-12-31T23:59:59Z").short, "2026-12-31 · 23:59Z");
  assert.deepEqual(mailTime(NaN, now), { short: "Unknown", full: "Unknown", iso: undefined });
});
