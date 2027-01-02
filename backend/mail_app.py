"""Loopback-only desks. No weather, Internet or radio startup tasks."""
from __future__ import annotations

from contextlib import asynccontextmanager
import os
from pathlib import Path
import re

from fastapi import Depends, FastAPI, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .providers import hf_bench, network
from .providers.wx_bundle import decode_wx_grid_v2

DIST = Path(__file__).resolve().parents[1] / "frontend" / "dist"
_MAILBOX = "SKYWAVE_MAILBOX_CONFIG"


class _Frame(BaseModel):
    wire_b64: str = Field(min_length=8, max_length=128 * 1024)


def create_app(*, practice: bool = False) -> FastAPI:
    """Run one desk per process. Only the practice lifespan redirects station storage."""
    active_root = None
    active_config = None

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        nonlocal active_root, active_config
        if network.PRACTICE_HUB is not None:
            raise RuntimeError("Practice requires a dedicated process.")
        if not practice:
            yield
            return

        from .network_practice import practice as temporary_stations
        original_root = network.ROOT
        original_config = os.environ.pop(_MAILBOX, None)
        try:
            with temporary_stations() as lab:
                root = lab.root.resolve(strict=True)
                if (not root.is_dir() or root == original_root.resolve()
                        or lab.hub != (lab.config is not None)):
                    raise RuntimeError("Invalid practice station setup.")
                if lab.config is not None:
                    if (not lab.config.is_absolute() or not lab.config.is_file()
                            or not lab.config.resolve().is_relative_to(root.parent)):
                        raise RuntimeError("Invalid practice mailbox setup.")
                    active_config = os.environ[_MAILBOX] = str(lab.config)
                network.ROOT = active_root = root
                network.PRACTICE_HUB = lab.hub
                yield
        finally:
            active_root = active_config = None
            network.ROOT = original_root
            network.PRACTICE_HUB = None
            if original_config is None:
                os.environ.pop(_MAILBOX, None)
            else:
                os.environ[_MAILBOX] = original_config

    def check_storage():
        # Also fail closed for a host which skips the ASGI lifespan protocol.
        if (practice != (network.PRACTICE_HUB is not None)
                or practice and (network.ROOT != active_root or os.getenv(_MAILBOX) != active_config)):
            raise HTTPException(503, "Station storage is unavailable. Restart the desk.")

    app = FastAPI(title="Skywave Mail & Channels", lifespan=lifespan,
                  openapi_url=None, docs_url=None, redoc_url=None)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"])
    app.include_router(network.router, dependencies=[Depends(check_storage)])
    app.include_router(hf_bench.router, dependencies=[Depends(check_storage)])

    @app.get("/api/health", dependencies=[Depends(check_storage)])
    def health():
        return {"status": "ok"}

    @app.post("/api/wx-bundle/decode")
    def decode(body: _Frame):
        try:
            return decode_wx_grid_v2(body.wire_b64)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    return _with_frontend(app, "mail.html", "Mail & Channels")


def create_hf_app() -> FastAPI:
    """A standalone lab with no station, mailbox, rig or dashboard endpoints."""
    app = FastAPI(title="Skywave HF bench", openapi_url=None, docs_url=None, redoc_url=None)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"])
    app.include_router(hf_bench.router)

    @app.get("/api/health")
    def health():
        return {"status": "ok"}

    return _with_frontend(app, "hf.html", "HF bench")


def _with_frontend(app: FastAPI, filename: str, name: str) -> FastAPI:
    @app.get("/")
    def index():
        page = DIST / filename
        if not page.is_file():
            raise HTTPException(503, f"{name} is missing. Build the Skywave frontend.")
        return FileResponse(page, headers={
            "Cache-Control": "no-store",
            "Content-Security-Policy": (
                "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
                "connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
            ),
        })

    @app.get("/skywave.svg")
    def icon():
        path = DIST / "skywave.svg"
        if not path.is_file():
            raise HTTPException(404)
        return FileResponse(path, media_type="image/svg+xml")

    @app.get("/assets/{name}")
    def asset(name: str):
        # Serve Vite's flat output only, never a catch-all SPA or source tree.
        if not re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|css|woff2?|svg|png|webp)", name):
            raise HTTPException(404)
        path = DIST / "assets" / name
        if not path.is_file() or path.resolve().parent != (DIST / "assets").resolve():
            raise HTTPException(404)
        headers = {}
        if re.search(r"-[\w-]{8}\.(?:js|css)$", name):
            headers["Cache-Control"] = "private, max-age=31536000, immutable"
        return FileResponse(path, headers=headers)

    return app
