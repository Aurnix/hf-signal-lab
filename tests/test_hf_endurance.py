"""Exercise both endurance clocks without station data or audio hardware."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest

from backend.mail_app import create_app
from backend.providers import hf_bench as bench, network

BASE = "http://127.0.0.1:8766"
URL = "/api/hf-bench/endurance"
PROGRESS = "/api/hf-bench/progress"
HEADERS = {"origin":BASE, "sec-fetch-site":"same-origin", "x-signal-lab":"network"}
PLAN = dict(mode="sc256", seed=42, channel="skywave", snr_db=32, window=12, turnaround_ms=550,
            retries=3, impulses_per_s=0, kib=32, min_retry_s=8, realtime=False)


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setattr(network, "ROOT", tmp_path/"stations")
    monkeypatch.setenv("HF_FIREBALL_PYTHON",sys.executable)
    c = TestClient(create_app(), base_url=BASE, headers=HEADERS, client=("127.0.0.1",41000))
    yield c
    assert not network.ROOT.exists()
    assert not bench._busy.locked()
    assert not bench._progress


def report(paced=False, incomplete=False):
    # The final frame carries only 373 source bytes. All other confirmed
    # pieces carry 1705. A missing tail must not erase a whole 1705 bytes.
    plan = dict(PLAN)
    plan.update(realtime=paced,retries=0 if incomplete else 3)
    plan.pop("kib")
    confirmed = 19*1705 if incomplete else 32768
    scheduled = 25.
    wall = 28. if paced else 2.
    common = dict(start_s=0., frames=20,confirmed_frames=19 if incomplete else 20, seconds=scheduled,
                  data_s=23.2,ack_s=.7,turn_s=1.1,timeout_s=0.,cpu_s=2.,repair_wait_s=0.,
                  ack_ok=2,ack_attempts=2,worst_reply_ms=375.,response_overrun_s=.1,
                  max_sync_error_ms=.5,late_replies=1,expired_replies=0,timeout_risks=0)
    leg = dict(**common,pass_number=1,tag="b"*16,occupied_99_hz=2500.,peak_dbfs=-8.,
               clip_pct=0.,outside_db=-55.,reply_occupied_99_hz=2550.,reply_peak_dbfs=-7.,
               reply_clip_pct=0.,reply_outside_db=-80.)
    return dict(schema="fireball.hfbench.v1",operation="endurance",**plan,**common,
                tag="a"*32,received_tag=None if incomplete else "a"*32,bandwidth_hz=2700,
                center_hz=1650,sample_rate_hz=48000,frame_bytes=1705,piece_header_bytes=26,
                payload_bytes=32768,attempts=20,retry_frames=0,missing=[19] if incomplete else [],
                confirmed_bytes=confirmed,complete=not incomplete,wall_s=wall,
                wall_bps=8*confirmed/wall if paced else None,goodput_bps=8*confirmed/scheduled,
                serial_bps=8*confirmed/27,adjusted_bps=8*confirmed/25.1,
                completed_bps=0. if incomplete else 8*confirmed/scheduled,reply_budget_ms=275.,
                max_occupied_99_hz=2550.,max_clip_pct=0.,legs=[leg])


def test_endurance_restricts_origin_settings_and_source(client,monkeypatch):
    monkeypatch.setattr(bench._Job,"execute",lambda *a:pytest.fail("unexpected process"))
    assert client.post(URL,json=PLAN,headers={"origin":"https://example.invalid"}).status_code==403
    for delta in [dict(kib=1),dict(kib=0),dict(kib=64),dict(kib=1025),dict(kib=32.0),
                  dict(realtime=1),dict(progress_id="jobs"),dict(file_b64="AAAA"),
                  dict(payload="test.bin"),dict(output="test.log"),dict(frames=1),dict(seed=2**31),
                  dict(mode="other"),dict(channel="x"),dict(window=0),dict(window=25),dict(retries=4),dict(snr_db=46),
                  dict(impulses_per_s=51),dict(turnaround_ms=3001),dict(min_retry_s=-1),dict(min_retry_s=31)]:
        assert client.post(URL,json={**PLAN,**delta}).status_code==422


@pytest.mark.parametrize("kib,paced,seconds",[
    (32,False,240),(128,False,240),(1024,False,600),(32,True,240),(128,True,480),(1024,True,2400),
])
def test_endurance_uses_bounded_synthetic_cli_only(monkeypatch,kib,paced,seconds):
    class Child:
        returncode = 0

        def __init__(self,args,**opts):
            expected = [sys.executable,"-I","-B","-m","hf_ai_modem.hfbench","endurance","--json",
                        "--mode","sc256","--seed","42","--channel","skywave","--snr","32",
                        "--window","12","--turnaround-ms","550","--retries","3",
                        "--impulses-per-s","0","--kib",str(kib),"--min-retry-s","8"]
            assert args == expected + (["--realtime"] if paced else [])
            assert opts["cwd"] == Path(sys.executable).parent
            assert opts["stdin"]==opts["stdout"]==subprocess.PIPE
            assert opts["stderr"]==subprocess.DEVNULL and not opts.get("shell")

        def __enter__(self):
            return self

        def __exit__(self,*_):
            pass

        def communicate(self,input,timeout):
            assert input==b"" and timeout==seconds
            return b"{}",None

    monkeypatch.setattr(bench.subprocess,"Popen",Child)
    options = {**PLAN,"kib":kib,"realtime":paced}
    assert bench._Job().execute(Path(sys.executable),"endurance",options,b"",[],None)==b"{}"


@pytest.mark.parametrize("paced,incomplete",[(False,False),(True,False),(False,True)])
def test_endurance_validates_short_last_piece_and_distinguishes_clocks(client,monkeypatch,paced,incomplete):
    data = report(paced,incomplete)
    monkeypatch.setattr(bench._Job,"execute",lambda *a:json.dumps({**data,"private":"hidden"}).encode())
    response = client.post(URL,json={**PLAN,"realtime":paced,"retries":data["retries"]})
    assert response.status_code==200 and response.json()==data
    assert response.headers["cache-control"]=="no-store"
    assert data["payload_bytes"]-data["confirmed_bytes"]==(373 if incomplete else 0)


def test_endurance_rejects_inconsistent_bytes_clocks_and_repairs(client,monkeypatch):
    valid = report()
    invalid = {}
    monkeypatch.setattr(bench._Job,"execute",lambda *a:json.dumps({**valid,**invalid}).encode())
    for invalid in [
        dict(confirmed_bytes=32769),dict(payload_bytes=32769),dict(received_tag="b"*32),dict(complete=False),
        dict(missing=[19]),dict(frame_bytes=1731),dict(attempts=21),dict(retry_frames=1),dict(window=6),
        dict(seed=81),dict(wall_bps=10000),dict(wall_s=3),dict(goodput_bps=123456),
        dict(serial_bps=1),dict(adjusted_bps=1),dict(late_replies=0),dict(ack_ok=3),dict(legs=[]),
        dict(seconds=float("nan")),dict(max_clip_pct=100),dict(expired_replies=1),dict(repair_wait_s=7),
        *[dict(legs=[{**valid["legs"][0],**delta}]) for delta in (
            dict(confirmed_frames=21),dict(start_s=8),dict(pass_number=2),dict(repair_wait_s=1),
            dict(ack_attempts=5),dict(expired_replies=1),dict(late_replies=0),dict(response_overrun_s=4),
        )],
    ]:
        assert client.post(URL,json=PLAN).status_code==502


def test_long_paced_window_is_opt_in_and_trial_stays_capped(client,monkeypatch):
    def execute(self,python,operation,options,*args):
        assert operation == "endurance" and options["window"] == 24
        assert options["realtime"] and options["kib"] == 1024
        raise bench.HTTPException(504,"Stopped in test")

    monkeypatch.setattr(bench._Job,"execute",execute)
    assert client.post(URL,json={**PLAN,"realtime":True,"kib":1024,"window":24}).status_code == 504
    trial = {k:v for k,v in PLAN.items() if k not in ("realtime","kib","min_retry_s")}
    assert client.post("/api/hf-bench/trial",json={**trial,"window":13,"frames":24}).status_code == 422


def test_progress_is_local_bounded_and_never_lists_jobs(client):
    query = {"progress_id":str(uuid4())}
    assert client.post(PROGRESS,json=query,headers={"origin":"https://example.invalid"}).status_code == 403
    assert client.post(PROGRESS,content=json.dumps(query)).status_code == 415
    assert client.post(PROGRESS,json={"progress_id":"x"*129}).status_code == 413
    for options in ({},{"progress_id":"latest"},{"progress_id":1},{**query,"debug":True}):
        assert client.post(PROGRESS,json=options).status_code == 422
    assert client.post(PROGRESS,json=query).json() == {"snapshot":None}


def test_empty_progress_has_no_effect_on_final_validation(client,monkeypatch):
    query = {"progress_id":str(uuid4())}

    def execute(self,python,operation,options,*args):
        assert "progress_id" not in options
        with self.progress.pipe():
            assert self.progress.snapshot() is None
        return json.dumps(report()).encode()

    monkeypatch.setattr(bench._Job,"execute",execute)
    assert client.post(URL,json={**PLAN,**query}).json() == report()
    assert client.post(PROGRESS,json=query).json() == {"snapshot":None}


def test_live_counters_include_short_tail_before_a_selective_repair():
    counters=bench.TurnProgress(PLAN,1731)
    second=dict(schema="fireball.hfbench.progress.v1",pass_number=1,turns=2,frames=20,attempts=20,
                retry_frames=0,confirmed_frames=19,payload_bytes=32768,confirmed_bytes=32768-1705,
                seconds=25.,goodput_bps=8*(32768-1705)/25)
    repair={**second,"pass_number":2,"turns":3,"attempts":21,"retry_frames":1,"confirmed_frames":20,
            "confirmed_bytes":32768,"seconds":32.,"goodput_bps":8192.}
    with counters.pipe() as stream:
        stream.write(json.dumps(second).encode()+b"\n")
    assert counters.snapshot() == second
    with counters.pipe() as stream:
        stream.write(json.dumps(repair).encode()+b"\n")
        stream.write(json.dumps(second).encode()+b"\n")
    assert counters.snapshot() == repair


def test_private_progress_stream_drains_diagnostics_and_discards_stale_turns(client,monkeypatch):
    query = {"progress_id":str(uuid4())}
    entered,finish = threading.Event(),threading.Event()
    first = dict(schema="fireball.hfbench.progress.v1",pass_number=1,turns=1,frames=20,attempts=12,
                 retry_frames=0,confirmed_frames=10,payload_bytes=32768,confirmed_bytes=17050,
                 seconds=15.,goodput_bps=8*17050/15)

    class Child:
        returncode = 0

        def __init__(self,args,**opts):
            assert "--progress" in args and "--progress-id" not in args and query["progress_id"] not in args
            self.sink = opts["stderr"]

        def __enter__(self):
            return self

        def __exit__(self,*_):
            pass

        def communicate(self,**_):
            def line(**delta):
                return json.dumps({**first,**delta}).encode()+b"\n"
            self.sink.write(b"unrelated warning\n"+b"x"*65536+line())
            self.sink.write(line())
            second = dict(turns=2,attempts=20,seconds=25.,confirmed_bytes=32768,
                          confirmed_frames=20,goodput_bps=8*32768/25)
            for bad in (dict(path="hidden"),dict(complete=True),dict(pass_number=2),dict(retry_frames=1),
                        dict(seconds=float("nan")),dict(goodput_bps=12000),dict(frames=19),dict(turns=1),
                        dict(payload_bytes=32769),dict(confirmed_bytes=32767,goodput_bps=8*32767/25),
                        dict(confirmed_bytes=0,confirmed_frames=0,goodput_bps=0)):
                self.sink.write(line(**{**second,**bad}))
            self.sink.write(b"."*1024+line(**second))
            self.sink.write(line(**second).rstrip())
            entered.set()
            assert finish.wait(5)
            return json.dumps(report()).encode(),None

    monkeypatch.setattr(bench.subprocess,"Popen",Child)
    with ThreadPoolExecutor() as pool:
        task = pool.submit(client.post,URL,json={**PLAN,**query})
        try:
            assert entered.wait(3)
            assert client.post(URL,json={**PLAN,**query}).status_code == 409
            assert client.post(PROGRESS,json={"progress_id":str(uuid4())}).json() == {"snapshot":None}
            for _ in range(20):
                response = client.post(PROGRESS,json=query)
                if response.json()["snapshot"]:
                    break
                time.sleep(.01)
            assert response.headers["cache-control"] == "no-store"
            assert response.json() == {"snapshot":first}
        finally:
            finish.set()
        assert task.result().json() == report()
    assert client.post(PROGRESS,json=query).json() == {"snapshot":None}


@pytest.mark.parametrize("with_progress",[False,True])
def test_stopping_a_paced_job_terminates_its_process(client,monkeypatch,with_progress):
    entered,killed=threading.Event(),threading.Event()
    query = {"progress_id":str(uuid4())} if with_progress else {}

    class Child:
        returncode=None

        def __init__(self,args,**_):
            assert "--realtime" in args

        def __enter__(self):
            return self

        def __exit__(self,*_):
            pass

        def communicate(self,**_):
            entered.set()
            assert killed.wait(3)
            return b"",None

        def poll(self):
            return self.returncode

        def kill(self):
            self.returncode=-1
            killed.set()

    class Request:
        headers={"content-type":"application/json"}

        async def stream(self):
            yield json.dumps({**PLAN,"realtime":True,**query}).encode()

        async def is_disconnected(self):
            return entered.is_set()

    monkeypatch.setattr(bench.subprocess,"Popen",Child)
    with pytest.raises(bench.HTTPException) as error:
        asyncio.run(bench.bench("endurance",Request()))
    assert error.value.status_code==499 and killed.is_set()


@pytest.mark.skipif(not os.getenv("SKYWAVE_TEST_MODEM"),reason="requires installed Fireball")
@pytest.mark.parametrize("paced",[False,True])
def test_installed_endurance_clocks(client,monkeypatch,paced):
    monkeypatch.setenv("HF_FIREBALL_PYTHON",os.environ["SKYWAVE_TEST_MODEM"])
    opts = {**PLAN, "realtime":paced}
    if paced:
        opts.update(channel="awgn",snr_db=42,turnaround_ms=1500)
    else:
        opts.update(window=24,progress_id=str(uuid4()))
    response=client.post(URL,json=opts)
    assert response.status_code==200,response.text[:150]
    data=response.json()
    assert data["complete"] and data["confirmed_bytes"]==32768
    assert data["tag"]==data["received_tag"] and data["missing"]==[]
    assert data["goodput_bps"]==pytest.approx(8*32768/data["seconds"])
    if paced:
        assert data["wall_s"]>=data["seconds"]-.001
        assert data["wall_bps"]==pytest.approx(8*32768/data["wall_s"])
    else:
        assert data["wall_bps"] is None
