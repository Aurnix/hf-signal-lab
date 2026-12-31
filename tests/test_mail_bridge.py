"""Local email conversion only. No station profile or mail provider is used."""

import base64
from email import policy
from email.message import EmailMessage
from email.parser import BytesParser

import pytest

from backend.providers.mail_bridge import MAX_EML, build_eml, parse_eml


def letter(**fields):
    return dict({"kind": "mail", "to": "K1RX/P", "subject": "Météo · 12 UTC",
                 "body": "Line one 🚲\n\nCafé", "files": [], "priority": 2}, **fields)


def attachment(name="data.bin", data=bytes(range(256))):
    return {"name": name, "data": base64.b64encode(data).decode()}


@pytest.mark.parametrize("priority", [0, 1, 2])
@pytest.mark.parametrize("body", ["No final newline", "Café\n\n🌈\n", ""])
def test_local_mime_round_trip(priority, body):
    item = letter(files=[attachment("précipitation.grb2"), attachment("empty", b"")],
                  priority=priority, body=body)
    raw = build_eml("K1TX", item)
    parsed = BytesParser(policy=policy.default).parsebytes(raw)
    assert str(parsed["From"]) == "K1TX@fireball.invalid"
    assert str(parsed["To"]) == "K1RX/P@fireball.invalid"
    assert len(list(parsed.iter_attachments())) == 2
    assert parse_eml(raw) == {"content": item, "warnings": []}


@pytest.mark.parametrize("subject", ["  Re: =?utf-8?B?SGk=?=", "📡" * 45, "Météo • 北海道"])
def test_special_characters_in_sender_subject_files_and_body(subject):
    content = letter(subject=subject, body="1° / 8°\n\tZürich → 北海道\n", files=[
        attachment(" 東京 🌩️ (1) & 15% 'a'.grb2"), attachment("é" * 60), attachment("notes#.txt", b"\xff\x00")
    ])
    raw = build_eml("K1TX/P", {**content, "created": 1720549320})
    email = BytesParser(policy=policy.default).parsebytes(raw)
    assert str(email["From"]) == "K1TX/P@fireball.invalid"
    assert email["Date"].datetime.timestamp() == 1720549320
    assert str(email["Subject"]) == subject
    assert parse_eml(raw) == {"content": content, "warnings": []}


@pytest.mark.parametrize(("address", "expected"), [
    ("W2ABC", "W2ABC"), ("n1abc-1@WINLINK.ORG", "N1ABC-1"),
    ("Operator <n0abc@winlink.org>", "N0ABC"),
    ("<W2ABC@fireball.invalid>", "W2ABC"),
    ("W2ABC@other.org", ""), ("W2ABC@winlink.org.evil", ""),
    ("W2ABC@winlink.org, W2XYZ", ""), ("W2ABC\r\nCc: K9CC", ""),
    ("W2ABC\r\nTo: K9CC", ""), ("W2ABC\r\nBcc: K9CC", ""),
    ("WX2 <a@example.com>", ""), ("123456789", ""), ("///", ""),
])
def test_never_guess_a_recipient(address, expected):
    raw = f"To: {address}\r\nSubject: Test\r\n\r\nMessage".encode()
    result = parse_eml(raw)
    assert result["content"]["to"] == expected
    assert bool(result["warnings"]) == (not expected)


def test_external_images_in_html_are_ignored_and_plain_text_remains_literal():
    email = EmailMessage()
    email["From"] = "outside@example.org"
    email["To"] = "K1RX"
    email["Subject"] = "A forecast"
    email.set_content("Wind 5 kt <test>", cte="quoted-printable")
    email.add_alternative('<img src="https://example.org/external">', subtype="html")
    result = parse_eml(email.as_bytes())
    assert result["content"]["body"] == "Wind 5 kt <test>\n"
    assert "HTML" in result["warnings"][0]


@pytest.mark.parametrize("raw", [
    b"", b"x" * (MAX_EML + 1), b"not email",
    b"Subject: A\nSubject: B\n\nbody",
    b"Subject: A\nContent-Type: text/html\n\n<b>Test</b>",
    b"Subject: A\nContent-Type: text/plain; charset=nope\n\nbody",
    b"Subject: A\nContent-Type: message/external-body\n\nbody",
    b"Subject: A\nContent-Type: multipart/mixed; boundary=X\n\n--X\n\nbody",
    b"Subject: A\nContent-Transfer-Encoding: base64\n\n???",
    b"Subject: A\nContent-Transfer-Encoding: gzip\n\nbody",
    b"Subject: A\nContent-Transfer-Encoding: 8bit\n\n\xff",
    b"Subject: A\n\n" + b"X" * 32769,
])
def test_bad_or_oversized_email_is_rejected(raw):
    with pytest.raises(ValueError):
        parse_eml(raw)


@pytest.mark.parametrize("names", [["../bad.dat"], ["C:\\file"], ["a" * 121], ["x"] * 5])
def test_unsafe_or_excessive_attachments_are_rejected(names):
    email = EmailMessage()
    email["Subject"] = "Data"
    email.set_content("Read locally")
    for name in names:
        email.add_attachment(b"abc", maintype="application", subtype="octet-stream", filename=name)
    with pytest.raises(ValueError):
        parse_eml(email.as_bytes())


@pytest.mark.parametrize("fields", [
    {"to": "person@example.com"}, {"subject": "A\nBcc: OTHER"},
    {"subject": "é" * 91}, {"kind": "post"}, {"body": "x" * 32769},
    {"files": [attachment("../unsafe")]}, {"files": [attachment(data=b"x" * 1048577)]},
    {"files": [attachment("=?utf-8?B?SGk=?=.txt")]}, {"created": True}, {"created": 10**14},
])
def test_export_enforces_local_address_and_content_limits(fields):
    with pytest.raises(ValueError):
        build_eml("K1A", letter(**fields))


def test_api_bridge_converts_files_without_creating_drafts_or_queue_entries(monkeypatch, tmp_path):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from backend.providers import network

    monkeypatch.setattr(network, "ROOT", tmp_path)
    app = FastAPI()
    app.include_router(network.router)
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 12345),
                        headers={"X-Signal-Lab": "network"})

    def request(op, **fields):
        response = client.post("/api/network/station", json={"station": "K1TX", "op": op, **fields})
        assert response.status_code == 200, response.text
        return response.json()["result"]

    request("open")
    item = letter(files=[attachment("Été ☀️ 100% & #.bin", bytes(range(256)) * 4096)])
    data = request("build_eml", sender="K1TX", input={**item, "created": 1720549320})["data"]
    assert request("parse_eml", data=data) == {"content": item, "warnings": []}
    mime = BytesParser(policy=policy.default).parsebytes(base64.b64decode(data))
    assert mime["Date"].datetime.timestamp() == 1720549320
    assert list(mime.iter_attachments())[0].get_filename() == item["files"][0]["name"]
    state = request("state")["station"]
    assert not state["drafts"] and not state["messages"]
