"""Update or check the small, stdlib-only Fireball Network snapshot."""
import argparse
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / "backend" / "vendor" / "fireball_network"
FILES = ("__init__.py", "wire.py", "store.py", "exchange.py", "airtime.py", "bundle.py",
         "node.py", "batch.py", "server.py", "plan.py", "resume.py")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("fireball", nargs="?", type=Path, default=ROOT.parent / "fireball")
    p.add_argument("--check", action="store_true")
    args = p.parse_args()
    sources = {name: args.fireball / "src" / "hf_ai_modem" / "network" / name for name in FILES}
    sources["LICENSE"] = args.fireball / "LICENSE"
    for name, source in sources.items():
        text = source.read_text(encoding="utf-8")
        target = DEST / name
        if args.check:
            if not target.is_file() or target.read_text(encoding="utf-8") != text:
                raise SystemExit(f"Fireball snapshot differs: {target}")
        else:
            DEST.mkdir(parents=True, exist_ok=True)
            target.write_text(text, encoding="utf-8", newline="\n")
    print(f"{len(sources)} files {'matched' if args.check else 'copied'}")


if __name__ == "__main__":
    main()
