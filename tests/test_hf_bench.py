"""No station data, PTT or external services required."""
import asyncio
from array import array
import base64
import hashlib
import io
import json
import os
import random
from pathlib import Path
import subprocess
import sys
import threading
import wave
import zlib

from fastapi.testclient import TestClient
import pytest

from backend.mail_app import create_app
from backend.main import app
from backend.providers import hf_bench as bench, network

BASE = "http://127.0.0.1:8766"
URL = "/api/hf-bench/"
HEADERS = {"origin": BASE, "sec-fetch-site": "same-origin", "x-signal-lab": "network"}
TX = dict(mode="ofdm256", seed=42, frames=2)
PLAN = dict(**TX, channel="stable", snr_db=32, window=2, turnaround_ms=550, retries=1, impulses_per_s=0)


def pcm(hz=48000, channels=1, width=2, duration=2):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as fh:
        fh.setparams((channels, width, hz, 0, "NONE", "not compressed"))
        fh.writeframes(bytes(int(hz * duration) * width * channels))
    return buf.getvalue()


def encoded(raw):
    return base64.b64encode(raw).decode("ascii")


def report(op):
    if op == "receipt":
        return dict(schema="fireball.hfbench.v1", operation=op, **TX, frame_bytes=1800,
                    tag="0123456789abcdef", confirmed_frames=1, confirmed_bytes=1800,
                    complete=False, missing=[1], retry_b64=encoded(pcm()))
    r = dict(schema="fireball.hfbench.v1", sample_rate_hz=48000, mode="ofdm256",
             operation=op, center_hz=1650, bandwidth_hz=2700, frame_bytes=1800, frame_s=1.,
             frames=2, payload_bytes=3600, tag="0123456789abcdef", peak_dbfs=-2.,
             rms_dbfs=-10., papr_db=8., clip_pct=0., cfo_hz=None, evm_pct=None,
             occupied_99_hz=2500., cpu_s=2., recovered_frames=2, recovered_bytes=3600,
             complete=True, seconds=2., observations=[])
    if op == "trial":
        r.update(**PLAN, seconds=2.8, attempts=2, confirmed_frames=2, confirmed_bytes=3600,
                 data_s=2., ack_s=.25, turn_s=.55, timeout_s=0., ack_attempts=1, ack_ok=1,
                 goodput_bps=28800/2.8, completed_bps=28800/2.8,
                 reply_budget_ms=275., worst_reply_ms=1025., response_overrun_s=.75, max_sync_error_ms=1.,
                 serial_bps=28800/4.8, tx_compute_s=.3, rx_compute_s=1., feedback_compute_s=.1,
                 slowest_rx_ratio=.5, slowest_tx_ratio=.15, retry_frames=0,
                 rounds=[dict(attempts=2, received=2, confirmed=2, ack=True, seconds=2.8,
                              indices=[0,1], tx_s=2., reply_s=.25, timeout_s=0., rx_compute_s=1.,
                              reply_compute_s=1.025)])
    elif op == "generate":
        r.update(seed=42, recovered_frames=0, recovered_bytes=0, complete=False, wav_b64=encoded(pcm()))
    elif op == "analyze":
        r.update(input_channel=2, input_rate_hz=44100, transfer_count=1, rejected_transfers=0, prior_captures=0,
                 reply_b64=encoded(pcm()),
                 observations=[dict(index=i, start_s=i, ok=True, cfo_hz=.5, evm_pct=2) for i in range(2)])
    return r


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setattr(network, "ROOT", tmp_path / "profiles")
    monkeypatch.setenv("HF_FIREBALL_PYTHON", sys.executable)
    yield TestClient(app, base_url=BASE, headers=HEADERS, client=("127.0.0.1", 35000))
    assert not network.ROOT.exists()
    assert not bench._busy.locked()


