import asyncio
import base64
import json
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from backend.main import app
from backend.providers import fireball as fb
from backend.providers.wx_bundle import encode_wx_grid_v2


def client(host="127.0.0.1", origin="http://127.0.0.1:18766"):
    return TestClient(app, base_url="http://127.0.0.1:18766", client=(host, 41000),
                      headers={"Origin": origin, "X-Signal-Lab": "fireball"})


def status(**updates):
    return json.dumps(dict(dict(callsign="N0TEST", state="CONNECTED", peer="K0ABC", tx_mcs=5,
        rx_mcs=4, snr_2500_db=8.1, max_bw_hz=2400, use_l4=True, ptt=False,
        tx_buffer_bytes=0, tx_app_bytes=190, tx_wire_bytes=196, rx_app_bytes=154,
        air_s=10.41, extra="do not forward"), **updates))


def test_only_status_after_greeting(monkeypatch):
    sent = []
    class Writer:
        def write(self, raw):
            sent.append(raw)
        async def drain(self):
            pass
        def close(self):
            sent.append("closed")

    async def connect(host, port, limit):
        assert (host, port, limit) == ("127.0.0.1", 8300, 4096)
        r = asyncio.StreamReader()
        r.feed_data(b"OK FIREBALL v0.2 N0TEST\r\nPTT OFF\r\nSTATE CONNECTED K0ABC\r\n")
        r.feed_data(b"STATUS " + status().encode() + b"\r\n")
        r.feed_eof()
        return r, Writer()
    monkeypatch.setattr(fb.asyncio, "open_connection", connect)
    reply = client().post("/api/fireball/status")
    assert reply.status_code == 200
    assert reply.json()["tx_mcs"] == 5 and "extra" not in reply.json()
    assert sent == [b"STATUS\r\n", "closed"]


def test_other_service_is_never_written_to(monkeypatch):
    class Writer:
        def close(self):
            pass
    async def connect(*args, **kwargs):
        r = asyncio.StreamReader()
        r.feed_data(b"OK OTHER v0.2 N0TEST\r\n")
        return r, Writer()
    monkeypatch.setattr(fb.asyncio, "open_connection", connect)
    assert client().post("/api/fireball/status").status_code == 502


def test_idle_and_unusable_status():
    idle = fb.clean_status(status(peer="", state="IDLE"), "N0TEST")
    assert idle["tx_mcs"] is None and idle["snr_2500_db"] is None
    for bad in (status(tx_app_bytes=-1), status(air_s=float("nan")), status(ptt="false"),
                status(tx_mcs=42), status(callsign="N0OTHER")):
        with pytest.raises(ValueError):
            fb.clean_status(bad, "N0TEST")


def test_local_only(monkeypatch):
    monkeypatch.delenv("HF_FIREBALL_PYTHON", raising=False)
    for remote in (client(host="192.0.2.7"), client(origin="https://example.org")):
        assert remote.post("/api/fireball/status").status_code == 403
        assert remote.post("/api/fireball/loopback", json={"wire_b64": "A"*32}).status_code == 403
    assert client().post("/api/fireball/loopback", json={"wire_b64": "A"*32}).status_code == 503


PASS = """Loopback PASS | AWGN SNR=+10.0 dB (CFO=+0.0 Hz, SFO=+0 ppm)
  Payload: 190 B app -> 196 B wire (0.97x L4) | MCS path: [5] | Bursts TX=1 (ctrl=2)
  Simulated on-air session time (incl. connect/ACK/disc/turnaround): 10.41 s
  Whole-session net: 150.6 bps RAW | 146.0 bps EFFECTIVE (L4)"""


def test_loopback_requires_verified_output():
    assert fb.parse_pass(PASS, 190, 10)["effective_bps"] == 146.0
    for text in (PASS.replace("PASS","FAIL"), PASS.replace("190 B", "191 B"),
                 PASS.replace("+10", "+15"), PASS.replace("10.41", "0"), PASS[:40]):
        with pytest.raises(ValueError):
            fb.parse_pass(text, 190, 10)


