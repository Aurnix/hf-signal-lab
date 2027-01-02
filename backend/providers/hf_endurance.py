"""Validate Fireball's sustained synthetic transfer before exposing a rate."""
from __future__ import annotations

from itertools import groupby
from math import ceil, isclose
import os
from contextlib import contextmanager
from threading import Lock, Thread
from typing import Annotated, BinaryIO, Literal

from pydantic import BaseModel, ConfigDict, Field

_N = Annotated[int, Field(ge=0)]
_Time = Annotated[float, Field(ge=0)]
_Percent = Annotated[float, Field(ge=0, le=100)]
_Digest = Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]


class _Totals(BaseModel):
    model_config = ConfigDict(strict=True, allow_inf_nan=False, extra="ignore")
    impulse_repaired_frames: _N | None = None
    frames: int = Field(ge=1, le=1024)
    confirmed_frames: _N
    start_s: _Time
    seconds: float = Field(gt=0)
    data_s: float = Field(gt=0)
    turn_s: _Time
    ack_s: _Time
    timeout_s: _Time
    repair_wait_s: _Time
    cpu_s: _Time
    ack_ok: _N
    ack_attempts: _N
    late_replies: _N
    expired_replies: _N
    timeout_risks: _N
    response_overrun_s: _Time
    worst_reply_ms: _Time
    max_sync_error_ms: _Time


class _Leg(_Totals):
    tag: str = Field(pattern=r"^[0-9a-f]{16}$")
    pass_number: int = Field(ge=1, le=4)
    occupied_99_hz: float = Field(ge=0, le=48000)
    peak_dbfs: float
    clip_pct: _Percent
    outside_db: float
    reply_occupied_99_hz: float | None = Field(ge=0, le=48000)
    reply_peak_dbfs: float | None
    reply_clip_pct: _Percent | None
    reply_outside_db: float | None


class _Endurance(_Totals):
    impulse_repair: bool = False
    version: Literal["fireball.hfbench.v1"] = Field(alias="schema")
    operation: Literal["endurance"]
    mode: str
    channel: str
    seed: int
    snr_db: float
    window: int
    turnaround_ms: int
    retries: int
    impulses_per_s: float
    min_retry_s: float
    realtime: bool
    bandwidth_hz: Literal[2700]
    center_hz: Literal[1650]
    sample_rate_hz: Literal[48000]
    tag: _Digest
    received_tag: _Digest | None
    frame_bytes: int = Field(gt=0)
    piece_header_bytes: Literal[26]
    payload_bytes: int = Field(gt=0, le=1048576)
    attempts: _N
    retry_frames: _N
    missing: list[int] = Field(max_length=1024)
    confirmed_bytes: _N
    complete: bool
    wall_s: float = Field(gt=0)
    wall_bps: float | None = Field(ge=0)
    goodput_bps: _Time
    serial_bps: _Time
    adjusted_bps: _Time
    completed_bps: _Time
    reply_budget_ms: _Time
    max_occupied_99_hz: float = Field(ge=0, le=48000)
    max_clip_pct: _Percent
    legs: list[_Leg] = Field(min_length=1, max_length=96)


def _same(a: float, b: float) -> bool:
    return isclose(a, b, rel_tol=1e-7, abs_tol=1e-6)


class _Turn(BaseModel):
    """Provisional sender counters only. A turn cannot verify a file."""
    model_config = ConfigDict(strict=True, allow_inf_nan=False, extra="forbid")
    version: Literal["fireball.hfbench.progress.v1"] = Field(alias="schema")
    pass_number: int = Field(ge=1, le=4)
    turns: int = Field(ge=1, le=4096)
    frames: int = Field(ge=1, le=1024)
    attempts: int = Field(ge=1, le=4096)
    retry_frames: _N
    confirmed_frames: _N
    payload_bytes: int = Field(gt=0, le=1048576)
    confirmed_bytes: _N
    seconds: float = Field(gt=0, le=86400)
    goodput_bps: _Time


