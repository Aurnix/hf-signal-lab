"""Literal local mail-file conversions. No accounts, URLs, mailbox or SMTP access."""

import base64
from email import policy
from email.errors import MessageError
from email.header import Header
from email.message import EmailMessage
from email.parser import BytesParser
from email.utils import formatdate
import re

from ..vendor.fireball_network.store import _content
from ..vendor.fireball_network.wire import callsign

MAX_EML = 2 * 1024 * 1024
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]")
_SINGLE = re.compile(r"([A-Za-z0-9/-]{1,8})(?:@(?:winlink\.org|fireball\.invalid))?", re.ASCII | re.I)


def _recipient(message: EmailMessage) -> str:
    # Use the actual header, never extract a callsign from arbitrary display text.
    values = [v for k, v in message.raw_items() if k.lower() == "to"]
    if len(values) != 1 or "Cc" in message or "Bcc" in message:
        return ""
    value = re.sub(r"\r?\n[ \t]+", " ", values[0]).strip()
    display = re.fullmatch(r'[^<>@,;:\r\n]*<([^<>]+)>', value)
    match = _SINGLE.fullmatch(display[1] if display else value)
    if match and any(c.isalnum() for c in match[1]):
        return callsign(match[1])
    return ""


def _payload(part: EmailMessage) -> bytes:
    encoding = str(part.get("Content-Transfer-Encoding", "7bit")).strip().lower()
    if encoding not in ("base64", "quoted-printable", "7bit", "8bit", "binary"):
        raise ValueError("Unsupported MIME transfer encoding.")
    if encoding == "base64":
        encoded = re.sub(rb"[ \t\r\n]", b"", part.get_payload().encode("ascii"))
        return base64.b64decode(encoded, validate=True)
    data = part.get_payload(decode=True)
    if not isinstance(data, bytes) or part.defects:
        raise ValueError("Invalid MIME payload.")
    return data


def _check_header(value: str) -> None:
    if _CONTROL.search(value) or "\ufffd" in value:
        raise ValueError("Unsupported characters in subject or attachment name.")


def _extract(message: EmailMessage) -> dict:
    if not any(k in message for k in ("Subject", "From", "To")) or len(message.get_all("Subject", [])) > 1:
        raise ValueError("Expected an email with a single subject line.")
    subject = str(message.get("Subject", ""))
    _check_header(subject)
    to = _recipient(message)
    warnings = []
    if not to:
        warnings.append("Choose one station callsign. Internet addresses and recipient lists were left out.")
    body = None
    files = []
    for index, part in enumerate(message.walk()):
        if index >= 12 or part.defects:
            raise ValueError("Malformed or overly complex email.")
        for header in ("Content-Type", "Content-Transfer-Encoding", "Content-Disposition"):
            if len(part.get_all(header, [])) > 1 or getattr(part.get(header), "defects", ()):
                raise ValueError("Ambiguous MIME headers.")
        kind = part.get_content_type()
        if kind.startswith("message/"):
            raise ValueError("Nested or external messages are unsupported.")
        if part.is_multipart():
            if kind not in ("multipart/mixed", "multipart/alternative") or part.get_filename() is not None:
                raise ValueError("Only mixed and alternative MIME messages are supported.")
            continue
        # get_filename() strips spaces inside quoted filenames.
        name = part.get_param("filename", header="Content-Disposition", failobj=part.get_filename())
        if name is not None or part.get_content_disposition() == "attachment":
            if not name or len(files) >= 4:
                raise ValueError("Choose up to four named attachments.")
            _check_header(name)
            data = _payload(part)
            files.append({"name": name, "data": base64.b64encode(data).decode("ascii")})
        elif kind == "text/html":
            warnings.append("HTML content was ignored. Only plain text was imported.")
        elif kind == "text/plain" and body is None:
            charset = part.get_content_charset() or "utf-8"
            if charset not in ("utf-8", "utf8", "us-ascii", "ascii", "iso-8859-1", "windows-1252"):
                raise ValueError("Unsupported plain-text character set.")
            body = _payload(part).decode(charset).replace("\r\n", "\n")
        else:
            raise ValueError("Expected one plain-text message and named attachments.")
    if body is None:
        raise ValueError("Choose an email with a plain-text body. HTML alone cannot be imported.")
    priority_code = str(message.get("X-Priority", "")).strip().partition(" ")[0]
    priority = {"1": 2, "2": 2, "4": 0, "5": 0}.get(priority_code, 1)
    content = dict(kind="mail", to=to, subject=subject, body=body, priority=priority, files=files)
    _content(content)
    return {"content": content, "warnings": warnings}


def parse_eml(raw: bytes) -> dict:
    """Convert one MIME file to an editable draft with an optional recipient."""
    if not isinstance(raw, bytes) or not 0 < len(raw) <= MAX_EML:
        raise ValueError("Choose a nonempty .eml file up to 2 MiB.")
    # Bound parser work before constructing multipart subtrees or header objects.
    if len(re.findall(rb"(?im)^content-type:", raw)) > 16 or len(re.findall(rb"(?m)^--[^\r\n]{1,80}\r?$", raw)) > 80:
        raise ValueError("Too many MIME sections.")
    try:
        return _extract(BytesParser(policy=policy.default).parsebytes(raw))
    except (MessageError, UnicodeError, RecursionError, IndexError, TypeError, AttributeError) as exc:
        raise ValueError("Malformed or unsupported MIME email.") from exc


def build_eml(sender: str, input: dict) -> bytes:
    """Export an offline copy. Reserved .invalid addresses prevent accidental routing."""
    created = None
    if isinstance(input, dict) and "created" in input:
        input = input.copy()
        created = input.pop("created")
        if type(created) is not int or not 0 <= created <= 253402300799:
            raise ValueError("Invalid message creation time.")
    files = _content(input)
    if input.get("kind") != "mail" or input.get("topic"):
        raise ValueError("Choose a directed mail message.")
    subject = input.get("subject", "")
    _check_header(subject)
    result = EmailMessage(policy=policy.SMTP.clone(refold_source="none"))
    result["From"] = callsign(sender) + "@fireball.invalid"
    if input.get("to"):
        result["To"] = callsign(input["to"]) + "@fireball.invalid"
    result["Date"] = formatdate(created, usegmt=True)
    # Encode once so literal encoded-word syntax and intentional leading spaces
    # are not reinterpreted by the header registry.
    result.set_raw("Subject", Header(subject, "utf-8", header_name="Subject").encode(
        linesep="\r\n", maxlinelen=74))
    result["X-Priority"] = ("5", "3", "1")[input.get("priority", 1)]
    # Explicit bytes keep the absence of a final newline intact.
    text = input.get("body", "").replace("\r\n", "\n").replace("\n", "\r\n")
    result.set_content(text.encode("utf-8"), maintype="text", subtype="plain",
                       params={"charset": "utf-8"}, cte="base64")
    for item in files:
        _check_header(item.name)
        result.add_attachment(item.data, maintype="application", subtype="octet-stream", filename=item.name)
        if result.get_payload(-1).get_param("filename", header="Content-Disposition") != item.name:
            raise ValueError("Rename the attachment to avoid ambiguous MIME filename encoding.")
    return result.as_bytes()