def test_packet_validation_and_offline_invocation(monkeypatch):
    import sys
    from types import SimpleNamespace
    monkeypatch.setenv("HF_FIREBALL_PYTHON", sys.executable)
    payload = encode_wx_grid_v2({}, {})["wire_b64"]
    raw = base64.b64decode(payload)
    files = []
    def runner(args, **opts):
        assert args[1:6] == ["-I", "-B", "-m", "hf_ai_modem.cli", "loopback"]
        assert opts["timeout"] == 150
        assert args[args.index("--burst") + 1] == "3"
        if "--json" in args:
            return SimpleNamespace(returncode=2, stderr=b"error: unrecognized arguments: --json")
        files.append(Path(args[-1]))
        assert files[-1].read_bytes() == raw
        sample = PASS.replace("190 B", f"{len(raw)} B").replace("146.0", f"{8*len(raw)/10.41:.1f}")
        return SimpleNamespace(returncode=0, stdout=sample.encode())
    monkeypatch.setattr(fb.subprocess, "run", runner)
    api = client()
    endpoint = "/api/fireball/loopback"
    for bad in [raw[:-1], raw + b"x", raw[:-1] + bytes([raw[-1] ^ 1])]:
        assert api.post(endpoint, json={"wire_b64": base64.b64encode(bad).decode()}).status_code == 422
    assert api.post(endpoint, json={"wire_b64":payload, "snr_db":30}).status_code == 422
    assert api.post(endpoint, json={"wire_b64":payload, "burst": 6}).status_code == 422
    assert not files
    assert api.post(endpoint, json={"wire_b64":payload, "burst":3}).json()["burst"] == 3
    assert api.post(endpoint, json={"wire_b64":payload, "burst":3, "fast_control":True}).status_code == 422
    assert len(files) == 1 and not files[0].exists()


def report(size):
    return {"pass": True, "channel": "awgn", "snr_db": 20.0, "bw_hz": 2400,
            "burst": 2, "use_l4": False, "fast_control": True, "app_bytes": size, "wire_bytes": size,
            "seconds": 6.25, "mcs": [9], "bursts": 1, "controls": 2, "raw_bps": size*8/6.25,
            "effective_bps": size*8/6.25, "data_s": 2, "control_s": 2.6, "turnaround_s": 1.65,
            "fast_controls": 4, "rx_controls": 3}


def test_json_invocation_for_fast_raw_trial(monkeypatch):
    import sys
    from types import SimpleNamespace
    monkeypatch.setenv("HF_FIREBALL_PYTHON", sys.executable)
    wire = encode_wx_grid_v2({}, {})["wire_b64"]
    raw = base64.b64decode(wire)
    calls = []

    def runner(args, **opts):
        assert args[5] == "loopback"
        assert "--json" in args and "--no-l4" in args and "--fast-control" in args
        assert Path(args[-1]).read_bytes() == raw
        calls.append(args)
        return SimpleNamespace(returncode=0, stdout=json.dumps(report(len(raw))).encode())

    monkeypatch.setattr(fb.subprocess, "run", runner)
    api = client()
    params = dict(wire_b64=wire, snr_db=20, burst=2, fast_control=True, use_l4=False)
    for bad in ({"fast_control":"yes"}, {"use_l4":1}, {"device":"live"}):
        assert api.post("/api/fireball/loopback", json={**params, **bad}).status_code == 422
    data = api.post("/api/fireball/loopback", json=params).json()
    assert len(calls) == 1
    assert data["fast_controls"] == 4 and data["data_s"] == 2
    assert data["fast_control"] is True and data["requested_l4"] is False
    assert "wire_b64" not in data


