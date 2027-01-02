"""Controllable local stand-ins. No browser, modem or real user data."""
from pathlib import Path
import sys
import time
from types import SimpleNamespace

import pytest
import app as launcher


@pytest.mark.parametrize("args,profile", [
    ([], "station"),
    (["--mail"], "mail"),
    (["--hf-bench"], "hf-bench"),
    (["--hf-bench", "--private"], None),
    (["--network-lab"], None),
    (["--private"], None),
    (["--mail", "--private"], None),
])
def test_native_storage_and_downloads(monkeypatch, tmp_path, args, profile):
    started = []
    windows = []
    stopped = []

    def serve(server):
        server.started = True
        deadline = time.monotonic() + 4
        while not server.should_exit and time.monotonic() < deadline:
            time.sleep(.005)
        stopped.append(server.should_exit)

    def start(**kwargs):
        assert shim.settings["ALLOW_DOWNLOADS"] is True
        started.append(kwargs)

    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setattr(launcher.uvicorn.Server, "run", serve)
    shim = SimpleNamespace(settings={}, start=start,
                           create_window=lambda **kwargs: windows.append(kwargs["url"]))
    monkeypatch.setitem(sys.modules, "webview", shim)
    assert launcher.main(args) == 0
    assert len(windows) == 1 and stopped == [True]
    expected = str(tmp_path / ".hf-signal-lab" / "webview" / profile) if profile else None
    assert started == [dict(debug=False, private_mode=profile is None, storage_path=expected)]


@pytest.mark.parametrize("port", ["0", "-1", "65536"])
def test_full_desk_does_not_launch_on_a_different_port(port):
    with pytest.raises(SystemExit) as exc:
        launcher.main(["--port", port])
    assert exc.value.code == 2