def test_router_both_apps_checks_origin_without_opening_a_station(client, monkeypatch):
    with TestClient(create_app(), base_url=BASE, headers=HEADERS, client=("127.0.0.1", 35000)) as focused:
        for c in (client, focused):
            response = c.post(URL+"status")
            assert response.json() == {"configured": True}
            assert response.headers["cache-control"] == "no-store"
            for headers in ({"origin": "null"}, {"host": "test.invalid"},
                            {"x-signal-lab": ""}, {"sec-fetch-site": "cross-site"}):
                expected = 400 if c is focused and "host" in headers else 403
                assert c.post(URL+"trial", headers=headers, json=PLAN).status_code == expected
    outside = TestClient(app, base_url=BASE, headers=HEADERS, client=("192.0.2.30", 50100))
    assert outside.post(URL+"status").status_code == 403
    monkeypatch.setenv("HF_FIREBALL_PYTHON", "relative.exe")
    assert client.post(URL+"status").json() == {"configured": False}
    assert client.post(URL+"trial", json=PLAN).status_code == 503


def test_reject_unknown_commands_flags_and_unbounded_inputs(client, monkeypatch):
    monkeypatch.setattr(bench._Job, "execute", lambda *a: pytest.fail("unexpected process"))
    assert client.post(URL+"trial", content=b"{}").status_code == 415
    assert client.post(URL+"trial", json={"x":"x"*1024}).status_code == 413
    assert client.post(URL+"record", json=PLAN).status_code == 422
    assert client.post(URL+"generate", json={**TX, "frames":65}).status_code == 422
    for fields in (dict(mode="ofdm256 --ptt"), dict(file="sample.wav"), dict(turnaround_ms=-1),
                   dict(snr_db=True), dict(snr_db=46), dict(seed=2**31), dict(frames=33),
                   dict(retries=4), dict(window=13), dict(channel="other"), dict(frames="8"),
                   dict(impulses_per_s=51)):
        assert client.post(URL+"trial", json={**PLAN, **fields}).status_code == 422
    for data in (b"bad"*100, pcm()[:-5], pcm(8000), pcm(channels=3), pcm(width=1), pcm(duration=.5)):
        assert client.post(URL+"analyze", json={"mode":"sc64", "wav_b64":encoded(data)}).status_code == 422
        assert client.post(URL+"receipt", json={**TX, "wav_b64":encoded(data)}).status_code == 422
    for bad in (dict(seed="1"), dict(frames=65), dict(earlier="local.wav"), dict(retry_output="path.wav")):
        assert client.post(URL+"receipt", json={**TX,"wav_b64":encoded(pcm()),**bad}).status_code == 422
    audio = encoded(pcm())
    for bad in (dict(earlier_b64=[audio]*3), dict(earlier_b64=[audio, "bad"*500]), dict(filename="input.wav"),
                dict(earlier=["local.wav"]), dict(earlier_b64=[encoded(pcm(8000))])):
        assert client.post(URL+"analyze", json=dict(mode="sc64",wav_b64=audio,**bad)).status_code == 422
    joined = dict(mode="sc64",wav_b64=audio,earlier_b64=[audio])
    monkeypatch.setattr(bench,"MAX_BATCH_SECONDS",3)
    assert client.post(URL+"analyze",json=joined).status_code == 413
    monkeypatch.setattr(bench,"MAX_BATCH_SECONDS",180)
    monkeypatch.setattr(bench,"MAX_BATCH",len(pcm())+1)
    assert client.post(URL+"analyze",json=joined).status_code == 413


@pytest.mark.parametrize("expected",[200,422,504])
def test_private_earlier_files_are_removed_on_success_failure_and_timeout(client, monkeypatch, expected):
    stereo = pcm(44100,2)
    first, second = pcm(), pcm(44100)
    folders = []

    class Child:
        returncode = None

        def __init__(self, args, **opts):
            assert args[4:] == ["analyze","--json","--mode","ofdm256","--include-file",
                                "--earlier","earlier-0.wav","--earlier","earlier-1.wav"]
            cwd = Path(opts["cwd"])
            folders.append(cwd)
            assert sorted(f.name for f in cwd.iterdir()) == ["earlier-0.wav","earlier-1.wav"]
            assert (cwd/"earlier-0.wav").read_bytes() == first
            assert (cwd/"earlier-1.wav").read_bytes() == second

        def __enter__(self):
            return self

        def __exit__(self,*_):
            pass

        def poll(self):
            return self.returncode

        def kill(self):
            self.returncode = -1

        def communicate(self, input=None, timeout=None):
            if self.returncode == -1:
                return b"", None
            assert input == stereo
            if expected == 504:
                raise subprocess.TimeoutExpired("hfbench", timeout)
            self.returncode = 2 if expected == 422 else 0
            return json.dumps({**report("analyze"), "prior_captures":2}).encode(), None

    monkeypatch.setattr(bench.subprocess,"Popen",Child)
    response = client.post(URL+"analyze", json=dict(mode="ofdm256", wav_b64=encoded(stereo),
                                                    earlier_b64=[encoded(first),encoded(second)]))
    assert response.status_code == expected
    assert len(folders)==1 and not folders[0].exists()