class TurnProgress:
    """One private, overwrite-only snapshot. Raw stderr never leaves the pipe."""

    def __init__(self, options: dict, frame_bytes: int):
        self.capacity = frame_bytes - 26
        self.size = options["kib"] * 1024
        self.pieces = ceil(self.size / self.capacity)
        self.window = options["window"]
        self.passes = options["retries"] + 1
        self._last: _Turn | None = None
        self._lock = Lock()

    def snapshot(self) -> dict | None:
        with self._lock:
            return self._last.model_dump(by_alias=True) if self._last else None

    def _accept(self, line: bytes) -> None:
        try:
            t = _Turn.model_validate_json(line)
        except ValueError:
            return
        # Only the final piece may be shorter than a full frame, and it
        # cannot have been confirmed until all originals have been tried.
        pad = self.pieces * self.capacity - self.size
        short = t.confirmed_frames * self.capacity - t.confirmed_bytes
        if (t.payload_bytes != self.size or t.frames != self.pieces
                or t.pass_number > self.passes or t.attempts > self.pieces * t.pass_number
                or t.retry_frames != max(0, t.attempts - self.pieces)
                or t.retry_frames < t.pass_number - 1
                or not t.turns <= t.attempts <= t.turns * self.window
                or t.turns > ceil(self.pieces/self.window) * t.pass_number
                or t.pass_number == 1 and t.attempts != min(self.pieces, t.turns * self.window)
                or t.confirmed_frames > min(t.attempts, self.pieces) or t.confirmed_bytes > self.size
                or short and (t.attempts < self.pieces or short != pad)
                or t.seconds < t.attempts or not _same(t.goodput_bps, 8*t.confirmed_bytes/t.seconds)):
            return
        with self._lock:
            prev = self._last
            if prev and (t.turns <= prev.turns or t.seconds <= prev.seconds
                         or t.pass_number < prev.pass_number or t.attempts <= prev.attempts
                         or t.attempts - prev.attempts > self.window * (t.turns - prev.turns)
                         or t.confirmed_bytes < prev.confirmed_bytes
                         or not 0 <= t.confirmed_frames - prev.confirmed_frames <= t.attempts - prev.attempts):
                return
            self._last = t

    def _consume(self, stream: BinaryIO) -> None:
        # Drain even malformed or oversized stderr. Never treat the tail of a
        # long diagnostic, or a truncated line on termination, as a new turn.
        skip = False
        while chunk := stream.readline(1024):
            if chunk.endswith(b"\n"):
                if not skip:
                    self._accept(chunk)
                skip = False
            else:
                skip = True

    @contextmanager
    def pipe(self):
        # A separate anonymous pipe leaves communicate() responsible for
        # stdout and the existing cancel/timeout behavior on all platforms.
        read_fd, write_fd = os.pipe()
        with os.fdopen(read_fd, "rb") as source:
            reader = Thread(target=self._consume, args=(source,), daemon=True)
            try:
                with os.fdopen(write_fd, "wb", buffering=0) as sink:
                    reader.start()
                    yield sink
            finally:
                if reader.is_alive():
                    reader.join()


def _check_passes(r: _Endurance) -> None:
    # A leg contains consecutive feedback windows. A repair pass may only
    # attempt pieces still unconfirmed at the end of the previous pass.
    pending, elapsed = r.frames, 0.
    batch = 64 // r.window * r.window
    for number, (reported, legs) in enumerate(groupby(r.legs, lambda leg: leg.pass_number), 1):
        if number != reported or number > r.retries+1 or not pending:
            raise ValueError("unexpected repair pass")
        sent, confirmed = 0, 0
        for leg in legs:
            if (leg.frames != min(batch, pending-sent) or leg.confirmed_frames > leg.frames
                    or leg.repair_wait_s > r.min_retry_s or (number == 1 or sent) and leg.repair_wait_s):
                raise ValueError("unexpected repair window")
            turns = ceil(leg.frames/r.window)
            if (leg.ack_ok + leg.expired_replies > leg.ack_attempts or leg.ack_attempts > turns
                    or not leg.ack_ok and leg.confirmed_frames
                    or not r.realtime and leg.expired_replies
                    or not leg.timeout_risks <= leg.late_replies <= leg.ack_attempts
                    or bool(leg.late_replies) != bool(leg.response_overrun_s)
                    or bool(leg.ack_attempts) != bool(leg.ack_s)):
                raise ValueError("unexpected reply counts")
            elapsed += leg.repair_wait_s
            if (not _same(leg.start_s, elapsed)
                    or not _same(leg.turn_s, turns*r.turnaround_ms/1000)
                    or not _same(leg.seconds, leg.data_s + leg.turn_s + leg.ack_s + leg.timeout_s)):
                raise ValueError("unexpected leg timing")
            elapsed += leg.seconds
            sent += leg.frames
            confirmed += leg.confirmed_frames
        if sent != pending:
            raise ValueError("unexpected attempt count")
        pending -= confirmed
    if (pending != len(r.missing) or not _same(elapsed, r.seconds)
            or pending and r.legs[-1].pass_number != r.retries+1):
        raise ValueError("inconsistent repair totals")