def test_timing_report_rejects_mismatched_settings_and_counters():
    trial = fb.Trial(wire_b64="A"*32, snr_db=20, burst=2, fast_control=True, use_l4=False)
    for bad in ({"pass": False}, {"channel":"good"}, {"snr_db":10}, {"bw_hz":2700}, {"burst":1},
                {"app_bytes":941}, {"wire_bytes":940}, {"fast_control":False}, {"use_l4":True},
                {"fast_controls":6}, {"data_s":3}, {"raw_bps":999}, {"turnaround_s":float("nan")},
                {"effective_bps":float("inf")}, {"mcs":[True]}):
        with pytest.raises(ValueError):
            fb.parse_json_trial(json.dumps({**report(938), **bad}), 938, trial)
    # A successful negotiation may retain the slow format.
    data = fb.parse_json_trial(json.dumps({**report(938), "fast_controls":0}), 938, trial)
    assert data["fast_controls"] == 0


@pytest.mark.parametrize("legacy", [False, True])
def test_fixed_mcs_only_at_twenty_dB_and_verified_on_both_clis(monkeypatch, legacy):
    import sys
    from types import SimpleNamespace
    monkeypatch.setenv("HF_FIREBALL_PYTHON", sys.executable)
    wire = encode_wx_grid_v2({}, {})["wire_b64"]
    size = len(base64.b64decode(wire))
    endpoint = "/api/fireball/loopback"
    params = dict(wire_b64=wire, snr_db=20, burst=2, fixed_mcs=10)
    mcs = 10

    def runner(args, **opts):
        assert args[args.index("--fixed-mcs") + 1] == "10"
        if legacy:
            if "--json" in args:
                return SimpleNamespace(returncode=2, stderr=b"error: unrecognized arguments: --json")
            text = PASS.replace("190 B", f"{size} B").replace("146.0", f"{8*size/10.41:.1f}")
            text = text.replace("+10.0", "+20.0").replace("[5]", f"[{mcs}]")
        else:
            text = json.dumps({**report(size), "fast_control":False, "fast_controls":0, "mcs":[mcs]})
        return SimpleNamespace(returncode=0, stdout=text.encode())

    monkeypatch.setattr(fb.subprocess, "run", runner)
    api = client()
    for bad in ({"snr_db":15}, {"fixed_mcs":9}):
        assert api.post(endpoint, json={**params, **bad}).status_code == 422
    data = api.post(endpoint, json=params).json()
    assert data["fixed_mcs"] == 10 and data["mcs"] == [10]
    mcs = 9
    assert api.post(endpoint, json=params).status_code == 502


def packet_report(size):
    return {**report(size), "packet_mode":True, "packet_acked":True, "packet_attempts":1,
            "disconnect_acked":False, "burst":1, "mcs":[10], "controls":1,
            "rx_controls":1, "fast_controls":2}


def test_packet_requires_matching_mode_and_verified_receipt():
    trial = fb.Trial(wire_b64="A"*32, snr_db=20, fixed_mcs=10, burst=1, use_l4=False,
                     fast_control=True, packet_mode=True)
    good = packet_report(938)
    for bad in ({"packet_mode":False}, {"packet_acked":False}, {"packet_acked":1},
                {"packet_attempts":0}, {"packet_attempts":2}, {"fast_controls":1},
                {"disconnect_acked":True}, {"burst":2}, {"fast_control":False}, {"rx_controls":2}):
        with pytest.raises(ValueError):
            fb.parse_json_trial(json.dumps({**good, **bad}), 938, trial)
    with pytest.raises(ValueError):
        fb.parse_json_trial(json.dumps(good), 938, trial.model_copy(update={"packet_mode":False}))
    retried = {**good, "packet_attempts":2, "bursts":2, "controls":2, "mcs":[10,10], "fast_controls":3}
    assert fb.parse_json_trial(json.dumps(retried), 938, trial)["packet_attempts"] == 2


