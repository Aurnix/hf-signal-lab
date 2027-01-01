"""Desktop launcher for Aurnix Skywave — Weather Station & Comms Terminal.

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


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Aurnix Skywave Desktop App")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--mail", action="store_true",
                      help="Local Mail & Channels with saved stations (loopback only)")
    mode.add_argument("--network-lab", action="store_true",
                      help="Practice Mail & Channels with disposable stations (loopback only)")
    mode.add_argument("--hf-bench", action="store_true",
                      help="Open the isolated 2.7 kHz HF bench and field log (loopback only)")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (use 0.0.0.0 for LAN PWS push)")
    parser.add_argument("--port", type=int,
                        help="HTTP port (default 8765, --mail 8766, --network-lab 8767, --hf-bench 8768)")
    parser.add_argument("--web", action="store_true", help="Open in default browser instead of native window")
    parser.add_argument("--server-only", action="store_true", help="Run backend server only (no UI window)")
    parser.add_argument("--debug", action="store_true", help="Enable WebView DevTools")
    args = parser.parse_args(argv)
    desk = args.mail or args.network_lab or args.hf_bench
    if desk and args.host != "127.0.0.1":
        parser.error("Mail & Channels and the HF bench require --host 127.0.0.1")
    if args.port is None:
        args.port = 8768 if args.hf_bench else 8767 if args.network_lab else 8766 if args.mail else 8765
    if desk and not 1 <= args.port <= 65535:
        parser.error("--port must be between 1 and 65535")

    application = "backend.main:app"
    title = "Aurnix Skywave — Weather Station v1.0.0-beta"
    if args.hf_bench:
        from backend.mail_app import create_hf_app
        application = create_hf_app()
        title = "Aurnix Skywave — Fireball HF bench"
    elif desk:
        from backend.mail_app import create_app
        application = create_app(practice=args.network_lab)
        title = "Aurnix Skywave — Mail & Channels" + (" · Practice" if args.network_lab else "")

    config = uvicorn.Config(
        application,
        host=args.host,
        port=args.port,
        log_level="info" if args.server_only else "warning",
        proxy_headers=not desk,
        lifespan="on" if desk else "auto",
    )
    server = uvicorn.Server(config)

    if args.server_only:
        try:
            server.run()
        except KeyboardInterrupt:
            # Recent Uvicorn versions re-raise Ctrl+C after lifespan cleanup.
            pass
        return 0

    t = threading.Thread(target=server.run, daemon=True)
    t.start()

    url = f"http://127.0.0.1:{args.port}"
    try:
        if desk:
            # Wait for this process to finish its lifespan setup and bind.
            # A probe could follow a proxy or open an unrelated server on a busy port.
            while t.is_alive() and not server.started:
                t.join(0.1)
            ready = server.started and t.is_alive()
        else:
            ready = _wait_for_server(f"{url}/api/health")
        if not ready:
            print("ERROR: Aurnix Skywave backend failed to start.", file=sys.stderr)
            return 1

        if args.web:
            print(f"Aurnix Skywave running at {url}")
            webbrowser.open(url)
            try:
                while t.is_alive():
                    time.sleep(0.5)
            except KeyboardInterrupt:
                pass
            return 0

        import webview

        webview.create_window(
            title=title,
            url=url,
            width=1320 if desk else 1560,
            height=900 if desk else 940,
            min_size=(720, 540) if desk else (1180, 740),
            background_color="#0b0e14",
            resizable=True,
        )
        webview.start(debug=args.debug)
    finally:
        server.should_exit = True
        if desk:
            t.join()  # Shut down the optional local practice hub and remove its files.
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
