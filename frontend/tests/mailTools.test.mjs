import assert from "node:assert/strict";
import test from "node:test";
import {
  matchesMail, maxFiles, maxTotalBytes, nextPrompt, plainPunctuation, readMessages, replyDraft,
  replyExcerpt, starters, startMessage,
} from "../src/mailTools.ts";
import { blankMessage, expressTemplate } from "../src/winlink.ts";
import { maxMessageBytes } from "../src/winlinkReader.ts";

function fixture({ name = "mail.b2f", from = "K1ABC", subject = "Arrival", body = "On site", grib = false } = {}) {
  const header = [
    "Mid: SAME", "From: " + from, "To: N0CALL", "Cc: K9CC", "Subject: " + subject,
    "Date: 2026/01/28 12:30", "Body: " + Buffer.byteLength(body), ...(grib ? ["File: 8 area.grb2"] : []),
  ].join("\r\n");
  return new File([header + "\r\n\r\n" + body + (grib ? "\r\nGRIBdata" : "")], name);
}

const load = (files, existing = []) => readMessages(files, existing, () => false);

test("reader keeps valid messages despite invalid neighbors and repeated IDs", async () => {
  const broken = new File(["broken"], "incomplete.b2f");
  const { added, errors } = await load([fixture(), broken, fixture({ grib: true, body: "Météo" })]);
  assert.equal(added.length, 2);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /incomplete.b2f.*header/i);
  assert.equal(added[0].message.body, "On site");
  assert.equal(added[1].message.body, "Météo");
  assert.equal(added[0].message.id, added[1].message.id);
  assert.notEqual(added[0], added[1]);
  assert.equal(added[1].message.attachments[0].download, "winlink-area.grb2");
});

test("limits are checked before reading files and existing messages stay intact", async () => {
  const existing = (await load([fixture()])).added;
  let reads = 0;
  const sized = size => ({ name: "file", size, arrayBuffer() { reads++; throw Error("unexpected"); } });
  const tooLarge = await load([sized(maxMessageBytes + 1), fixture()], existing);
  assert.equal(tooLarge.added.length, 1);
  assert.match(tooLarge.errors[0], /8 MiB/);
  assert.equal(existing.length, 1);
  const tooMany = await load([sized(1)], Array(maxFiles).fill(existing[0]));
  assert.match(tooMany.errors[0], /limit/);
  const tooBig = await load([sized(1)], [{ ...existing[0], size: maxTotalBytes }]);
  assert.match(tooBig.errors[0], /24 MiB/);
  assert.equal(reads, 0);
});

test("closing a pending batch cancels later files and discards all partial results", async () => {
  let closed = false;
  let reads = 0;
  const late = { name: "pending", size: 0, async arrayBuffer() {
    closed = true;
    reads++;
    return new ArrayBuffer(0);
  } };
  assert.equal(await readMessages([fixture(), late, late], [], () => closed), null);
  assert.equal(reads, 1);
});

test("local search covers message headers, body, original and attachment filenames", async () => {
  const { added: [plain, weather] } = await load([fixture(), fixture({ grib: true })]);
  for (const query of ["  k1ABC  ", "N0call", "K9cc", "same", "2026/01", "arriv", "on SITE", "MAIL.b2f"]) {
    assert.equal(matchesMail(plain, query, "all"), true, query);
  }
  assert.equal(matchesMail(weather, "area.GRB2", "grib"), true);
  assert.equal(matchesMail(weather, "unknown", "attachments"), false);
  assert.equal(matchesMail(plain, "", "attachments"), false);
  weather.message.attachments[0].download = null;
  assert.equal(matchesMail(weather, "", "attachments"), true);
  assert.equal(matchesMail(weather, "", "grib"), false);
});

test("reply seeds only one sender, leaves unsafe addresses empty and never copies body or Cc", async () => {
  const { added: [file] } = await load([fixture({ from: "SMTP:ops@example.org", subject: "RE: Re: Status" })]);
  assert.deepEqual(replyDraft(file.message), { to: "ops@example.org", subject: "Re: Status", body: "" });
  for (const from of ["K1ABC-2", "ops+site@example.org"]) {
    const draft = replyDraft({ from, subject: "" });
    assert.equal(draft.to, from);
    assert.equal(draft.subject, "Re: (No subject)");
  }
  for (const from of ["SMTP:ABC", "K1ABC, K2DEF", "SMTP:a@example.org;K2DEF", "a <b@example.org>",
    "K1ABC\r\nCc: K2DEF", "K1ABC\u202e", "a@@b", "SMTP:a@example.org\n"]) {
    assert.equal(replyDraft({ from, subject: "X" }).to, "", from);
  }
});

test("quoted passages are bounded, visibly prefixed, and still subject to literal export checks", () => {
  const draft = replyDraft({ from: "K1ABC", subject: "Log" });
  draft.body = replyExcerpt("Cc: other@example.org\r\nMsg: reply\rTo: TEST");
  assert.equal(draft.body, "| Cc: other@example.org\n| Msg: reply\n| To: TEST");
  assert.ok(expressTemplate(draft).text);
  assert.equal(expressTemplate({ ...draft, body: replyExcerpt("Hello <var>") }).text, null);
  assert.equal(replyExcerpt("  \r\n "), "");
  assert.equal(replyExcerpt("0\n1\n2\n3\n4\n5\n6"), "| 0\n| 1\n| 2\n| 3\n| 4\n| 5\n| [...]");
  assert.ok(replyExcerpt("a".repeat(479) + "😀".repeat(300)).isWellFormed());
  assert.ok(replyExcerpt("a".repeat(4000)).length < 500);
});

test("starter fields are selectable in sequence and never replace a draft or a subject", () => {
  for (const starter of starters) {
    const source = { ...blankMessage, to: "N0TEST", subject: "Existing" };
    const draft = startMessage(source, starter);
    assert.equal(source.body, "");
    assert.equal(draft.to, "N0TEST");
    assert.equal(draft.subject, "Existing");
    assert.equal(startMessage(blankMessage, starter).subject, starter.subject);
    for (const field of starter.fields) {
      const { start, end } = nextPrompt(draft.body);
      assert.equal(draft.body.slice(start, end), "[fill in]");
      draft.body = draft.body.slice(0, start) + "test " + field + draft.body.slice(end);
    }
    assert.equal(nextPrompt(draft.body), null);
    assert.ok(expressTemplate(draft).text);
    assert.equal(startMessage(draft, starter), draft);
  }
  assert.equal(nextPrompt("| Location: [fill in]"), null);
});

test("optional punctuation cleanup preserves recipients and unsupported text without bypassing validation", () => {
  const source = { to: "A1ABC", subject: "“Sample”", body: "It’s 3–5…\u00a0ok\tUTC" };
  const clean = plainPunctuation(source);
  assert.equal(source.subject, "“Sample”");
  assert.equal(clean.subject, '"Sample"');
  assert.equal(clean.body, "It's 3-5... ok UTC");
  assert.ok(expressTemplate(clean).text);
  assert.equal(plainPunctuation({ ...source, to: "ABC…DEF" }).to, "ABC…DEF");
  for (const body of ["café", "…<command>", "Hi\n\tTo: test"]) {
    assert.equal(expressTemplate(plainPunctuation({ ...source, body })).text, null);
  }
});
