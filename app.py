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
from pathlib import Path
import webbrowser

import uvicorn


def _wait_for_server(server: uvicorn.Server, thread: threading.Thread, timeout_s: float = 30.0) -> bool:
    """Only open a window if this process completed startup and bound its port."""
    deadline = time.monotonic() + timeout_s
    while thread.is_alive() and not server.started and time.monotonic() < deadline:
        thread.join(0.1)
    return server.started and thread.is_alive()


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
    parser.add_argument("--private", action="store_true",
                        help="Discard native browser storage on exit (always on in practice). "
                             "Does not remove station files, settings or saved downloads.")
    args = parser.parse_args(argv)
    desk = args.mail or args.network_lab or args.hf_bench
    if desk and args.host != "127.0.0.1":
        parser.error("Mail & Channels and the HF bench require --host 127.0.0.1")
    if args.port is None:
        args.port = 8768 if args.hf_bench else 8767 if args.network_lab else 8766 if args.mail else 8765
    if not 1 <= args.port <= 65535:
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
        if not _wait_for_server(server, t):
            print(f"ERROR: Skywave could not start on port {args.port}. "
                  "Check the server log or choose a different --port.", file=sys.stderr)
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

        # WebView2 shows Save As for the same user-initiated exports as --web.
        webview.settings["ALLOW_DOWNLOADS"] = True
        private = args.network_lab or args.private
        # Never point a disposable webview at a persistent directory. The
        # renderer may delete the entire private profile on shutdown.
        profile = "hf-bench" if args.hf_bench else "mail" if args.mail else "station"
        storage = None if private else str(Path.home() / ".hf-signal-lab" / "webview" / profile)
        webview.create_window(
            title=title,
            url=url,
            width=1320 if desk else 1560,
            height=900 if desk else 940,
            min_size=(720, 540) if desk else (1180, 740),
            background_color="#0b0e14",
            resizable=True,
        )
        webview.start(debug=args.debug, private_mode=private, storage_path=storage)
    finally:
        server.should_exit = True
        t.join(None if desk else 5)  # Always finish cleanup of the disposable practice hub.
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