def test_packet_cli_receipt_and_unsupported_cli_never_downgrade(monkeypatch):
    import sys
    from types import SimpleNamespace
    monkeypatch.setenv("HF_FIREBALL_PYTHON", sys.executable)
    wire = encode_wx_grid_v2({}, {})["wire_b64"]
    raw = base64.b64decode(wire)
    params = dict(wire_b64=wire, snr_db=20, fixed_mcs=10, fast_control=True,
                  use_l4=False, packet_mode=True)
    endpoint = "/api/fireball/loopback"
    calls = []

    def runner(args, **opts):
        assert args[5] == "loopback" and Path(args[-1]).read_bytes() == raw
        assert "--packet" in args and "--no-l4" in args and "--json" in args
        assert args[args.index("--fixed-mcs")+1] == "10"
        assert "--burst" not in args
        calls.append(args)
        if len(calls) == 1:
            return SimpleNamespace(returncode=0, stdout=json.dumps(packet_report(len(raw))).encode())
        return SimpleNamespace(returncode=2, stderr=b"error: unrecognized arguments: --packet --json")

    monkeypatch.setattr(fb.subprocess, "run", runner)
    api = client()
    for bad in ({"packet_mode":"yes"}, {"use_l4":True}, {"fast_control":False},
                {"fixed_mcs":None}, {"fixed_mcs":4}, {"burst":3}):
        assert api.post(endpoint, json={**params, **bad}).status_code == 422
    assert not calls
    result = api.post(endpoint, json=params).json()
    assert result["packet_acked"] and result["packet_mode"] and result["packet_attempts"] == 1
    unsupported = api.post(endpoint, json=params)
    assert unsupported.status_code == 422 and "--packet" in unsupported.json()["detail"]
    assert len(calls) == 2


@pytest.mark.parametrize("snr,mcs,slot", [(5,4,229), (10,6,420), (15,7,532), (20,10,987)])
def test_direct_and_fast_connected_use_matching_slots(snr, mcs, slot):
    for direct in (True, False):
        trial = fb.Trial(wire_b64="A"*32, snr_db=snr, fixed_mcs=mcs, packet_mode=direct,
                         fast_control=True, use_l4=False, burst=2)
        assert fb.check_trial(trial, slot+1).burst == 2
    direct = fb.Trial(wire_b64="A"*32, snr_db=snr, fixed_mcs=mcs, packet_mode=True,
                      fast_control=True, use_l4=False)
    assert fb.check_trial(direct, slot*5).burst == 5
    with pytest.raises(fb.HTTPException):
        fb.check_trial(direct, slot*5+1)


def block_report(size, blocks, variable=True):
    attempts = len(blocks)
    full = 19 * attempts
    data_s = attempts * 13/120 + sum(blocks)*.05
    seconds = data_s + 1.23
    return {**packet_report(size), "packet_attempts":attempts, "bursts":attempts, "controls":attempts,
            "mcs":[10]*attempts, "fast_controls":attempts+1, "data_s":data_s, "seconds":seconds,
            "control_s":.68, "turnaround_s":.55, "effective_bps":8*size/seconds, "raw_bps":8*size/seconds,
            "packet_full_blocks":full, "packet_saved_s":(full-sum(blocks))*.05,
            "packet_block_history":blocks, "variable_burst":variable}


