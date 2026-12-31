"""Fireball Network v1 binary envelopes. This module uses only the standard library."""

from __future__ import annotations

from dataclasses import dataclass
import re
import struct
import uuid
import zlib


@dataclass(frozen=True)
class Attachment:
    name: str
    data: bytes


@dataclass(frozen=True)
class Envelope:
    id: str
    kind: str
    sender: str
    to: str
    created: int
    expires: int
    body: str = ""
    subject: str = ""
    topic: str = ""
    parent: str = ""
    priority: int = 1
    hops: tuple[str, ...] = ()
    hop_limit: int = 5
    files: tuple[Attachment, ...] = ()


KINDS = ("mail", "dm", "post", "reaction", "receipt")
MAX_FILE_BYTES = 1 << 20
MAX_BODY_BYTES = 32768
MAX_TTL = 90 * 86400
_HEADER = struct.Struct("!3sB16sIIB")
_MAGIC = b"FN\x01"
_CRC = struct.Struct("!I")
_FILE = struct.Struct("!BI")
_PARENT = 0x20
_DEFLATE = 0x40
_TOPIC = 0x80
_ID = re.compile("[0-9a-f]{32}")
_SLUG = r"[a-z0-9][a-z0-9_-]{0,31}"
_TOPIC_NAME = re.compile(f"{_SLUG}/{_SLUG}")
_ALPHABET = " ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/-"
_MAX_CONTENT = 2 + 180 + 4 * (_FILE.size + 120) + MAX_FILE_BYTES + MAX_BODY_BYTES
MAX_WIRE = _HEADER.size + 6 + 66 + 16 + 8 * 6 + _MAX_CONTENT + _CRC.size


def new_id() -> str:
    """Allocate an ID once, at the author. Relays preserve the ID."""
    return uuid.uuid4().hex


def callsign(s: str) -> str:
    """Normalize a Direct station name without transliterating non-ASCII input."""
    if not isinstance(s, str) or not s.isascii():
        raise ValueError("Expected an ASCII callsign")
    call = s.strip().upper()
    if not re.fullmatch(r"[A-Z0-9/-]{1,8}", call) or not any(c.isalnum() for c in call):
        raise ValueError("Callsign must contain 1..8 Direct characters including a letter or digit")
    return call


def _pack_call(call: str) -> bytes:
    value = 0
    for char in call.ljust(8):
        value = (value << 6) | _ALPHABET.index(char)
    return value.to_bytes(6, "big")


def _unpack_call(data: bytes) -> str:
    n = int.from_bytes(data, "big")
    try:
        return "".join(_ALPHABET[(n >> i) & 63] for i in range(42, -1, -6)).rstrip(" ")
    except IndexError as exc:
        raise ValueError("Unknown callsign symbol") from exc


def _check_text(value: str, limit: int, field: str) -> None:
    if not isinstance(value, str) or len(value) > limit or len(value.encode("utf-8")) > limit:
        raise ValueError(f"{field} must be at most {limit} UTF-8 bytes")


def _validate(e: Envelope) -> None:
    if not isinstance(e, Envelope) or e.kind not in KINDS:
        raise ValueError("Unknown envelope kind")
    if not isinstance(e.id, str) or not _ID.fullmatch(e.id):
        raise ValueError("Expected a lowercase 128-bit hex ID")
    if not isinstance(e.parent, str) or (e.parent and (not _ID.fullmatch(e.parent) or e.parent == e.id)):
        raise ValueError("Invalid parent ID")
    if type(e.priority) is not int or e.priority not in (0, 1, 2):
        raise ValueError("Priority must be 0, 1 or 2")
    if (type(e.created) is not int or type(e.expires) is not int
            or not 0 <= e.created < e.expires <= 0xFFFFFFFF or e.expires - e.created > MAX_TTL):
        raise ValueError("Expected Unix seconds with a positive lifetime of at most 90 days")
    if (type(e.hop_limit) is not int or not isinstance(e.hops, tuple)
            or not 0 <= len(e.hops) <= e.hop_limit <= 8):
        raise ValueError("Invalid relay path or hop limit")
    if not isinstance(e.to, str) or not isinstance(e.topic, str) or bool(e.to) == bool(e.topic):
        raise ValueError("Specify exactly one destination callsign or topic")
    if e.topic and (e.kind not in ("post", "reaction") or not _TOPIC_NAME.fullmatch(e.topic)):
        raise ValueError("Expected a community/channel topic for a post or reaction")
    if e.kind == "post" and not e.topic:
        raise ValueError("Posts require a topic")
    addresses = (e.sender, *e.hops) + ((e.to,) if e.to else ())
    for call in addresses:
        if callsign(call) != call:
            raise ValueError("Use normalized callsigns in envelopes")
    if len(set(e.hops)) != len(e.hops) or e.sender in e.hops or e.to in e.hops:
        raise ValueError("Relay path repeats a station")
    _check_text(e.subject, 180, "Subject")
    _check_text(e.body, MAX_BODY_BYTES, "Body")
    if not isinstance(e.files, tuple) or len(e.files) > 4:
        raise ValueError("Expected up to four attachments")
    if e.kind in ("receipt", "reaction"):
        if not e.parent or e.files:
            raise ValueError("Reactions and receipts require a parent and cannot carry files")
        _check_text(e.body, 64 if e.kind == "reaction" else 180, e.kind)
        if e.kind == "reaction" and e.body.splitlines() != [e.body]:
            raise ValueError("Expected a single reaction")
    if e.kind != "receipt" and not e.body.strip() and not e.files:
        raise ValueError("Expected message text or an attachment")
    total = 0
    for item in e.files:
        if not isinstance(item, Attachment) or not isinstance(item.data, bytes):
            raise ValueError("Expected a binary attachment")
        _check_text(item.name, 120, "Attachment name")
        if (not item.name.strip() or item.name in (".", "..")
                or any(c in "/\\:" or not c.isprintable() for c in item.name)):
            raise ValueError("Unsafe attachment name")
        total += len(item.data)
        if total > MAX_FILE_BYTES:
            raise ValueError("Attachments exceed 1 MiB")


