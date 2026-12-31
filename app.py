"""Desktop launcher for HF-AI Signal Lab — Weather Station & Comms Terminal.

Runs the local FastAPI backend in-process and opens a native Windows WebView2
window (via pywebview). Use --web to open in the default browser instead,
or --server-only to serve headless for dev/QA.
"""
from __future__ import annotations

import argparse
import sys
import threading
import time
import urllib.request
import webbrowser

import uvicorn


def _wait_for_server(url: str, timeout_s: float = 15.0) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.0) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            time.sleep(0.15)
    return False


def main() -> int:
    parser = argparse.ArgumentParser(description="HF-AI Signal Lab Desktop App")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (use 0.0.0.0 for LAN PWS push)")
    parser.add_argument("--port", type=int, default=8765, help="Local HTTP port")
    parser.add_argument("--web", action="store_true", help="Open in default browser instead of native window")
    parser.add_argument("--server-only", action="store_true", help="Run backend server only (no UI window)")
    parser.add_argument("--debug", action="store_true", help="Enable WebView DevTools")
    args = parser.parse_args()

    config = uvicorn.Config(
        "backend.main:app",
        host=args.host,
        port=args.port,
        log_level="info" if args.server_only else "warning",
    )
    server = uvicorn.Server(config)

    if args.server_only:
        server.run()
        return 0

    t = threading.Thread(target=server.run, daemon=True)
    t.start()

    url = f"http://127.0.0.1:{args.port}"
    if not _wait_for_server(f"{url}/api/health"):
        print("ERROR: HF-AI Signal Lab backend failed to start.", file=sys.stderr)
        return 1

    if args.web:
        print(f"HF-AI Signal Lab running at {url}")
        webbrowser.open(url)
        try:
            while t.is_alive():
                time.sleep(0.5)
        except KeyboardInterrupt:
            pass
        return 0

    import webview

    webview.create_window(
        title="HF-AI Signal Lab — Weather Station v1.0.0-beta",
        url=url,
        width=1560,
        height=940,
        min_size=(1180, 740),
        background_color="#0b0e14",
        resizable=True,
    )
    webview.start(debug=args.debug)
    server.should_exit = True
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
