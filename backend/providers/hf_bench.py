"""Isolated 2.7 kHz Fireball experiments. No device, PTT or station access."""
from __future__ import annotations

import asyncio
import base64
from contextlib import nullcontext
import hashlib
import io
import math
import os
from pathlib import Path
from statistics import median
import struct
import subprocess
import tempfile
import threading
from typing import Annotated, Literal, NamedTuple
import wave

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .fireball import _busy
from .hf_endurance import TurnProgress, check_endurance
from .network import _local, _modem

router = APIRouter(prefix="/api/hf-bench", dependencies=[Depends(_local)])
MAX_AUDIO = 16 * 1024 * 1024
MAX_ENCODED = 4 * ((MAX_AUDIO + 2) // 3)
MAX_BATCH = 32 * 1024 * 1024
MAX_BATCH_SECONDS = 180
MAX_EARLIER = 2
TIMEOUT = 180
LONG_WAV_TIMEOUT = 300
MAX_WAV_FRAMES = 64
FILE_HEADER = 28
FRAME_BYTES = {"ofdm256":1925, "ofdm64":1439, "sc256":1731, "sc64":1181}
MAX_FILE = MAX_WAV_FRAMES * max(FRAME_BYTES.values()) - FILE_HEADER
MAX_FILE_ENCODED = 4 * ((MAX_FILE + 2) // 3)
Mode = Literal["ofdm256", "ofdm64", "sc256", "sc64"]
Channel = Literal["awgn", "stable", "drift", "skywave", "good", "moderate", "poor"]
Operation = Literal["trial", "endurance", "generate", "analyze", "receipt", "calibration-reference", "calibration-capture"]
CALIBRATION = {"calibration-reference":"generate", "calibration-capture":"analyze"}
EncodedWave = Annotated[str, Field(min_length=60, max_length=MAX_ENCODED)]
EncodedFile = Annotated[str, Field(min_length=4, max_length=MAX_FILE_ENCODED)]
ProgressID = Annotated[str, Field(pattern=r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")]
_progress: dict[str, TurnProgress] = {}
_progress_lock = threading.Lock()


class _Empty(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


class _Input(_Empty):
    mode: Mode


class _Seeded(_Input):
    seed: int = Field(ge=0, le=2147483647)


class _Generate(_Seeded):
    frames: int | None = Field(default=None, ge=1, le=MAX_WAV_FRAMES)
    file_b64: EncodedFile | None = None


class _Trial(_Seeded):
    impulse_repair: bool = False
    frames: int = Field(ge=1, le=32)
    channel: Channel
    snr_db: int = Field(ge=0, le=45)
    window: int = Field(ge=1, le=12)
    turnaround_ms: int = Field(ge=0, le=3000)
    retries: int = Field(ge=0, le=3)
    impulses_per_s: int = Field(default=0, ge=0, le=50)


class _Endurance(_Seeded):
    impulse_repair: bool = False
    channel: Channel
    snr_db: int = Field(ge=0, le=45)
    window: int = Field(ge=1, le=24)
    turnaround_ms: int = Field(ge=0, le=3000)
    retries: int = Field(ge=0, le=3)
    impulses_per_s: int = Field(default=0, ge=0, le=50)
    kib: int = Field(ge=32, le=1024)
    min_retry_s: int = Field(default=8, ge=0, le=30)
    realtime: bool = False
    progress_id: ProgressID | None = None


class _ProgressQuery(_Empty):
    progress_id: ProgressID


class _Analyze(_Input):
    impulse_repair: bool = False
    wav_b64: EncodedWave
    earlier_b64: list[EncodedWave] = Field(default_factory=list, max_length=MAX_EARLIER)


class _ReadReceipt(_Generate):
    wav_b64: EncodedWave


class _CalibrationCapture(_Empty):
    wav_b64: EncodedWave


_INPUTS = {"trial":_Trial, "endurance":_Endurance, "generate":_Generate, "analyze":_Analyze, "receipt":_ReadReceipt,
           "calibration-reference":_Empty, "calibration-capture":_CalibrationCapture}
_WAVE_ERRORS = (ValueError, EOFError, wave.Error, OverflowError, RuntimeError, struct.error)


class _AudioInfo(NamedTuple):
    seconds: float
    hz: int
    channels: int


def _wave(encoded: str, *, generated: bool) -> tuple[bytes, _AudioInfo]:
    raw = base64.b64decode(encoded, validate=True)
    if (not 44 <= len(raw) <= MAX_AUDIO or raw[:4] != b"RIFF" or raw[8:12] != b"WAVE"
            or int.from_bytes(raw[4:8], "little") + 8 > len(raw)):
        raise ValueError("WAV")
    with wave.open(io.BytesIO(raw), "rb") as wav:
        rate, channels, count = wav.getframerate(), wav.getnchannels(), wav.getnframes()
        if (rate not in (44100, 48000) or channels not in (1, 2)
                or wav.getcomptype() != "NONE" or wav.getsampwidth() != 2
                or not rate <= count <= rate * 120
                or (generated and (rate != 48000 or channels != 1))
                or len(wav.readframes(count+1)) != count * channels * 2):
            raise ValueError("Incomplete or unsupported audio")
        return raw, _AudioInfo(count / rate, rate, channels)


class _Stats(BaseModel):
    model_config = ConfigDict(strict=True, allow_inf_nan=False, extra="ignore")
    cfo_hz: float | None
    evm_pct: float | None = Field(ge=0)


class _Observation(_Stats):
    index: int = Field(ge=-1, le=255)
    start_s: float = Field(ge=0)
    ok: bool


class _Common(_Stats):
    # Return only documented fields. Never forward paths or process messages.
    impulse_repair: bool = False
    impulse_repaired_frames: int | None = Field(default=None, ge=0, le=256)
    schema_version: Literal["fireball.hfbench.v1"] = Field(alias="schema")
    operation: Operation
    mode: Mode
    sample_rate_hz: Literal[48000]
    center_hz: Literal[1650]
    bandwidth_hz: Literal[2700]
    frame_bytes: int = Field(gt=0, le=65536)
    frame_s: float = Field(gt=0, le=15)
    frames: int = Field(ge=0, le=256)
    payload_bytes: int = Field(ge=0)
    recovered_frames: int = Field(ge=0)
    recovered_bytes: int = Field(ge=0)
    complete: bool
    tag: str = Field(pattern=r"^([a-f0-9]{16})?$")
    seconds: float = Field(gt=0, le=86400)
    peak_dbfs: float
    rms_dbfs: float
    papr_db: float
    clip_pct: float = Field(ge=0, le=100)
    occupied_99_hz: float = Field(ge=0, le=48000)
    cpu_s: float = Field(ge=0)
    observations: list[_Observation] = Field(max_length=256)


class _FileInfo(BaseModel):
    file_bytes: int | None = Field(default=None, gt=0, le=MAX_FILE)
    file_tag: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}$")


class _Generated(_Common, _FileInfo):
    seed: int
    wav_b64: EncodedWave


class _Recording(_Common, _FileInfo):
    input_channel: int = Field(ge=1, le=2)
    input_rate_hz: Literal[44100, 48000]
    transfer_count: int = Field(ge=0)
    rejected_transfers: int = Field(ge=0)
    prior_captures: int = Field(ge=0, le=MAX_EARLIER)
    reply_b64: EncodedWave | None
    file_b64: EncodedFile | None = None


class _Receipt(_FileInfo):
    model_config = ConfigDict(strict=True, extra="ignore")
    schema_version: Literal["fireball.hfbench.v1"] = Field(alias="schema")
    operation: Literal["receipt"]
    mode: Mode
    seed: int
    frames: int
    tag: str = Field(pattern=r"^[a-f0-9]{16}$")
    frame_bytes: int = Field(gt=0, le=65536)
    confirmed_frames: int = Field(ge=0, le=MAX_WAV_FRAMES)
    confirmed_bytes: int = Field(ge=0)
    complete: bool
    missing: list[int] = Field(max_length=MAX_WAV_FRAMES)
    retry_b64: EncodedWave | None


class _Round(BaseModel):
    model_config = ConfigDict(strict=True, allow_inf_nan=False)
    attempts: int = Field(gt=0, le=12)
    received: int = Field(ge=0)
    confirmed: int = Field(ge=0)
    ack: bool
    seconds: float = Field(gt=0)
    indices: list[int] = Field(max_length=12)
    tx_s: float = Field(gt=0)
    reply_s: float = Field(ge=0)
    timeout_s: float = Field(ge=0)
    rx_compute_s: float = Field(ge=0)
    reply_compute_s: float = Field(ge=0)


class _Simulated(_Common):
    channel: Channel
    snr_db: int
    seed: int
    window: int
    turnaround_ms: int
    retries: int
    impulses_per_s: float = Field(ge=0, le=50)
    attempts: int = Field(gt=0)
    retry_frames: int = Field(ge=0)
    confirmed_frames: int = Field(ge=0)
    confirmed_bytes: int = Field(ge=0)
    data_s: float = Field(gt=0)
    ack_s: float = Field(ge=0)
    turn_s: float = Field(ge=0)
    timeout_s: float = Field(ge=0)
    ack_attempts: int = Field(ge=0)
    ack_ok: int = Field(ge=0)
    goodput_bps: float = Field(ge=0)
    completed_bps: float = Field(ge=0)
    serial_bps: float = Field(ge=0)
    tx_compute_s: float = Field(ge=0)
    rx_compute_s: float = Field(ge=0)
    feedback_compute_s: float = Field(ge=0)
    slowest_rx_ratio: float = Field(ge=0)
    slowest_tx_ratio: float = Field(ge=0)
    reply_budget_ms: float = Field(ge=0)
    worst_reply_ms: float = Field(ge=0)
    response_overrun_s: float = Field(ge=0)
    max_sync_error_ms: float = Field(ge=0)
    rounds: list[_Round] = Field(min_length=1, max_length=128)


_REPORTS = {"trial": _Simulated, "generate": _Generated, "analyze": _Recording, "receipt": _Receipt}


def _close(a: float, b: float) -> bool:
    return math.isclose(a, b, rel_tol=1e-6, abs_tol=1e-5)


def _file_frames(size: int, mode: Mode) -> int:
    block = FRAME_BYTES[mode]
    return (size + FILE_HEADER + block - 1) // block


def _check_file(r: _Generated | _Recording | _Receipt, original: bytes | None) -> None:
    data = original
    if isinstance(r, _Recording) and r.file_b64 is not None:
        if not r.complete or r.transfer_count != 1 or r.rejected_transfers:
            raise ValueError("unverified file")
        data = base64.b64decode(r.file_b64, validate=True)
    if data is None:
        if r.file_bytes is not None or r.file_tag is not None:
            raise ValueError("unexpected file metadata")
        return
    if (not data or r.file_bytes != len(data) or r.file_tag != hashlib.blake2s(data,digest_size=16).hexdigest()
            or r.frame_bytes != FRAME_BYTES[r.mode] or r.frames != _file_frames(len(data),r.mode)
            or not 1 <= r.frames <= MAX_WAV_FRAMES):
        raise ValueError("file integrity or length mismatch")


class _Calibration(BaseModel):
    model_config = ConfigDict(strict=True, allow_inf_nan=False, extra="ignore")
    schema_version: Literal["fireball.hfbench.calibration.v1"] = Field(alias="schema")


class _Reference(_Calibration):
    operation: Literal["generate"]
    seconds: Literal[6]
    sample_rate_hz: Literal[48000]
    wav_b64: EncodedWave


class _Tone(BaseModel):
    model_config = ConfigDict(strict=True, allow_inf_nan=False)
    hz: int
    relative_db: float = Field(ge=-200, le=200)


class _Measurement(_Calibration):
    operation: Literal["analyze"]
    input_channel: int = Field(ge=1, le=2)
    input_rate_hz: Literal[44100,48000]
    first_marker_s: float = Field(ge=-.1)
    marker_score: float = Field(ge=0, le=2)
    carrier_hz: float = Field(ge=-45, le=45)
    clock_ppm: float = Field(ge=-500, le=500)
    tracked_tones: int = Field(ge=8, le=28)
    tone_to_residual_db: float = Field(ge=-120, le=90)
    peak_dbfs: float = Field(ge=-120, le=0)
    rms_dbfs: float = Field(ge=-120, le=6)
    clipped_samples: int = Field(ge=0)
    midband_gain_db: float = Field(ge=-120, le=60)
    ripple_db: float = Field(ge=0)
    weakest_hz: int
    response: list[_Tone] = Field(min_length=28, max_length=28)
    guidance: list[Literal[
        "Samples reached full scale. Reduce gain and repeat.",
        "Less than 6 dB of headroom. Data bursts may clip. Reduce gain.",
        "Low receive level. Check input selection and recording gain.",
        "Large common frequency error. Check tuning and frequency references.",
        "Large sample-rate error. Check audio rates and resampling.",
        "Passband varies by more than 6 dB. Check audio filters or repeat on a stable path.",
        "Weak or unstable fit. Noise, fading or distortion may bias the estimates.",
    ]] = Field(max_length=7)


def _check_calibration(action: str, result: bytes, source: _AudioInfo | None) -> dict:
    if len(result) > 1_000_000:
        raise ValueError("oversized calibration")
    if action == "generate":
        reference = _Reference.model_validate_json(result)
        _, info = _wave(reference.wav_b64, generated=True)
        if info.seconds != reference.seconds:
            raise ValueError("unexpected calibration duration")
        return reference.model_dump(by_alias=True)
    r = _Measurement.model_validate_json(result)
    levels = [p.relative_db for p in r.response]
    if (not source or source.hz != r.input_rate_hz or source.channels < r.input_channel
            or r.first_marker_s + 4.95 > source.seconds or r.clipped_samples > round(source.seconds * source.hz)
            or [p.hz for p in r.response] != list(range(300,3001,100))
            or not _close(median(levels[6:-6]), 0) or not _close(max(levels)-min(levels), r.ripple_db)
            or r.weakest_hz != r.response[levels.index(min(levels))].hz):
        raise ValueError("inconsistent calibration")
    return r.model_dump(by_alias=True)


def _check_report(operation: Operation, options: dict, result: bytes,
                  source: _AudioInfo | None, prior_count: int = 0, payload: bytes | None = None) -> dict:
    if operation == "endurance":
        return check_endurance(result, options, FRAME_BYTES[options["mode"]])
    if operation in CALIBRATION:
        return _check_calibration(CALIBRATION[operation], result, source)
    if len(result) > (MAX_ENCODED + 256_000 if operation != "trial" else 256_000):
        raise ValueError("oversized report")
    r = _REPORTS[operation].model_validate_json(result)
    report = r.model_dump(by_alias=True,exclude_unset=True)
    if r.operation != operation or any(report.get(k) != v for k, v in options.items()):
        raise ValueError("settings mismatch")
    if isinstance(r, _Common):
        expected = options.get("impulse_repair", False)
        if (r.impulse_repair != expected or expected != (r.impulse_repaired_frames is not None)
                or expected and (r.mode != "ofdm256"
                                 or r.impulse_repaired_frames > sum(obs.ok for obs in r.observations))):
            raise ValueError("unexpected impulse recovery")
    if isinstance(r, (_Generated,_Recording,_Receipt)):
        _check_file(r,payload)
    if isinstance(r, _Receipt):
        if (r.confirmed_frames + len(r.missing) != r.frames or sorted(set(r.missing)) != r.missing
                or any(i < 0 or i >= r.frames for i in r.missing)
                or r.confirmed_bytes != r.confirmed_frames * r.frame_bytes
                or r.complete != (not r.missing)
                or bool(r.retry_b64) != (0 < r.confirmed_frames < r.frames)):
            raise ValueError("inconsistent receipt")
        if r.retry_b64:
            _wave(r.retry_b64, generated=True)
        return report
    if (r.payload_bytes != r.frame_bytes * r.frames
            or r.recovered_frames > r.frames or bool(r.tag) != bool(r.frames)
            or r.recovered_bytes != r.frame_bytes * r.recovered_frames
            or r.complete and (not r.frames or r.recovered_frames != r.frames)):
        raise ValueError("unexpected frame totals")
    if isinstance(r, _Simulated):
        overrun = sum(max(0, g.reply_compute_s-r.turnaround_ms/2000) for g in r.rounds)
        if (r.attempts > r.frames * (1 + r.retries) or r.confirmed_frames > r.recovered_frames
                or r.retry_frames != r.attempts - r.frames
                or r.confirmed_bytes != r.frame_bytes * r.confirmed_frames
                or r.complete != (r.confirmed_frames == r.frames)
                or not r.ack_ok <= r.ack_attempts <= len(r.rounds)
                or not _close(r.data_s + r.ack_s + r.turn_s + r.timeout_s, r.seconds)
                or not _close(8 * r.confirmed_bytes / r.seconds, r.goodput_bps)
                or not _close(r.goodput_bps if r.complete else 0., r.completed_bps)
                or not _close(8 * r.confirmed_bytes / (r.seconds + r.cpu_s), r.serial_bps)
                or not _close(r.reply_budget_ms, r.turnaround_ms/2)
                or not _close(r.worst_reply_ms, 1000*max(g.reply_compute_s for g in r.rounds))
                or not _close(r.response_overrun_s, overrun)
                or not _close(sum(g.seconds for g in r.rounds), r.seconds)
                or not _close(sum(g.tx_s for g in r.rounds), r.data_s)
                or not _close(sum(g.reply_s for g in r.rounds), r.ack_s)
                or not _close(sum(g.timeout_s for g in r.rounds), r.timeout_s)
                or not _close(len(r.rounds) * r.turnaround_ms / 1000, r.turn_s)
                or sum(g.attempts for g in r.rounds) != r.attempts
                or sum(g.received for g in r.rounds) != r.recovered_frames
                or sum(g.confirmed for g in r.rounds) != r.confirmed_frames
                or sum(g.ack for g in r.rounds) != r.ack_ok
                or sum(g.reply_s > 0 for g in r.rounds) != r.ack_attempts
                or any(len(g.indices) != g.attempts or any(i < 0 or i >= r.frames for i in g.indices)
                       or g.attempts > r.window or g.received > g.attempts
                       or not _close(g.seconds, g.tx_s + g.reply_s + r.turnaround_ms/1000 + g.timeout_s)
                       or (not g.ack and g.confirmed) or (g.ack and not g.reply_s) for g in r.rounds)):
            raise ValueError("unexpected rate or acknowledgment")
    elif isinstance(r, _Generated):
        if r.complete or r.recovered_frames or r.observations:
            raise ValueError("a generated WAV has no receipt")
        _, source = _wave(r.wav_b64, generated=True)
    elif isinstance(r, _Recording):
        if (not source or source.hz != r.input_rate_hz or r.input_channel > source.channels
                or r.prior_captures != prior_count or (prior_count and not r.reply_b64)
                or bool(r.reply_b64) != (r.transfer_count == 1 and not r.rejected_transfers and r.recovered_frames > 0)):
            raise ValueError("inconsistent capture")
        if r.reply_b64:
            _wave(r.reply_b64, generated=True)
    if source and abs(r.seconds - source.seconds) > .002:
        raise ValueError("unexpected audio duration")
    return report


class _Job:
    """The child owns no devices. Stop it when the initiating desk disconnects."""

    def __init__(self):
        self.cancel = threading.Event()
        self.process: subprocess.Popen | None = None
        self.progress: TurnProgress | None = None

    def stop(self):
        self.cancel.set()
        child = self.process
        if child is not None and child.poll() is None:
            try:
                child.kill()
            except ProcessLookupError:
                pass

    def execute(self, python: Path, operation: Operation, options: dict,
                audio: bytes, earlier: list[bytes], payload: bytes | None) -> bytes:
        module = "hf_ai_modem.hfbench.calibrate" if operation in CALIBRATION else "hf_ai_modem.hfbench"
        args = [str(python), "-I", "-m", module, CALIBRATION.get(operation,operation), "--json"]
        # Rendering a long reference or regenerating up to 63 missing frames
        # takes longer on slower hosts. Other operations retain their budget.
        count = _file_frames(len(payload),options["mode"]) if payload else options.get("frames",0)
        timeout = LONG_WAV_TIMEOUT if operation in ("generate", "receipt") and count > 12 else TIMEOUT
        if operation == "endurance":
            args.insert(2, "-B")
            if self.progress:
                args.append("--progress")
            limits = {32:240, 128:480, 1024:2400} if options["realtime"] else {32:240, 128:240, 1024:600}
            timeout = limits[options["kib"]]
        for key, value in options.items():
            if key in ("realtime", "impulse_repair"):
                if value:
                    args.append("--" + key.replace("_", "-"))
                continue
            flag = "snr" if key == "snr_db" else key.replace("_", "-")
            args.extend([f"--{flag}", str(value)])
        env = {**os.environ, "OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1"}
        # The synthetic endurance run needs no files, directories or devices.
        workspace = nullcontext(python.parent) if operation == "endurance" else tempfile.TemporaryDirectory(prefix="skywave-hf-")
        with workspace as folder:
            # Only recordings use temporary files. The original payload never
            # gets a filename or a second copy on disk.
            if operation == "analyze":
                args.append("--include-file")
            if payload is not None:
                if operation == "receipt":
                    path = Path(folder) / "reply.wav"
                    with path.open("xb") as handle:
                        handle.write(audio)
                    args.extend(["--input",path.name])
                args.extend(["--payload","-"])
            for index, data in enumerate(earlier):
                path = Path(folder) / f"earlier-{index}.wav"
                with path.open("xb") as handle:
                    handle.write(data)
                args.extend(["--earlier", path.name])
            output = self.progress.pipe() if self.progress else nullcontext(subprocess.DEVNULL)
            with output as stderr, subprocess.Popen(
                args, cwd=folder, env=env, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr,
            ) as child:
                self.process = child
                if self.cancel.is_set():
                    self.stop()
                try:
                    stdout, _ = child.communicate(input=payload if payload is not None else audio, timeout=timeout)
                except subprocess.TimeoutExpired as exc:
                    self.stop()
                    child.communicate()
                    if operation == "endurance":
                        raise HTTPException(504, f"Endurance reached its {timeout//60}-minute limit. Try 32 KiB, larger windows or fewer repairs.") from exc
                    raise HTTPException(504, f"The modem took over {timeout//60} minutes. Try fewer frames or a shorter recording.") from exc
                finally:
                    self.process = None
                if self.cancel.is_set():
                    raise HTTPException(499, "Experiment stopped.")
                if child.returncode == 2 and operation == "calibration-capture":
                    raise HTTPException(422, "Calibration not found. Record both chirps and the entire tone interval. Check tuning and input level.")
                if child.returncode == 2 and earlier:
                    raise HTTPException(422, "Each recording must contain one matching transfer. Check the waveform and remove unrelated files.")
                if child.returncode == 2 and operation in ("analyze", "receipt"):
                    raise HTTPException(422, "Fireball could not read this capture. Check the WAV format and selected waveform.")
                if child.returncode:
                    raise HTTPException(503, "Cannot run HF bench. Install a Fireball build with hfbench in the configured environment.")
                return stdout

    def run(self, operation: Operation, body: bytearray) -> dict:
        try:
            options = _INPUTS[operation].model_validate_json(body).model_dump(exclude_none=True)
        except ValidationError as exc:
            raise HTTPException(422, "Check the HF bench options and limits.") from exc
        body.clear()
        if options.get("impulse_repair"):
            if options["mode"] != "ofdm256":
                raise HTTPException(422, "Impulse repair requires OFDM 256-QAM.")
        else:
            options.pop("impulse_repair", None)
        progress_id = options.pop("progress_id", None)
        if operation == "endurance" and options["kib"] not in (32,128,1024):
            raise HTTPException(422, "Use 32 KiB, 128 KiB or 1 MiB.")
        payload = None
        if operation in ("generate","receipt"):
            if ("file_b64" in options) == ("frames" in options):
                raise HTTPException(422, "Choose either synthetic frames or a local test file.")
            if "file_b64" in options:
                try:
                    payload = base64.b64decode(options.pop("file_b64"),validate=True)
                except ValueError as exc:
                    raise HTTPException(422, "Invalid local test file.") from exc
                if not payload or _file_frames(len(payload),options["mode"]) > MAX_WAV_FRAMES:
                    raise HTTPException(422, "The file must fit in 1–64 frames for this waveform.")
        audio = b""
        source = None
        earlier = []
        if operation in ("analyze", "receipt", "calibration-capture"):
            try:
                audio, source = _wave(options.pop("wav_b64"), generated=False)
                total = source.seconds
                for encoded in options.pop("earlier_b64", []):
                    data, info = _wave(encoded, generated=False)
                    total += info.seconds
                    earlier.append(data)
                if total > MAX_BATCH_SECONDS or len(audio)+sum(map(len, earlier)) > MAX_BATCH:
                    raise HTTPException(413, "Combined recordings must fit in 32 MiB and 180 seconds.")
            except _WAVE_ERRORS as exc:
                raise HTTPException(422, "Use a 16-bit PCM WAV, mono or stereo, at 44.1 or 48 kHz, 1–120 s and up to 16 MiB.") from exc
        python = _modem()
        if not python:
            raise HTTPException(503, "Set HF_FIREBALL_PYTHON to your Fireball Python executable and restart Skywave.")
        if not _busy.acquire(blocking=False):
            raise HTTPException(409, "Another modem test is running. Try again once it finishes.")
        try:
            if self.cancel.is_set():
                raise HTTPException(499, "Experiment stopped.")
            if progress_id:
                self.progress = TurnProgress(options, FRAME_BYTES[options["mode"]])
                with _progress_lock:
                    _progress[progress_id] = self.progress
            result = self.execute(python, operation, options, audio, earlier, payload)
            return _check_report(operation, options, result, source, len(earlier), payload)
        except OSError as exc:
            raise HTTPException(503, "Unable to start the configured Fireball Python.") from exc
        except _WAVE_ERRORS as exc:
            raise HTTPException(502, "Fireball returned inconsistent test data. Check the installed version.") from exc
        finally:
            if progress_id:
                with _progress_lock:
                    _progress.pop(progress_id, None)
                self.progress = None
            _busy.release()


@router.post("/status")
def status() -> dict:
    return {"configured": _modem() is not None}


async def _body(request: Request, limit: int) -> bytearray:
    if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
        raise HTTPException(415, "Expected JSON.")
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > limit:
            raise HTTPException(413, "HF bench request exceeds the limit.")
        body.extend(chunk)
    return body


@router.post("/progress")
async def progress(request: Request) -> dict:
    try:
        query = _ProgressQuery.model_validate_json(await _body(request, 128))
    except ValidationError as exc:
        raise HTTPException(422, "Expected one endurance progress ID.") from exc
    # Unknown, expired and not-yet-started requests all look the same. No
    # identifiers appear in URLs, reports, Fireball arguments or snapshots.
    with _progress_lock:
        source = _progress.get(query.progress_id)
        return {"snapshot": source.snapshot() if source else None}


@router.post("/{operation}")
async def bench(operation: Operation, request: Request) -> dict:
    # The fixed allowance covers JSON syntax and independent base64 padding.
    limit = 1024 + {"receipt":MAX_ENCODED+MAX_FILE_ENCODED, "generate":MAX_FILE_ENCODED,
                    "calibration-capture":MAX_ENCODED,
                    "analyze":4*((MAX_BATCH+2)//3)}.get(operation, 0)
    body = await _body(request, limit)
    job = _Job()
    worker = asyncio.create_task(asyncio.to_thread(job.run, operation, body))
    try:
        while not worker.done():
            if await request.is_disconnected():
                job.stop()
            await asyncio.wait([worker], timeout=.25)
        return worker.result()
    finally:
        if not worker.done():
            job.stop()
            worker.cancel()