def _check_totals(r: _Endurance) -> None:
    if (r.impulse_repair != (r.impulse_repaired_frames is not None)
            or any(r.impulse_repair != (leg.impulse_repaired_frames is not None)
                   or (leg.impulse_repaired_frames or 0) > leg.frames for leg in r.legs)
            or r.impulse_repair and (r.mode != "ofdm256" or
                r.impulse_repaired_frames != sum(leg.impulse_repaired_frames for leg in r.legs))):
        raise ValueError("inconsistent impulse recovery")
    for key in ("confirmed_frames", "ack_attempts", "ack_ok", "late_replies", "expired_replies", "timeout_risks"):
        if sum(getattr(leg,key) for leg in r.legs) != getattr(r,key):
            raise ValueError("inconsistent endurance counts")
    for key in ("data_s", "turn_s", "ack_s", "timeout_s", "repair_wait_s", "response_overrun_s"):
        if not _same(sum(getattr(leg,key) for leg in r.legs), getattr(r,key)):
            raise ValueError("inconsistent endurance times")
    if (r.attempts != sum(l.frames for l in r.legs) or r.retry_frames != r.attempts-r.frames
            or not _same(r.reply_budget_ms, r.turnaround_ms/2)
            or not _same(r.worst_reply_ms, max(l.worst_reply_ms for l in r.legs))
            or not _same(r.max_sync_error_ms, max(l.max_sync_error_ms for l in r.legs))
            or not _same(r.max_clip_pct, max(max(l.clip_pct,l.reply_clip_pct or 0) for l in r.legs))
            or not _same(r.max_occupied_99_hz, max(max(l.occupied_99_hz,l.reply_occupied_99_hz or 0) for l in r.legs))):
        raise ValueError("inconsistent endurance diagnostics")


def check_endurance(result: bytes, options: dict, frame_bytes: int) -> dict:
    if len(result) > 192_000:
        raise ValueError("oversized endurance report")
    r = _Endurance.model_validate_json(result)
    if r.impulse_repair != options.get("impulse_repair", False):
        raise ValueError("unexpected impulse repair setting")
    report = r.model_dump(by_alias=True, exclude_unset=True)
    if (any(report[k] != v for k,v in options.items() if k != "kib") or r.start_s != 0
            or r.payload_bytes != options["kib"]*1024 or r.frame_bytes + r.piece_header_bytes != frame_bytes
            or r.frames != ceil(r.payload_bytes/r.frame_bytes)):
        raise ValueError("endurance settings mismatch")
    if (r.missing != sorted(set(r.missing)) or any(i < 0 or i >= r.frames for i in r.missing)
            or r.confirmed_frames != r.frames-len(r.missing) or r.complete != (not r.missing)
            or r.received_tag != (r.tag if r.complete else None)):
        raise ValueError("endurance confirmation or digest mismatch")
    # Only unique confirmed user bytes count. The last piece may be short.
    missing = sum(min(r.frame_bytes, r.payload_bytes-i*r.frame_bytes) for i in r.missing)
    bits = 8*(r.payload_bytes-missing)
    if (r.confirmed_bytes*8 != bits
            or not _same(r.goodput_bps, bits/r.seconds)
            or not _same(r.adjusted_bps, bits/(r.seconds+r.response_overrun_s))
            or not _same(r.serial_bps, bits/(r.seconds+r.cpu_s))
            or not _same(r.completed_bps, r.goodput_bps if r.complete else 0.)
            or r.realtime != (r.wall_bps is not None)
            or r.realtime and (not _same(r.wall_bps, bits/r.wall_s) or r.wall_s+.001 < r.seconds)
            or not r.realtime and not _same(r.wall_s,r.cpu_s)):
        raise ValueError("endurance rate mismatch")
    _check_passes(r)
    _check_totals(r)
    return report
