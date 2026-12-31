import assert from "node:assert/strict";
import test from "node:test";
import { blankMessage, expressTemplate, saildocsMessage } from "../src/winlink.ts";

const command = "send gfs:28.5N,44.5N,134W,110W|0.5,0.5|0,12,24,48|PRMSL,WIND,TMP";
const draft = { to: "N0CALL-2", subject: "Arrival report", body: "Arrived 1230Z" };

test("Express template is literal ASCII with Windows line endings and a single Saildocs command", () => {
  const result = expressTemplate(saildocsMessage(command), true);
  assert.equal(result.error, null);
  assert.equal(result.text, [
    "Type: Winlink", "To: query@saildocs.com", "Cc:", "Subj: GRIB", "Msg: " + command, "",
  ].join("\r\n"));
  assert.equal(Buffer.byteLength(result.text), result.text.length);
  for (const bad of ["", command + "\nsend gfs:1", command + "\r", "hello"]) {
    assert.equal(expressTemplate(saildocsMessage(bad), true).text, null);
  }
});

test("plain messages preserve paragraphs, normalize line endings and keep recipients independent", () => {
  for (const to of ["N0CALL", "N0CALL-2", "ops+field@example.org", "test.team@example.co.uk"]) {
    const result = expressTemplate({ ...draft, to, body: "A\n\nB\r\nC\rD\n" });
    assert.equal(result.text, "Type: Winlink\r\nTo: " + to + "\r\nCc:\r\nSubj: Arrival report\r\nMsg: A\r\n\r\nB\r\nC\r\nD\r\n");
  }
  assert.equal(expressTemplate(blankMessage).text, null);
});

test("no additional recipients, hidden directives, control characters or tag expansion", () => {
  for (const patch of [
    { to: "N0CALL;X1ABC" }, { to: "N0CALL,X1ABC" }, { to: "X1ABC N0CALL" },
    { to: "X1ABC\nCc: y@example.org" }, { to: "N0CALL\r" }, { to: "SMTP:abc@example.org" },
    { to: "ops@bad..example" }, { to: "foo@bad@x.com" }, { subject: "   " },
    { subject: "Arrival\r\nTo: other@example.org" }, { subject: "Report from <GPS>" },
    { body: "Hi\n   cc: y@example.org" }, { body: "ok\rType: P2P" }, { body: "Hi\nATTACH: file.txt" },
    { body: "<var myname>" }, { body: "Hi\x00" }, { body: "\n " }, { body: "x\u2028Bcc: test" },
  ]) {
    const result = expressTemplate({ ...draft, ...patch });
    assert.equal(result.text, null, JSON.stringify(patch));
    assert.ok(result.error);
  }
});
