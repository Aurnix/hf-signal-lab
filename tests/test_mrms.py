"""Exercise MRMS decoding and the shared radar cache without contacting NOAA."""
import asyncio
from datetime import datetime, timezone
import gzip
from types import SimpleNamespace

import httpx
import numpy as np
import pytest

from backend.providers import mrms


def test_decode_grid_and_sentinels(monkeypatch):
    now = int(datetime(2026, 2, 3, 4, 5, 6, tzinfo=timezone.utc).timestamp())
    keys = dict(edition=2, discipline=209, parameterCategory=10, parameterNumber=0, forecastTime=0,
                gridType="regular_ll", Ni=4, Nj=2, scanningMode=0,
                latitudeOfFirstGridPointInDegrees=54.995, longitudeOfFirstGridPointInDegrees=-129.995,
                latitudeOfLastGridPointInDegrees=20.005, longitudeOfLastGridPointInDegrees=299.995,
                iDirectionIncrementInDegrees=.01, jDirectionIncrementInDegrees=.01,
                year=2026, month=2, day=3, hour=4, minute=5, second=6)
    released = []
    monkeypatch.setattr(mrms, "WIDTH", 4)
    monkeypatch.setattr(mrms, "HEIGHT", 2)
    monkeypatch.setattr(mrms, "eccodes", SimpleNamespace(
        codes_new_from_message=lambda _: keys, codes_get=dict.__getitem__, codes_release=released.append,
        codes_get_float_array=lambda *_: np.array([-999, -99, np.nan, -10, 0, 20.5, 50, 95.5], dtype="f")))
    blob = gzip.compress(b"GRIB7777")
    stamp, data = mrms.decode(blob, 0, now)
    assert stamp == now
    assert list(gzip.decompress(data)) == [0, 1, 0, 44, 64, 105, 164, 255]
    assert mrms.decode(blob, stamp, now) is None
    with pytest.raises(ValueError, match="timestamp"):
        mrms.decode(blob, 0, now + 601)
    keys["scanningMode"] = 64
    with pytest.raises(ValueError, match="grid"):
        mrms.decode(blob, 0, now)
    keys["parameterNumber"] = 1
    with pytest.raises(ValueError, match="product"):
        mrms.decode(blob, 0, now)
    assert len(released) == 5


def test_cache_age_conditional_requests_and_restart(tmp_path, monkeypatch):
    stamp = 1800000000
    data = gzip.compress(b"abcd")
    modified = "Mon, 11 Jan 2027 12:00:00 GMT"
    requests = []
    statuses = iter([200, 304, 503])

    def respond(request):
        requests.append(request)
        return httpx.Response(next(statuses), headers={"Last-Modified": modified}, content=b"fixture")

    monkeypatch.setattr(mrms, "decode", lambda *_: (stamp, data))
    monkeypatch.setattr(mrms, "WIDTH", 2)
    monkeypatch.setattr(mrms, "HEIGHT", 2)
    cache = mrms.RadarCache(tmp_path)

    async def check():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            await cache.refresh(client)
            await cache.refresh(client)
            with pytest.raises(httpx.HTTPStatusError):
                await cache.refresh(client)
        assert cache.times == [stamp]
        assert await cache.read(stamp) == data
        assert await cache.read(stamp + 1) is None
        assert requests[1].headers["If-Modified-Since"] == modified
        cache._path(stamp + 1).write_bytes(b"bad")
        assert mrms.RadarCache(tmp_path).restore(stamp + 5) == ([stamp], data)
        assert cache.restore(stamp + mrms.HISTORY + 1) == ([], None)

    asyncio.run(check())


def test_bounded_history_and_disk_reads(tmp_path, monkeypatch):
    cache = mrms.RadarCache(tmp_path)
    now = 1800000000
    frames = iter((now + n * 120, gzip.compress(bytes([n]))) for n in range(34))
    monkeypatch.setattr(mrms, "decode", lambda *_: next(frames))

    async def check():
        transport = httpx.MockTransport(lambda _: httpx.Response(200, content=b"ok"))
        async with httpx.AsyncClient(transport=transport) as client:
            for _ in range(34):
                await cache.refresh(client)
        assert len(cache.times) == mrms.MAX_FRAMES
        assert cache._files() == cache.times
        assert gzip.decompress(await cache.read(cache.times[0])) == bytes([3])
        assert await cache.read(now) is None

    asyncio.run(check())


def test_polling_accounts_for_download_time_and_continues_on_failure(tmp_path, monkeypatch):
    cache = mrms.RadarCache(tmp_path)
    clock = [1800000000]
    starts = []

    async def refresh(_):
        starts.append(clock[0])
        assert cache.status()["next_check"] == 0
        clock[0] += 5
        if len(starts) == 1:
            raise httpx.ReadTimeout("upstream timed out")

    async def sleep(delay):
        assert delay == 115
        clock[0] += delay
        assert cache.status()["next_check"] == clock[0]
        if len(starts) == 2:
            raise asyncio.CancelledError

    monkeypatch.setattr(cache, "refresh", refresh)
    monkeypatch.setattr(mrms, "eccodes", object())
    monkeypatch.setattr(mrms, "time", SimpleNamespace(time=lambda: clock[0], monotonic=lambda: clock[0]))
    monkeypatch.setattr(mrms, "asyncio", SimpleNamespace(to_thread=asyncio.to_thread, sleep=sleep))
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(cache.run(None))
    assert starts == [1800000000, 1800000120]


def test_local_api_reads_only_cached_scans(tmp_path, monkeypatch):
    from backend.main import app
    cache = mrms.RadarCache(tmp_path)
    stamp = int(mrms.time.time())
    cache.times = [stamp]
    cache.latest = gzip.compress(b"sample")
    monkeypatch.setattr(app.state, "mrms", cache, raising=False)

    async def check():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://local") as client:
            status = await client.get("/api/radar/mrms")
            assert status.json()["times"] == [stamp]
            assert status.headers["cache-control"] == "no-store"
            result = await client.get(f"/api/radar/mrms/{stamp}")
            assert result.content == b"sample"
            assert result.headers["content-encoding"] == "gzip"
            assert "immutable" in result.headers["cache-control"]
            assert (await client.get("/api/radar/mrms/1")).status_code == 404

    asyncio.run(check())
