import test from "node:test";
import assert from "node:assert/strict";
import { maxMessageBytes, parseB2 } from "../src/winlinkReader.ts";

const header = "Mid: FORECAST01\r\nDate: 2026/12/31 08:00\r\nFrom: N0RX\r\nTo: N0TX\r\n";
const record = (fields, body) => Buffer.concat([Buffer.from(header + fields + "\r\n\r\n"), Buffer.from(body)]);

test("Pat-style plain B2 messages with repeated recipients and folded encoded subjects", () => {
  const bytes = record("To: N0ABC\r\nSubject: =?UTF-8?Q?Gr=C3=BC?=\r\n =?UTF-8?B?w59l?=\r\nBody: 4", "Test");
  const parsed = parseB2(bytes);
  assert.equal(parsed.subject, "Grüße");
  assert.equal(parsed.to, "N0TX, N0ABC");
  assert.equal(parsed.body, "Test");
  assert.equal(parsed.date, "2026/12/31 08:00");
  assert.equal(parsed.attachments.length, 0);
});

test("header lengths count bytes, never characters or blank lines inside binary parts", () => {
  const body = Buffer.from("é\r\n\r\nForecast\r\n");
  const first = Buffer.from([0, 13, 10, 255]);
  const second = Buffer.from([71, 82, 73, 66, 0, 0, 0, 2, 13, 10, 13, 10, 255]);
  const raw = Buffer.concat([body, Buffer.from("\r\n"), first, Buffer.from("\r\n"), second, Buffer.from("\r\n")]);
  const bytes = record("Body: " + body.length + "\r\nFile: 4 ignored.txt\r\nFile: " + second.length + " forecast test.GRB2", raw);
  const parsed = parseB2(bytes);
  assert.equal(parsed.body, body.toString());
  assert.deepEqual(parsed.attachments[0].data, first);
  assert.equal(parsed.attachments[0].download, null);
  assert.deepEqual(parsed.attachments[1].data, second);
  assert.equal(parsed.attachments[1].download, "winlink-forecast-test.grb2");
});

test("RMS Latin-1 body, empty file and invalid or unsafe file names", () => {
  const data = Buffer.from("caf\xe9\r\n\r\nGRIBdata\r\nnot-grib\r\n", "latin1");
  const msg = parseB2(record("Content-Type: text/plain; charset=ISO-8859-1\r\nBody: 4\r\nFile: 0 a.xml\r\nFile: 8 ../COM1.grib\r\nFile: 8 file.grb", data));
  assert.equal(msg.body, "café");
  assert.equal(msg.attachments[0].data.length, 0);
  assert.equal(msg.attachments[1].download, "winlink--COM1.grib");
  assert.equal(msg.attachments[2].download, null);
});

test("HTML text is never interpreted and non-weather attachments have no download name", () => {
  const html = "<b>test</b>";
  const parsed = parseB2(record("Body: " + html.length + "\r\nFile: 8 demo.grb.exe", html + "\r\nGRIBinfo\r\n"));
  assert.equal(parsed.body, html);
  assert.equal(parsed.attachments[0].download, null);
});

test("reject missing, duplicate, negative, oversized, truncated and misaligned sections", () => {
  assert.throws(() => parseB2(new Uint8Array(maxMessageBytes + 1)), /8 MiB/);
  assert.throws(() => parseB2(Buffer.from("B2F")), /header/);
  for (const [fields, raw] of [
    ["Subject: x", "x"], ["Body: 1\r\nBody: 1", "x"], ["Body: -1", ""],
    ["Body: 123456789123456789", ""], ["Body: 3", "ab"], ["Body: 1", "x\r\ny"],
    ["Body: 1\r\nFile: 1 file.grb", "ab"], ["Body: 1\r\nFile: 2 file.grb", "a\r\nb"],
    ["Body: 1\r\nFile: nonsense", "a\r\n"], ["Body: 1\r\nFile: 8 missing.grb", "a\r\nGRIB"],
  ]) assert.throws(() => parseB2(record(fields, raw)));
});