def encode(envelope: Envelope) -> bytes:
    """Encode a validated envelope, compressing its content only when this saves bytes."""
    e = envelope
    _validate(e)
    flags = KINDS.index(e.kind) | (e.priority << 3)
    addresses = bytearray(_pack_call(e.sender))
    if e.topic:
        flags |= _TOPIC
        addresses.append(len(e.topic))
        addresses.extend(e.topic.encode("ascii"))
    else:
        addresses.extend(_pack_call(e.to))
    if e.parent:
        flags |= _PARENT
        addresses.extend(bytes.fromhex(e.parent))
    for hop in e.hops:
        addresses.extend(_pack_call(hop))

    subject = e.subject.encode("utf-8")
    content = bytearray((len(subject), len(e.files)))
    content.extend(subject)
    for file in e.files:
        name = file.name.encode("utf-8")
        content.extend(_FILE.pack(len(name), len(file.data)))
        content.extend(name)
        content.extend(file.data)
    content.extend(e.body.encode("utf-8"))
    compressor = zlib.compressobj(wbits=-zlib.MAX_WBITS)
    compressed = compressor.compress(content) + compressor.flush()
    if len(compressed) < len(content):
        flags |= _DEFLATE
    header = _HEADER.pack(
        _MAGIC, flags, bytes.fromhex(e.id), e.created, e.expires, (e.hop_limit << 4) | len(e.hops)
    )
    raw = header + addresses + (compressed if flags & _DEFLATE else content)
    return raw + _CRC.pack(zlib.crc32(raw))


class _Reader:
    def __init__(self, data: bytes):
        self.data = data
        self.pos = 0

    def take(self, size: int) -> bytes:
        end = self.pos + size
        if end > len(self.data):
            raise ValueError("Truncated envelope")
        raw = self.data[self.pos:end]
        self.pos = end
        return raw

    def rest(self) -> bytes:
        return self.data[self.pos:]


def _inflate(raw: bytes) -> bytes:
    stream = zlib.decompressobj(-zlib.MAX_WBITS)
    try:
        result = stream.decompress(raw, _MAX_CONTENT + 1)
    except zlib.error as exc:
        raise ValueError("Invalid compressed content") from exc
    if len(result) > _MAX_CONTENT or not stream.eof or stream.unused_data or stream.unconsumed_tail:
        raise ValueError("Oversized, incomplete or trailing compressed content")
    return result


def decode(data: bytes) -> Envelope:
    """Validate structure, CRC and limits. The routing layer applies its own current clock."""
    if not isinstance(data, bytes) or not _HEADER.size + _CRC.size <= len(data) <= MAX_WIRE:
        raise ValueError("Invalid envelope size")
    raw = data[:-_CRC.size]
    if zlib.crc32(raw) != _CRC.unpack_from(data, len(raw))[0]:
        raise ValueError("Envelope CRC mismatch")
    r = _Reader(raw)
    magic, flags, ident, created, expires, path = _HEADER.unpack(r.take(_HEADER.size))
    if magic != _MAGIC or (flags & 7) >= len(KINDS):
        raise ValueError("Unsupported envelope version or kind")
    sender = _unpack_call(r.take(6))
    if flags & _TOPIC:
        topic_size = r.take(1)[0]
        to, topic = "", r.take(topic_size).decode("ascii")
        if not topic:
            raise ValueError("Missing topic")
    else:
        to, topic = _unpack_call(r.take(6)), ""
    parent = r.take(16).hex() if flags & _PARENT else ""
    hops = tuple(_unpack_call(r.take(6)) for _ in range(path & 15))
    content = _Reader(_inflate(r.rest()) if flags & _DEFLATE else r.rest())
    subject_len, file_count = content.take(2)
    if file_count > 4 or subject_len > 180:
        raise ValueError("Invalid content header")
    subject = content.take(subject_len).decode("utf-8")
    files = []
    remaining = MAX_FILE_BYTES
    for _ in range(file_count):
        name_len, size = _FILE.unpack(content.take(_FILE.size))
        if name_len > 120 or size > remaining:
            raise ValueError("Invalid attachment length")
        name = content.take(name_len).decode("utf-8")
        files.append(Attachment(name, content.take(size)))
        remaining -= size
    envelope = Envelope(
        id=ident.hex(), kind=KINDS[flags & 7], sender=sender, to=to, created=created,
        expires=expires, body=content.rest().decode("utf-8"), subject=subject, topic=topic,
        parent=parent, priority=(flags >> 3) & 3, hop_limit=path >> 4, hops=hops, files=tuple(files),
    )
    _validate(envelope)
    return envelope