def test_subprocess_is_bounded_and_receives_raw_wav_only_for_analysis(client, monkeypatch):
    stereo = pcm(hz=44100, channels=2)

    class Child:
        returncode = 0

        def __init__(self, args, **opts):
            self.op = args[4]
            assert args[:4] == [sys.executable, "-I", "-m", "hf_ai_modem.hfbench"]
            assert args[5:8] == ["--json","--mode","ofdm256"]
            assert opts["stdin"] == subprocess.PIPE and opts["stdout"] == subprocess.PIPE
            assert opts["stderr"] == subprocess.DEVNULL and not opts.get("shell")
            assert not list(Path(opts["cwd"]).iterdir())
            if self.op == "trial":
                assert args[8:] == ["--seed","42","--frames","2","--channel","stable","--snr","32",
                                    "--window","2","--turnaround-ms","550","--retries","1","--impulses-per-s","0"]
            if self.op == "analyze":
                assert args[8:] == ["--include-file"]
            if self.op == "receipt":
                assert args[8:] == ["--seed","42","--frames","2"]

        def __enter__(self):
            return self

        def __exit__(self, *_):
            pass

        def communicate(self, input, timeout):
            assert timeout == 180 and input == (stereo if self.op in ("analyze", "receipt") else b"")
            return json.dumps({**report(self.op), "private":"hidden"}).encode(), None

    monkeypatch.setattr(bench.subprocess, "Popen", Child)
    for op, options in [("trial",PLAN), ("generate",TX), ("analyze",dict(mode="ofdm256",wav_b64=encoded(stereo))),
                        ("receipt",dict(**TX,wav_b64=encoded(stereo)))]:
        response = client.post(URL+op, json=options)
        assert response.status_code == 200, response.text[:180]
        assert response.json() == report(op)
        assert response.headers["cache-control"] == "no-store"


def test_cannot_misreport_confirmation_or_rate(client, monkeypatch):
    data = {}
    monkeypatch.setattr(bench._Job,"execute",lambda *a:json.dumps(data).encode())
    for bad in (dict(goodput_bps=20_000), dict(confirmed_frames=1), dict(mode="sc64"),
                dict(confirmed_bytes=3700), dict(recovered_frames=0), dict(ack_ok=0),
                dict(data_s=float("inf")), dict(timeout_s=-1), dict(attempts=4),
                dict(schema="other"), dict(tag=""), dict(rounds=[]), dict(worst_reply_ms=0.),
                dict(reply_budget_ms=550.), dict(response_overrun_s=0.), dict(completed_bps=0.)):
        data = {**report("trial"), **bad}
        assert client.post(URL+"trial", json=PLAN).status_code == 502
    for bad in (dict(wav_b64=encoded(pcm(44100))), dict(seconds=10.), dict(complete=True)):
        data = {**report("generate"), **bad}
        assert client.post(URL+"generate", json=TX).status_code == 502
    stereo = encoded(pcm(44100,2))
    for bad in (dict(seconds=4.), dict(input_rate_hz=48000), dict(input_channel=3), dict(reply_b64=None),
                dict(prior_captures=1),dict(transfer_count=2),dict(rejected_transfers=1),dict(reply_b64=encoded(pcm(44100)))):
        data = {**report("analyze"), **bad}
        assert client.post(URL+"analyze",json={"mode":"ofdm256","wav_b64":stereo}).status_code == 502
    for bad in (dict(confirmed_frames=2), dict(confirmed_bytes=0), dict(complete=True), dict(missing=[9]),
                dict(missing=[0,0]), dict(missing=[]), dict(retry_b64=None), dict(seed=2),
                dict(retry_b64=encoded(pcm(44100)))):
        data = {**report("receipt"), **bad}
        assert client.post(URL+"receipt",json={**TX,"wav_b64":stereo}).status_code == 502


