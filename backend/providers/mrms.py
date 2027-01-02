"""NOAA MRMS CONUS composite reflectivity, shared by all local map clients."""
from __future__ import annotations

import asyncio
import gzip
import io
import logging
import os
from datetime import datetime, timezone
from pathlib import Path
import tempfile
import time
import zlib

import httpx
import numpy as np

try:
    import eccodes
except Exception:
    eccodes = None

URL = ("https://mrms.ncep.noaa.gov/2D/MergedReflectivityQCComposite/"
       "MRMS_MergedReflectivityQCComposite.latest.grib2.gz")
INTERVAL = 120
HISTORY = 3600
MAX_FRAMES = 31
MAX_AGE = 600
WIDTH, HEIGHT = 7000, 3500
MAX_DOWNLOAD = 32 * 1024 * 1024
LOG = logging.getLogger(__name__)


def _unzip(blob: bytes, limit: int) -> bytes:
    with gzip.GzipFile(fileobj=io.BytesIO(blob)) as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError("Oversized MRMS data")
    return data


def pack_values(values: np.ndarray) -> bytes:
    """North to south, west to east. 0 = missing, 1 = no echo, 2..255 = dBZ * 2 + 64."""
    # Quantize in place to avoid another full float grid in memory.
    missing = (~np.isfinite(values)) | (values < -100) | (values > 95.5)
    no_echo = values == -99
    values *= 2
    values += 64
    np.rint(values, out=values)
    np.clip(values, 2, 255, out=values)
    values[no_echo] = 1
    values[missing] = 0
    return gzip.compress(values.astype(np.uint8), compresslevel=2, mtime=0)


def decode(blob: bytes, previous: int, now: int) -> tuple[int, bytes] | None:
    """Reject unexpected products and scan directions before placing the texture."""
    if eccodes is None:
        raise RuntimeError("ecCodes unavailable")
    raw = _unzip(blob, MAX_DOWNLOAD)
    if not raw.startswith(b"GRIB") or not raw.endswith(b"7777"):
        raise ValueError("Incomplete GRIB message")
    gid = eccodes.codes_new_from_message(raw)
    try:
        def get(key):
            return eccodes.codes_get(gid, key)

        if (get("edition"), get("discipline"), get("parameterCategory"), get("parameterNumber"),
                get("forecastTime")) != (2, 209, 10, 0, 0):
            raise ValueError("Unexpected MRMS product")
        if (get("gridType"), get("Ni"), get("Nj"), get("scanningMode")) != ("regular_ll", WIDTH, HEIGHT, 0):
            raise ValueError("Unexpected MRMS grid")
        if not np.allclose([
            get("latitudeOfFirstGridPointInDegrees"), get("longitudeOfFirstGridPointInDegrees") % 360,
            get("latitudeOfLastGridPointInDegrees"), get("longitudeOfLastGridPointInDegrees") % 360,
            get("iDirectionIncrementInDegrees"), get("jDirectionIncrementInDegrees"),
        ], [54.995, 230.005, 20.005, 299.995, .01, .01], atol=1e-5, rtol=0):
            raise ValueError("Unexpected MRMS geography")
        stamp = int(datetime(*(get(k) for k in ("year", "month", "day", "hour", "minute", "second")),
                             tzinfo=timezone.utc).timestamp())
        if stamp <= previous:
            return None
        if not now - MAX_AGE <= stamp <= now + 60:
            raise ValueError("MRMS timestamp outside live window")
        values = eccodes.codes_get_float_array(gid, "values")
    finally:
        eccodes.codes_release(gid)
    if values.size != WIDTH * HEIGHT:
        raise ValueError("Truncated MRMS grid")
    return stamp, pack_values(values)


class RadarCache:
    """One producer per Skywave server. Readers only ever see complete frames."""

    def __init__(self, directory: Path | None = None):
        self.directory = directory or Path.home() / ".hf-signal-lab" / "mrms_cache"
        self.times: list[int] = []
        self.latest: bytes | None = None
        self.modified = ""
        # Zero tells viewers the first scan or a scheduled update is in progress.
        self.next_check: float | None = 0.0

    def _path(self, stamp: int) -> Path:
        return self.directory / f"mrms_{stamp}.bin.gz"

    def _files(self) -> list[int]:
        return sorted(int(p.name[5:15]) for p in self.directory.glob("mrms_??????????.bin.gz")
                      if p.name[5:15].isdigit())

    def restore(self, now: int) -> tuple[list[int], bytes | None]:
        stamps = [s for s in self._files() if now - HISTORY <= s <= now + 60][-MAX_FRAMES:]
        while stamps:
            try:
                data = self._path(stamps[-1]).read_bytes()
                if len(_unzip(data, WIDTH * HEIGHT)) == WIDTH * HEIGHT:
                    return stamps, data
            except (OSError, EOFError, ValueError, zlib.error):
                pass
            stamps.pop()
        return [], None

    def _persist(self, stamp: int, data: bytes) -> None:
        self.directory.mkdir(exist_ok=True, parents=True)
        f = tempfile.NamedTemporaryFile(dir=self.directory, delete=False, suffix=".part")
        temp = Path(f.name)
        try:
            with f:
                f.write(data)
            os.replace(temp, self._path(stamp))
        finally:
            temp.unlink(missing_ok=True)
        for old in self._files():
            if old < self.times[0]:
                self._path(old).unlink(missing_ok=True)

    async def refresh(self, client: httpx.AsyncClient) -> None:
        headers = {"If-Modified-Since": self.modified} if self.modified else {}
        async with client.stream("GET", URL, headers=headers, timeout=25) as response:
            if response.status_code == 304:
                return
            response.raise_for_status()
            blob = bytearray()
            async for chunk in response.aiter_bytes():
                blob.extend(chunk)
                if len(blob) > MAX_DOWNLOAD:
                    raise ValueError("Oversized MRMS download")
        prev = self.times[-1] if self.times else 0
        frame = await asyncio.to_thread(decode, bytes(blob), prev, int(time.time()))
        self.modified = response.headers.get("last-modified", "")
        if frame is None:
            return
        stamp, data = frame
        self.times = ([s for s in self.times if s >= stamp - HISTORY] + [stamp])[-MAX_FRAMES:]
        self.latest = data
        try:
            await asyncio.to_thread(self._persist, stamp, data)
        except OSError:
            LOG.warning("MRMS disk cache unavailable, using memory", exc_info=True)
            self.times = [stamp]

    async def run(self, client: httpx.AsyncClient) -> None:
        try:
            self.times, self.latest = await asyncio.to_thread(self.restore, int(time.time()))
        except OSError:
            LOG.warning("Unable to restore MRMS history", exc_info=True)
        if eccodes is None:
            self.next_check = None
            return
        while True:
            deadline = time.monotonic() + INTERVAL
            self.next_check = 0.0
            try:
                await self.refresh(client)
            except Exception as exc:
                LOG.warning("MRMS update failed, retaining last good scan: %s", exc)
            remaining = max(0, deadline - time.monotonic())
            self.next_check = time.time() + remaining
            await asyncio.sleep(remaining)

    def status(self) -> dict:
        now = time.time()
        return {"times": [s for s in self.times if now - HISTORY <= s <= now + 60],
                "max_age_s": MAX_AGE, "next_check": self.next_check}

    async def read(self, stamp: int) -> bytes | None:
        if stamp not in self.times:
            return None
        if stamp == self.times[-1]:
            return self.latest
        try:
            return await asyncio.to_thread(self._path(stamp).read_bytes)
        except OSError:
            return None