def test_variable_blocks_include_retries_and_verify_savings_and_data_time():
    trial = fb.Trial(wire_b64="A"*32, snr_db=20, fixed_mcs=10, burst=1, use_l4=False,
                     fast_control=True, packet_mode=True, variable_burst=True)
    good = block_report(52,[4,4,19])
    result = fb.parse_json_trial(json.dumps(good),52,trial)
    assert result["packet_saved_s"] == 1.5 and result["packet_full_blocks"] == 57
    for bad in ({"packet_block_history":[4,4]}, {"packet_block_history":[4,4,4]},
                {"packet_block_history":[5,4,19]}, {"packet_full_blocks":19}, {"packet_saved_s":.75},
                {"variable_burst":False}, {"data_s":good["data_s"]+.1,"control_s":.58}):
        with pytest.raises(ValueError):
            fb.parse_json_trial(json.dumps({**good,**bad}),52,trial)
    assert fb.parse_json_trial(json.dumps(block_report(938,[19])),938,trial)["packet_saved_s"] == 0
    for blocks in ([3],[4.0],[True],[5],[20]):
        with pytest.raises(ValueError):
            fb.parse_json_trial(json.dumps(block_report(52,blocks)),52,trial)
    with pytest.raises(ValueError):
        fb.parse_json_trial(json.dumps(packet_report(52)),52,trial)
    fixed = trial.model_copy(update={"variable_burst":False})
    assert fb.parse_json_trial(json.dumps(block_report(52,[19],False)),52,fixed)["packet_saved_s"] == 0
    with pytest.raises(ValueError):
        fb.parse_json_trial(json.dumps(block_report(52,[4],False)),52,fixed)
    # Full first slot, then four blocks in the final slot.
    two = trial.model_copy(update={"burst":2})
    assert fb.packet_blocks({"variable_burst":True, "packet_block_history":[23],
                             "packet_full_blocks":38, "packet_saved_s":.75},
                            two, 987+52, 1, 13/120 + 23*.05)["packet_saved_s"] == .75


def test_example_and_variable_cli_never_downgrade(monkeypatch):
    import sys
    from types import SimpleNamespace
    monkeypatch.setenv("HF_FIREBALL_PYTHON", sys.executable)
    api = client()
    example = api.post("/api/fireball/example").json()
    assert example == api.post("/api/fireball/example").json()
    assert client(host="192.168.1.2").post("/api/fireball/example").status_code == 403
    raw = fb.validated_frame(example["wire_b64"])
    assert 0 < len(raw) < 100
    endpoint = "/api/fireball/loopback"
    params = dict(**example, snr_db=20, fixed_mcs=10, fast_control=True, use_l4=False,
                  packet_mode=True, variable_burst=True)
    calls = []

    def runner(args, **opts):
        assert "--packet" in args and "--variable-burst" in args and "--json" in args
        assert Path(args[-1]).read_bytes() == raw
        calls.append(args)
        if len(calls) == 1:
            return SimpleNamespace(returncode=0, stdout=json.dumps(block_report(len(raw),[4])).encode())
        return SimpleNamespace(returncode=2, stderr=b"error: unrecognized arguments: --variable-burst")

    monkeypatch.setattr(fb.subprocess,"run",runner)
    assert api.post(endpoint,json={**params, "packet_mode":False}).status_code == 422
    assert api.post(endpoint,json={**params, "variable_burst":1}).status_code == 422
    result = api.post(endpoint,json=params).json()
    assert result["variable_burst"] and result["packet_saved_s"] == .75
    error = api.post(endpoint,json=params)
    assert error.status_code == 422 and "--variable-burst" in error.json()["detail"]
    assert len(calls) == 2


def combined_report(size, blocks, receipts=1):
    data = block_report(size, blocks)
    attempts = len(blocks)
    combined = min(attempts, 2)
    separate = attempts - combined
    header = combined * 13/120 + separate * .38
    controls = header + receipts * .30
    turns = .275 * (attempts + receipts)
    seconds = data["data_s"] + controls + turns
    return {**data, "combined_burst":True, "packet_combined_attempts":combined,
            "packet_receipts_sent":receipts, "packet_header_saved_s":.38*attempts-header,
            "controls":separate, "fast_controls":separate+1, "control_s":controls,
            "turnaround_s":turns, "seconds":seconds, "effective_bps":size*8/seconds,
            "raw_bps":size*8/seconds}