def test_local_file_input_requires_exactly_one_source_and_enforces_mode_capacity(client, monkeypatch):
    monkeypatch.setattr(bench._Job,"execute",lambda *a:pytest.fail("unexpected process"))
    for op in ("generate","receipt"):
        for mode,block in bench.FRAME_BYTES.items():
            fields = dict(mode=mode,seed=42)
            if op=="receipt":
                fields["wav_b64"] = encoded(pcm())
            for invalid in ({},dict(file_b64=""),dict(file_b64="%%%%"),dict(file_b64="YQ==",frames=1),
                            dict(file_b64="YQ==",filename="abc"),dict(file_b64="YQ==",payload="path"),
                            dict(file_b64=encoded(bytes(64*block-27)))):
                assert client.post(URL+op,json={**fields,**invalid}).status_code == 422
    assert client.post(URL+"trial",json={**PLAN,"file_b64":"YQ=="}).status_code == 422
    assert client.post(URL+"analyze",json=dict(mode="sc64",file_b64="YQ==",wav_b64=encoded(pcm()))).status_code == 422


def test_local_file_bridge_verifies_digest_and_keeps_names_and_paths_private(client, monkeypatch):
    raw = bytes(range(256))*8
    clip = pcm(44100,2)
    attrs = dict(file_bytes=len(raw),file_tag=hashlib.blake2s(raw,digest_size=16).hexdigest(),frame_bytes=1925)
    fields = dict(mode="ofdm256",seed=42,file_b64=encoded(raw))
    folders = []

    class Child:
        returncode = 0

        def __init__(self,args,**opts):
            self.op = args[4]
            folder = Path(opts["cwd"])
            folders.append(folder)
            cmd = ["--json","--mode","ofdm256","--seed","42"]
            if self.op=="receipt":
                assert [f.name for f in folder.iterdir()] == ["reply.wav"]
                assert (folder/"reply.wav").read_bytes() == clip
                cmd += ["--input","reply.wav"]
            else:
                assert not list(folder.iterdir())
            assert args[5:] == cmd + ["--payload","-"]

        def __enter__(self):
            return self

        def __exit__(self,*_):
            pass

        def communicate(self,input,timeout):
            assert input==raw and timeout==180
            data = {**report(self.op),**attrs,"filename":"ignored","file_b64":encoded(raw)}
            data.update({"confirmed_bytes":1925} if self.op=="receipt" else {"payload_bytes":3850})
            return json.dumps(data).encode(),None

    monkeypatch.setattr(bench.subprocess,"Popen",Child)
    for op,opts in (("generate",fields),("receipt",dict(**fields,wav_b64=encoded(clip)))):
        response = client.post(URL+op,json=opts)
        assert response.status_code==200 and response.json()["file_bytes"]==len(raw)
        assert "filename" not in response.json() and "file_b64" not in response.json()
        assert not folders[-1].exists()
    r = {**report("analyze"),**attrs,"file_b64":encoded(raw),"payload_bytes":3850,"recovered_bytes":3850}
    change = {}
    monkeypatch.setattr(bench._Job,"execute",lambda *a:json.dumps({**r,**change}).encode())
    capture = dict(mode="ofdm256",wav_b64=encoded(clip))
    assert client.post(URL+"analyze",json=capture).json()==r
    for change in (dict(file_tag="0"*32),dict(file_bytes=1),dict(file_b64=None),dict(file_b64="%%%="),
                   dict(complete=False),dict(transfer_count=2,reply_b64=None),dict(rejected_transfers=1,reply_b64=None)):
        assert client.post(URL+"analyze",json=capture).status_code==502


