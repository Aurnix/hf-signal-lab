import asyncio
import pytest
from fastapi.testclient import TestClient
from backend.main import app
from backend.providers import rig

BASE = "http://127.0.0.1:18767"
HEADERS = {"Origin": BASE, "X-Skywave": "radio"}


def request(headers=HEADERS, host="127.0.0.1"):
    client = TestClient(app, base_url=BASE, client=(host, 32100))
    return client.post("/api/radio/snapshot", headers=headers)


@pytest.fixture
def exchange(monkeypatch):
    sent = []
    responses = []

    class Writer:
        def write(self, data):
            sent.append(data)

        async def drain(self):
            pass

        def close(self):
            sent.append("closed")

    async def connect(host, port, limit):
        assert (host, port, limit) == ("127.0.0.1", 4532, 128)
        reader = asyncio.StreamReader(limit=limit)
        reader.feed_data(responses.pop())
        reader.feed_eof()
        return reader, Writer()

    monkeypatch.setattr(rig.asyncio, "open_connection", connect)
    return sent, responses


@pytest.mark.parametrize("meter,expected", [(b"0", 0), (b"-28", -28), (b"RPRT -11", None)])
def test_snapshot(exchange, meter, expected):
    sent, responses = exchange
    responses.append(b"14225000.0\nUSB\n2400\n" + meter + b"\n")
    result = request()
    assert result.status_code == 200
    assert result.headers["cache-control"] == "no-store"
    assert result.json()["strength_db_s9"] == expected
    assert result.json()["passband_hz"] == 2400
    assert result.json()["mode"] == "USB"
    assert result.json()["hz"] == 14225000
    assert sent == [b"f\n", b"m\n", b"l STRENGTH\n", "closed"]


def test_no_remote_or_implicit_reads(exchange):
    assert request({}).status_code == 403
    assert request({**HEADERS, "Origin": "https://example.org"}).status_code == 403
    assert request(host="192.0.2.2").status_code == 403
    assert exchange[0] == []


def test_bad_protocol_stops_early(exchange):
    sent, responses = exchange
    responses.append(b"RPRT -1\n")
    assert request().status_code == 502
    assert sent == [b"f\n", "closed"]
    responses.append(b"7100000\nLSB\n2400\nnan\n")
    assert request().status_code == 502