def test_combined_header_accounting_and_final_retry():
    trial = fb.Trial(**fb.short_example(), snr_db=20, fixed_mcs=10, fast_control=True, use_l4=False,
                     packet_mode=True, variable_burst=True, combined_burst=True)
    good = combined_report(52,[4,4,19],receipts=2)
    result = fb.parse_json_trial(json.dumps(good),52,trial)
    assert result["packet_combined_attempts"] == 2 and result["controls"] == 1
    assert result["packet_header_saved_s"] == pytest.approx(2*(.38-13/120))
    assert result["packet_saved_s"] == 1.5 and result["packet_receipts_sent"] == 2
    for bad in ({"combined_burst":False}, {"packet_combined_attempts":1}, {"packet_combined_attempts":3},
                {"packet_header_saved_s":1.5}, {"packet_receipts_sent":1}, {"packet_receipts_sent":4},
                {"packet_header_saved_s":float("nan")}, {"controls":3}, {"fast_controls":1},
                {"control_s":good["control_s"]+.05,"turnaround_s":good["turnaround_s"]-.05}):
        with pytest.raises(ValueError):
            fb.parse_json_trial(json.dumps({**good,**bad}),52,trial)
    ordinary = trial.model_copy(update={"combined_burst":False})
    with pytest.raises(ValueError):
        fb.parse_json_trial(json.dumps(good),52,ordinary)
    with pytest.raises(ValueError):
        fb.parse_json_trial(json.dumps(block_report(52,[4])),52,trial)
    ordinary_data = {**block_report(52,[4]), "combined_burst":False,
                     "packet_combined_attempts":0, "packet_header_saved_s":0.0}
    assert fb.parse_json_trial(json.dumps(ordinary_data),52,ordinary)["packet_saved_s"] == .75
    full = fb.parse_json_trial(json.dumps(combined_report(938,[19])),938,trial)
    assert full["packet_saved_s"] == 0 and full["packet_header_saved_s"] == pytest.approx(.38-13/120)


def test_combined_flag_requires_variable_direct_and_never_falls_back(monkeypatch):
    import sys
    from types import SimpleNamespace
    monkeypatch.setenv("HF_FIREBALL_PYTHON", sys.executable)
    api = client()
    endpoint = "/api/fireball/loopback"
    params = dict(**fb.short_example(), snr_db=20, fixed_mcs=10, fast_control=True, use_l4=False,
                  packet_mode=True, variable_burst=True, combined_burst=True)
    calls = []

    def runner(args, **opts):
        assert {"--packet","--variable-burst","--combined-burst","--no-l4","--json"}.issubset(args)
        raw = Path(args[-1]).read_bytes()
        assert raw == base64.b64decode(params["wire_b64"])
        calls.append(args)
        if len(calls) == 1:
            return SimpleNamespace(returncode=0, stdout=json.dumps(combined_report(len(raw),[4])).encode())
        return SimpleNamespace(returncode=2, stderr=b"error: unrecognized arguments: --combined-burst")

    monkeypatch.setattr(fb.subprocess,"run",runner)
    for bad in ({"packet_mode":False}, {"variable_burst":False}, {"combined_burst":1}, {"use_l4":True}):
        assert api.post(endpoint,json={**params,**bad}).status_code == 422
    assert not calls
    result = api.post(endpoint,json=params).json()
    assert result["combined_burst"] and result["controls"] == 0
    assert result["packet_combined_attempts"] == 1 and result["packet_header_saved_s"] == pytest.approx(.38-13/120)
    error = api.post(endpoint,json=params)
    assert error.status_code == 422 and "--combined-burst" in error.json()["detail"]
    assert len(calls) == 2


def receipt_report(size, turns=350, attempts=1, compact=1, ordinary=0, acked=True):
    receipts = compact + ordinary
    data = combined_report(size,[4,4,19][:attempts],receipts)
    control = data["control_s"] - .15 * compact
    turnaround = turns / 2000 * (attempts + receipts)
    total = data["data_s"] + control + turnaround
    return {**data, "compact_receipt":True, "packet_compact_receipts":compact,
            "packet_compact_acked":acked, "packet_receipt_saved_s":.15*compact,
            "turnaround_ms":turns, "turnaround_s":turnaround, "control_s":control,
            "fast_controls":data["controls"] + int(not acked), "seconds":total,
            "raw_bps":8*size/total, "effective_bps":8*size/total}