def test_impulse_repair_requires_ofdm256_and_consistent_diagnostics(client, monkeypatch):
    for mode in ("sc256","sc64","ofdm64"):
        r=client.post(URL+"trial",json={**PLAN,"mode":mode,"impulse_repair":True})
        assert r.status_code == 422 and "256" in r.text
    for value in (1,"true",None):
        assert client.post(URL+"trial",json={**PLAN,"impulse_repair":value}).status_code == 422
    row=report("trial")
    monkeypatch.setattr(bench._Job,"execute",lambda *args:json.dumps(row).encode())
    assert client.post(URL+"trial",json={**PLAN,"impulse_repair":True}).status_code == 502
    row.update(impulse_repair=True,impulse_repaired_frames=999)
    assert client.post(URL+"trial",json={**PLAN,"impulse_repair":True}).status_code == 502
    assert client.post(URL+"trial",json=PLAN).status_code == 502


@pytest.mark.skipif(not os.getenv("SKYWAVE_TEST_MODEM"), reason="requires installed Fireball")
def test_installed_impulse_repair_in_both_receivers(client, monkeypatch):
    monkeypatch.setenv("HF_FIREBALL_PYTHON",os.environ["SKYWAVE_TEST_MODEM"])
    payload = {**PLAN,"channel":"skywave","impulses_per_s":2,"impulse_repair":True,
               "frames":12,"window":12,"seed":31291}
    trial=client.post(URL+"trial",json=payload)
    assert trial.status_code==200,trial.text[:150]
    result=trial.json()
    assert result["impulse_repair"] and result["impulse_repaired_frames"]>0
    generated=client.post(URL+"generate",json=TX).json()
    read=client.post(URL+"analyze",json={"mode":"ofdm256","wav_b64":generated["wav_b64"],"impulse_repair":True})
    assert read.status_code==200,read.text[:150]
    assert read.json()["complete"] and read.json()["impulse_repaired_frames"]==0
    del payload["frames"]
    long=client.post(URL+"endurance",json={**payload,"kib":32,"retries":3})
    assert long.status_code==200,long.text[:180]
    result=long.json()
    assert result["impulse_repair"] and result["impulse_repaired_frames"]==sum(
        l["impulse_repaired_frames"] for l in result["legs"])


@pytest.mark.skipif(not os.getenv("SKYWAVE_TEST_MODEM"), reason="requires installed Fireball")
def test_installed_compressed_file_repaired_without_recompression(client,monkeypatch):
    monkeypatch.setenv("HF_FIREBALL_PYTHON",os.environ["SKYWAVE_TEST_MODEM"])
    payload = zlib.compress(random.Random(93).randbytes(2200))
    source = dict(mode="ofdm256",seed=745,file_b64=encoded(payload))

    def post(op,**data):
        r = client.post(URL+op,json=data)
        assert r.status_code==200, r.text[:120]
        return r.json()

    ref = post("generate",**source)
    assert ref["frames"]==2 and ref["payload_bytes"]==2*1925 and ref["file_bytes"]==len(payload)
    assert ref["file_tag"] == hashlib.blake2s(payload,digest_size=16).hexdigest()
    first = io.BytesIO()
    with wave.open(io.BytesIO(base64.b64decode(ref["wav_b64"])),"rb") as original, wave.open(first,"wb") as target:
        target.setparams(original.getparams())
        target.writeframes(original.readframes(round((.7+ref["frame_s"])*48000)))
    partial = post("analyze",mode=ref["mode"],wav_b64=encoded(first.getvalue()))
    assert not partial["complete"] and not {"file_bytes","file_tag","file_b64"} & partial.keys()
    gaps = post("receipt",**source,wav_b64=partial["reply_b64"])
    assert gaps["missing"]==[1] and gaps["file_tag"]==ref["file_tag"]
    wrong = post("receipt",**{**source,"file_b64":encoded(payload[::-1])},wav_b64=partial["reply_b64"])
    assert not wrong["confirmed_frames"] and not wrong["retry_b64"]
    restored = post("analyze",mode=ref["mode"],wav_b64=gaps["retry_b64"],earlier_b64=[encoded(first.getvalue())])
    assert restored["complete"] and base64.b64decode(restored["file_b64"])==payload
    assert restored["file_tag"]==ref["file_tag"] and restored["file_bytes"]==len(payload)
    final = post("receipt",**source,wav_b64=restored["reply_b64"])
    assert final["complete"] and final["file_bytes"]==len(payload) and final["tag"]==ref["tag"]


