"""OpenX6X00-compatible theme loader, normalizer, and exporter."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

PROJECT_ROOT = Path(__file__).resolve().parents[2]
BUILTIN_THEMES_DIR = PROJECT_ROOT / "themes"
USER_THEMES_DIR = Path.home() / ".hf-signal-lab" / "themes"

THEME_DISPLAY_NAMES = {
    "signal_lab": "Signal Lab Slate",
    "ops_room": "X6100 Ops Room",
    "nerv": "X6100 NERV",
    "night": "X6100 Night Vision",
    "codec": "X6100 Codec",
    "holo": "X6100 Holo",
}

DEFAULT_WATERFALL = [
    "#060912",
    "#0b1630",
    "#0d2b57",
    "#114f8a",
    "#1a87b8",
    "#35d4e8",
    "#f59e0b",
    "#facc15",
    "#fff6cc",
]


def _pick(colors: dict[str, Any], *keys: str, default: str) -> str:
    for k in keys:
        v = colors.get(k)
        if isinstance(v, str) and v.startswith("#"):
            return v
    return default


def normalize_theme(theme_id: str, raw: dict[str, Any], source: str = "builtin") -> dict[str, Any]:
    """Convert any OpenX6X00 theme.json into normalized desktop CSS tokens + waterfall LUT."""
    c = raw.get("colors", {}) if isinstance(raw.get("colors"), dict) else {}
    bg = _pick(c, "bg", "veil", default="#0b0e14")
    panel = _pick(c, "panel", "dialog", "strip", "bar", default="#131923")
    panel_alt = _pick(c, "card", "row", "strip", "btn", default="#171f2b")
    bar = _pick(c, "bar", "side", "list", default="#0f141c")
    border = _pick(c, "panel_border", "bar_border", "line", "dialog_border", default="#263140")
    border_strong = _pick(c, "dialog_border", "strip_border", "focus", "accent", default="#38bdf8")

    text = _pick(c, "text", default="#d4dde7")
    text_value = _pick(c, "text_value", "sel_text", "text", default="#eef4fa")
    text_soft = _pick(c, "text_soft", "text_dim", default="#9aa8b8")
    text_dim = _pick(c, "text_dim", "text_mute", default="#7a8899")
    text_mute = _pick(c, "text_mute", "text_faint", default="#5d6b7a")
    text_head = _pick(c, "text_head", "accent", default="#8b98a8")

    accent = _pick(c, "accent", "focus", "info", default="#58a6ff")
    accent_soft = _pick(c, "accent_soft", "digi", "accent", default="#38bdf8")
    ok = _pick(c, "ok", "action", "tune_good", "digi", default="#3fb950")
    ok_bg = _pick(c, "ok_bg", default="#102819")
    warn = _pick(c, "warn", "new", "mode_bg", default="#f59e0b")
    warn_bg = _pick(c, "warn_bg", default="#2b200d")
    err = _pick(c, "err", "alert", "tx", default="#f85149")
    err_bg = _pick(c, "err_bg", "alert_bg", default="#361316")
    info = _pick(c, "info", "accent", default="#58a6ff")

    mode_bg = _pick(c, "mode_bg", "warn", "accent", default="#f59e0b")
    mode_text = _pick(c, "mode_text", "title_text", "focus_text", default="#110b02")
    sel_bg = _pick(c, "sel_bg", "btn_active", "near_bg", default="#152b3f")
    sel_border = _pick(c, "sel_border", "btn_active_border", "accent", default="#58a6ff")
    btn = _pick(c, "btn", "panel", default="#161e2a")
    btn_border = _pick(c, "btn_border", "panel_border", default="#2b3748")
    btn_text = _pick(c, "btn_text", "text", default="#c9d4e0")
    meter_bar = _pick(c, "meter_bar", "ok_bar", "ok", default="#3fb950")
    meter_weak = _pick(c, "meter_weak", "track", "off", default="#233447")
    vfo = _pick(c, "vfo", "text_value", default="#eef4fa")
    vfo_line = _pick(c, "vfo_line", "warn", "err", default="#f59e0b")

    wf = raw.get("waterfall")
    if not isinstance(wf, list) or len(wf) < 3:
        # Derive a theme-synced waterfall ramp when theme.json omits waterfall (e.g. Holo/Codec)
        wf = [bg, panel, border, info, accent, accent_soft, warn, text_value]

    radius = int(raw.get("radius", 6)) if isinstance(raw.get("radius"), (int, float)) else 6
    radius_btn = int(raw.get("radius_btn", 4)) if isinstance(raw.get("radius_btn"), (int, float)) else 4

    name = raw.get("name") or THEME_DISPLAY_NAMES.get(theme_id, theme_id.replace("_", " ").title())
    return {
        "id": theme_id,
        "name": name,
        "source": source,
        "ops_room": bool(raw.get("ops_room", False)),
        "radius": radius,
        "radius_btn": radius_btn,
        "waterfall": wf,
        "css": {
            "--bg": bg,
            "--bar": bar,
            "--panel": panel,
            "--panel-alt": panel_alt,
            "--border": border,
            "--border-strong": border_strong,
            "--text": text,
            "--text-value": text_value,
            "--text-soft": text_soft,
            "--text-dim": text_dim,
            "--text-mute": text_mute,
            "--text-head": text_head,
            "--accent": accent,
            "--accent-soft": accent_soft,
            "--ok": ok,
            "--ok-bg": ok_bg,
            "--warn": warn,
            "--warn-bg": warn_bg,
            "--err": err,
            "--err-bg": err_bg,
            "--info": info,
            "--mode-bg": mode_bg,
            "--mode-text": mode_text,
            "--sel-bg": sel_bg,
            "--sel-border": sel_border,
            "--btn": btn,
            "--btn-border": btn_border,
            "--btn-text": btn_text,
            "--meter-bar": meter_bar,
            "--meter-weak": meter_weak,
            "--vfo": vfo,
            "--vfo-line": vfo_line,
            "--radius": f"{radius}px",
            "--radius-btn": f"{radius_btn}px",
        },
        "raw": raw,
    }


def list_themes() -> list[dict[str, Any]]:
    """Return all built-in + user-imported OpenX6X00 themes, signal_lab first."""
    found: dict[str, dict[str, Any]] = {}
    if BUILTIN_THEMES_DIR.exists():
        for p in sorted(BUILTIN_THEMES_DIR.glob("*.json")):
            try:
                raw = json.loads(p.read_text(encoding="utf-8"))
                found[p.stem] = normalize_theme(p.stem, raw, source="builtin")
            except Exception:
                continue

    if USER_THEMES_DIR.exists():
        for p in sorted(USER_THEMES_DIR.glob("*.json")):
            try:
                raw = json.loads(p.read_text(encoding="utf-8"))
                found[p.stem] = normalize_theme(p.stem, raw, source="user")
            except Exception:
                continue

    order = ["signal_lab", "ops_room", "nerv", "night", "codec", "holo"]
    ordered: list[dict[str, Any]] = []
    for tid in order:
        if tid in found:
            ordered.append(found.pop(tid))
    for tid in sorted(found.keys()):
        ordered.append(found[tid])
    return ordered


def get_theme(theme_id: str) -> dict[str, Any]:
    themes = {t["id"]: t for t in list_themes()}
    return themes.get(theme_id) or themes.get("signal_lab") or next(iter(themes.values()))


def save_user_theme(theme_id: str, raw: dict[str, Any]) -> dict[str, Any]:
    safe_id = "".join(ch if ch.isalnum() or ch in ("_", "-") else "_" for ch in theme_id.lower()).strip("_")
    if not safe_id:
        safe_id = "custom_theme"
    if not isinstance(raw.get("colors"), dict):
        raise ValueError("OpenX6X00 theme.json must contain a 'colors' object")
    USER_THEMES_DIR.mkdir(parents=True, exist_ok=True)
    path = USER_THEMES_DIR / f"{safe_id}.json"
    path.write_text(json.dumps(raw, indent=2), encoding="utf-8")
    return normalize_theme(safe_id, raw, source="user")