def test_compact_receipt_tracks_late_replies_and_turnaround():
    trial = fb.Trial(**fb.short_example(), snr_db=20, fixed_mcs=10, fast_control=True, use_l4=False,
                     packet_mode=True, variable_burst=True, combined_burst=True, compact_receipt=True,
                     turnaround_ms=350)
    report = receipt_report(64)
    data = fb.parse_json_trial(json.dumps(report),64,trial)
    assert data["seconds"] == pytest.approx(.9166666667)
    assert data["packet_compact_acked"] is True and data["fast_controls"] == 0
    for accepted in (True,False):
        late = receipt_report(64,attempts=3,compact=1,ordinary=1,acked=accepted)
        data = fb.parse_json_trial(json.dumps(late),64,trial)
        assert data["fast_controls"] == (1 if accepted else 2)
        assert data["packet_receipt_saved_s"] == .15
    for bad in ({"turnaround_ms":550}, {"packet_compact_acked":False}, {"packet_compact_acked":1},
                {"packet_compact_receipts":0}, {"packet_compact_receipts":2}, {"compact_receipt":False},
                {"fast_controls":1}, {"packet_receipt_saved_s":0}, {"packet_receipt_saved_s":float("inf")},
                {"turnaround_s":.36, "control_s":report["control_s"]-.01}):
        with pytest.raises(ValueError):
            fb.parse_json_trial(json.dumps({**report, **bad}),64,trial)
    with pytest.raises(ValueError):
        fb.parse_json_trial(json.dumps(combined_report(64,[4])),64,trial)


@pytest.mark.parametrize("turn", [0,350,550,5000])
def test_compact_cli_turnaround_bounds_and_no_implicit_downgrade(monkeypatch,turn):
    import sys
    from types import SimpleNamespace
    monkeypatch.setenv("HF_FIREBALL_PYTHON",sys.executable)
    params = dict(**fb.short_example(), snr_db=20, fixed_mcs=10, fast_control=True, use_l4=False,
                  packet_mode=True, variable_burst=True, combined_burst=True, compact_receipt=True,
                  turnaround_ms=turn)
    calls = []

    def runner(args, **opts):
        assert {"--packet","--combined-burst","--variable-burst","--compact-receipt","--no-l4"}.issubset(args)
        if turn == 550:
            assert "--turnaround-ms" not in args
        else:
            assert args[args.index("--turnaround-ms")+1] == str(turn)
        calls.append(args)
        size = len(Path(args[-1]).read_bytes())
        if len(calls) == 1:
            return SimpleNamespace(returncode=0, stdout=json.dumps(receipt_report(size,turn)).encode())
        return SimpleNamespace(returncode=2, stderr=b"error: unrecognized arguments: --compact-receipt")

    monkeypatch.setattr(fb.subprocess,"run",runner)
    api = client()
    endpoint = "/api/fireball/loopback"
    for bad in ({"compact_receipt":1}, {"combined_burst":False}, {"variable_burst":False},
                {"turnaround_ms":-1}, {"turnaround_ms":5001}, {"turnaround_ms":1.5},
                {"turnaround_ms":True}, {"turnaround_ms":"350"},
                {"packet_mode":False, "turnaround_ms":350, "compact_receipt":False,
                 "combined_burst":False, "variable_burst":False}):
        assert api.post(endpoint,json={**params,**bad}).status_code == 422
    assert not calls
    data = api.post(endpoint,json=params).json()
    assert data["compact_receipt"] and data["turnaround_ms"] == turn
    assert data["turnaround_s"] == turn/1000 and data["packet_receipt_saved_s"] == .15
    error = api.post(endpoint,json=params)
    assert error.status_code == 422 and "--compact-receipt" in error.json()["detail"]
    assert len(calls) == 2