def test_failed_delivery_is_data_and_does_not_inflate_the_rate(client, monkeypatch):
    incomplete = {**report("trial"), "confirmed_bytes":0, "confirmed_frames":0, "ack_ok":0,
                  "goodput_bps":0., "completed_bps":0., "complete":False, "serial_bps":0.,
                  "rounds":[{**report("trial")["rounds"][0],"confirmed":0,"ack":False}]}
    monkeypatch.setattr(bench._Job,"execute",lambda *a:json.dumps(incomplete).encode())
    with bench._busy:
        assert client.post(URL+"trial",json=PLAN).status_code == 409
    assert client.post(URL+"trial",json=PLAN).json() == incomplete


def test_calibration_uses_only_json_and_pcm_and_checks_measurements(client, monkeypatch):
    schema = "fireball.hfbench.calibration.v1"
    raw = pcm(duration=6)
    generate = dict(schema=schema, operation="generate", sample_rate_hz=48000, seconds=6, wav_b64=encoded(raw))
    measure = dict(schema=schema, operation="analyze", input_channel=1, input_rate_hz=48000,
                   first_marker_s=.5, marker_score=.8, carrier_hz=-3., clock_ppm=15., tracked_tones=28,
                   tone_to_residual_db=45., peak_dbfs=-9., rms_dbfs=-18., clipped_samples=0,
                   midband_gain_db=-2., ripple_db=5., weakest_hz=300, guidance=[],
                   response=[dict(hz=hz,relative_db=-5. if hz==300 else 0.) for hz in range(300,3001,100)])
    change = {}

    class Calibration:
        returncode = 0

        def __init__(self, args, **opts):
            self.op = args[4]
            assert args == [sys.executable,"-I","-m","hf_ai_modem.hfbench.calibrate",self.op,"--json"]
            assert not list(Path(opts["cwd"]).iterdir())

        def __enter__(self):
            return self

        def __exit__(self,*_):
            pass

        def communicate(self,input,timeout):
            assert input == (raw if self.op=="analyze" else b"")
            data = measure if self.op=="analyze" else generate
            return json.dumps({**data,**change,"ignored":"private"}).encode(),None

    monkeypatch.setattr(bench.subprocess,"Popen",Calibration)
    create, inspect = URL+"calibration-reference", URL+"calibration-capture"
    source = dict(wav_b64=encoded(raw))
    assert client.post(create,json={"output":"any.wav"}).status_code == 422
    assert client.post(inspect,json={**source,"input":"path.wav"}).status_code == 422
    assert client.post(inspect,json=dict(wav_b64=encoded(pcm(8000)))).status_code == 422
    assert client.post(create,json={}).json() == generate
    assert client.post(inspect,json=source).json() == measure
    for change in (dict(ripple_db=0.),dict(response=measure["response"][:-1]),dict(input_channel=2),
                   dict(weakest_hz=900),dict(guidance=["unexpected"]),dict(clock_ppm=float("nan")),
                   dict(input_rate_hz=44100),dict(marker_score=4.),dict(tracked_tones=50)):
        assert client.post(inspect,json=source).status_code == 502
    change = dict(wav_b64=encoded(pcm()))
    assert client.post(create,json={}).status_code == 502


@pytest.mark.skipif(not os.getenv("SKYWAVE_TEST_MODEM"), reason="requires installed Fireball")
def test_installed_calibration_reference_and_capture(client, monkeypatch):
    monkeypatch.setenv("HF_FIREBALL_PYTHON", os.environ["SKYWAVE_TEST_MODEM"])
    created = client.post(URL+"calibration-reference",json={})
    assert created.status_code == 200, created.text[:150]
    recording = client.post(URL+"calibration-capture",json=dict(wav_b64=created.json()["wav_b64"]))
    assert recording.status_code == 200, recording.text[:150]
    r = recording.json()
    assert len(r["response"]) == r["tracked_tones"] == 28
    assert r["ripple_db"] < .1 and not r["guidance"] and abs(r["clock_ppm"]) < 1
    assert abs(r["carrier_hz"]) < .1 and not r["clipped_samples"]
    assert not {"wav_b64","goodput_bps","confirmed_frames"} & r.keys()
    # A first difference attenuates the low tones predictably without adding
    # third-party DSP dependencies to Skywave's focused test environment.
    with wave.open(io.BytesIO(base64.b64decode(created.json()["wav_b64"])), "rb") as source:
        samples = array("h",source.readframes(source.getnframes()))
    if sys.byteorder != "little":
        samples.byteswap()
    filtered = array("h",((v-samples[i-1])//2 for i,v in enumerate(samples)))
    if sys.byteorder != "little":
        filtered.byteswap()
    data = io.BytesIO()
    with wave.open(data,"wb") as target:
        target.setparams((1,2,48000,0,"NONE","not compressed"))
        target.writeframes(filtered.tobytes())
    shaped = client.post(URL+"calibration-capture",json=dict(wav_b64=encoded(data.getvalue())))
    assert shaped.status_code == 200, shaped.text[:150]
    measured = shaped.json()
    assert measured["weakest_hz"] == 300 and 19 < measured["ripple_db"] < 21
    assert any("Passband" in note for note in measured["guidance"])
    silent = client.post(URL+"calibration-capture",json=dict(wav_b64=encoded(pcm(duration=6))))
    assert silent.status_code == 422 and "both chirps" in silent.json()["detail"]


def test_disconnect_releases_shared_modem_lock(client, monkeypatch):
    started = threading.Event()

    def block(self,*args):
        started.set()
        assert self.cancel.wait(3)
        raise bench.HTTPException(499,"stopped")

    monkeypatch.setattr(bench._Job, "execute", block)

    class Request:
        headers = {"content-type":"application/json"}

        async def stream(self):
            yield json.dumps(PLAN).encode()

        async def is_disconnected(self):
            return started.is_set()

    with pytest.raises(bench.HTTPException) as caught:
        asyncio.run(bench.bench("trial", Request()))
    assert caught.value.status_code == 499


@pytest.mark.skipif(not os.getenv("SKYWAVE_TEST_MODEM"), reason="requires installed Fireball")
def test_installed_modem_simulation_and_reference_roundtrip(client, monkeypatch):
    monkeypatch.setenv("HF_FIREBALL_PYTHON", os.environ["SKYWAVE_TEST_MODEM"])

    def post(op, options):
        r = client.post(URL+op, json=options)
        assert r.status_code == 200, r.text[:160]
        return r.json()

    trial = post("trial",{**PLAN, "channel":"awgn", "snr_db":40})
    assert trial["complete"] and trial["confirmed_frames"] == 2
    reference = post("generate",TX)
    recovered = post("analyze", dict(mode=TX["mode"], wav_b64=reference["wav_b64"]))
    assert recovered["complete"] and recovered["tag"] == reference["tag"]
    assert recovered["recovered_bytes"] == reference["payload_bytes"]
    assert "goodput_bps" not in recovered and "wav_b64" not in recovered
    receipt = post("receipt", dict(**TX, wav_b64=recovered["reply_b64"]))
    assert receipt["complete"] and receipt["confirmed_frames"] == TX["frames"]
    assert receipt["tag"] == reference["tag"] and not receipt["missing"] and not receipt["retry_b64"]
    old = post("receipt", {**TX, "seed":43, "wav_b64":recovered["reply_b64"]})
    assert not old["complete"] and old["confirmed_bytes"] == 0 and old["missing"] == [0,1]
    assert not old["retry_b64"]

    # Cut the recording just after the first frame, with only the right channel connected.
    raw = base64.b64decode(reference["wav_b64"])
    with wave.open(io.BytesIO(raw), "rb") as fh:
        one = fh.readframes(round((.7 + reference["frame_s"]) * 48000))
    right = bytearray(len(one)*2)
    right[2::4], right[3::4] = one[0::2], one[1::2]
    out = io.BytesIO()
    with wave.open(out, "wb") as fh:
        fh.setparams((2,2,48000,0,"NONE","not compressed"))
        fh.writeframes(right)
    partial = post("analyze", dict(mode=TX["mode"], wav_b64=encoded(out.getvalue())))
    assert partial["input_channel"] == 2 and not partial["complete"] and partial["recovered_frames"] == 1
    gaps = post("receipt", dict(**TX, wav_b64=partial["reply_b64"]))
    assert not gaps["complete"] and gaps["confirmed_frames"] == 1 and gaps["missing"] == [1]
    retried = post("analyze", dict(mode=TX["mode"], wav_b64=gaps["retry_b64"]))
    assert not retried["complete"] and retried["tag"] == reference["tag"]
    assert [o["index"] for o in retried["observations"] if o["ok"]] == [1]
    combined = post("analyze", dict(mode=TX["mode"], wav_b64=gaps["retry_b64"],
                                    earlier_b64=[encoded(out.getvalue())]))
    assert combined["complete"] and combined["recovered_frames"] == 2 and combined["prior_captures"] == 1
    assert combined["tag"] == reference["tag"] and combined["seconds"] == retried["seconds"]
    final = post("receipt", dict(**TX, wav_b64=combined["reply_b64"]))
    assert final["complete"] and not final["missing"]
    other = post("generate",{**TX,"seed":81})
    unrelated = client.post(URL+"analyze",json=dict(mode=TX["mode"],wav_b64=gaps["retry_b64"],
                                                     earlier_b64=[other["wav_b64"]]))
    assert unrelated.status_code == 422 and "matching transfer" in unrelated.json()["detail"]
    silence = post("analyze", dict(mode=TX["mode"], wav_b64=encoded(pcm(44100,2))))
    assert silence["input_rate_hz"] == 44100 and not silence["reply_b64"] and not silence["recovered_frames"]


@pytest.mark.skipif(not os.getenv("SKYWAVE_TEST_MODEM"), reason="requires installed Fireball")
def test_long_reference_and_63_frame_retry_roundtrip(client, monkeypatch):
    monkeypatch.setenv("HF_FIREBALL_PYTHON", os.environ["SKYWAVE_TEST_MODEM"])
    options = dict(mode="ofdm256", seed=321, frames=64)
    assert client.post(URL+"trial",json={**PLAN,**options}).status_code == 422

    def post(operation, **fields):
        r = client.post(URL+operation,json=fields)
        assert r.status_code == 200, r.text[:160]
        return r.json()

    tx = post("generate",**options)
    data = base64.b64decode(tx["wav_b64"])
    assert 6 * 1024 * 1024 < len(data) <= bench.MAX_AUDIO
    # Leave one complete frame so a partial receipt requests the maximum retry.
    first = io.BytesIO()
    with wave.open(io.BytesIO(data),"rb") as source, wave.open(first,"wb") as target:
        target.setparams(source.getparams())
        target.writeframes(source.readframes(round((.7+tx["frame_s"])*48000)))
    rx = post("analyze",mode=options["mode"],wav_b64=encoded(first.getvalue()))
    assert rx["recovered_frames"] == 1 and not rx["complete"]
    partial = post("receipt",**options,wav_b64=rx["reply_b64"])
    assert partial["confirmed_frames"] == 1 and partial["missing"] == list(range(1,64))
    assert 6 * 1024 * 1024 < len(base64.b64decode(partial["retry_b64"])) < len(data)
    recovered = post("analyze",mode=options["mode"],wav_b64=partial["retry_b64"],
                     earlier_b64=[encoded(first.getvalue())])
    assert recovered["tag"] == tx["tag"] and recovered["complete"]
    complete = post("receipt",**options,wav_b64=recovered["reply_b64"])
    assert complete["complete"] and complete["confirmed_frames"] == 64
    assert complete["confirmed_bytes"] == tx["payload_bytes"] and complete["retry_b64"] is None
    # The browser's minimum timing guard uses the duration of the v1 reply WAV.
    with wave.open(io.BytesIO(base64.b64decode(recovered["reply_b64"])),"rb") as reply:
        assert (reply.getnframes(),reply.getframerate()) == (60640,48000)
