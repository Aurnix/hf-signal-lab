"""Disposable stations, optional real TLS on loopback, no application settings."""
import base64
import json
import os
import subprocess
from threading import enumerate as threads

import pytest

from backend import network_practice as demo
from backend.providers import network_mailbox as mailbox
from backend.vendor.fireball_network import exchange
from backend.vendor.fireball_network.store import Store, stations


def _check_local(setup):
    assert setup.root.is_absolute() and stations(setup.root) == ["FIELD1", "FIELD2"]
    first, second = [Store.at(setup.root, name) for name in ("FIELD1", "FIELD2")]
    messages = first.snapshot()["messages"]
    assert all("Practice" in msg["body"] for msg in messages)
    mail, = [m for m in messages if m["kind"] == "mail"]
    assert mail["status"] == "received" and not mail["read"] and mail["sender"] == "FIELD2"
    post, = [m for m in messages if m["kind"] == "post"]
    assert post["topic"] == "skywave/general" and "@FIELD1" in post["body"]
    pending, = [m for m in messages if m["status"] == "queued"]
    assert pending["kind"] == "dm" and pending["to"] == "FIELD2"
    result = exchange.sync(first, second)
    assert result["receipts"] == result["sent"] == 1
    assert first.snapshot()["messages"][-1]["status"] == "delivered"
    assert not exchange.sync(first, second)["wire_bytes"]


@pytest.mark.parametrize("failure", ["missing", "unusable"])
def test_two_local_profiles_without_openssl_or_network(monkeypatch, failure):
    def fail(*args):
        raise subprocess.CalledProcessError(1, "fixture")

    monkeypatch.setattr(demo, "_openssl", lambda: "fixture" if failure == "unusable" else None)
    monkeypatch.setattr(demo, "_credentials", fail)
    monkeypatch.setattr(demo.socket, "create_server", lambda *_a, **_k: pytest.fail("Unexpected listener"))
    monkeypatch.setenv("SKYWAVE_MAILBOX_CONFIG", "untouched-host-setting")
    with demo.practice() as setup:
        assert not setup.hub and setup.config is None
        _check_local(setup)
        assert os.environ["SKYWAVE_MAILBOX_CONFIG"] == "untouched-host-setting"
    assert not setup.root.parent.exists()
    assert os.environ["SKYWAVE_MAILBOX_CONFIG"] == "untouched-host-setting"


@pytest.fixture
def tls(monkeypatch):
    if not demo._openssl():
        pytest.skip("Practice TLS requires the optional OpenSSL command")
    monkeypatch.delenv("SKYWAVE_MAILBOX_CONFIG", raising=False)
    monkeypatch.setattr(mailbox, "_links", {})
    monkeypatch.setattr(mailbox, "_reviews", {})
    previous = set(threads())
    with demo.practice() as setup:
        assert setup.hub and setup.config.is_absolute()
        assert "SKYWAVE_MAILBOX_CONFIG" not in os.environ
        assert setup.config.parent.parent == setup.root.parent
        mapping = json.loads(setup.config.read_text("utf-8"))
        assert list(mapping) == ["FIELD1"] and list(mapping["FIELD1"]) == ["HUB"]
        target = mapping["FIELD1"]["HUB"]
        assert target["address"] == "127.0.0.1" and 0 < target["port"] <= 65535
        with monkeypatch.context() as app:
            app.setenv("SKYWAVE_MAILBOX_CONFIG", str(setup.config))
            yield setup
    assert not setup.root.parent.exists()
    assert not [t for t in threads() if t not in previous and t.name == "practice-mailbox"]
    assert "SKYWAVE_MAILBOX_CONFIG" not in os.environ


def _review(first, *, live=False):
    summary = mailbox.mailbox_preview(first, "HUB")
    assert summary["topics"] == ["skywave/general"] and not summary["accept_relay"]
    confirm = summary["confirmation"]
    return dict(peer="HUB", review=summary["review"], revision=summary["revision"],
                confirmation=f"LINK {confirm} 15 MIN" if live else confirm)


def test_manual_mailbox_delivers_file_without_answering_welcome(tls):
    _check_local(tls)
    first = Store.at(tls.root, "FIELD1")
    assert mailbox.mailbox_peers(first)["peers"] == ["HUB"]
    assert not mailbox.mailbox_peers(Store.at(tls.root, "FIELD2"))["configured"]
    result = mailbox.mailbox_poll(first, **_review(first))
    assert result["received"] == 2
    assert mailbox.mailbox_poll(first, **_review(first))["acked"] == 1
    assert not mailbox.mailbox_poll(first, **_review(first))["received"]
    messages = [m for m in first.snapshot()["messages"] if m["sender"] == "HUB"]
    assert len(messages) == 2 and all("Practice" in m["body"] and not m["parent"] for m in messages)
    mail, = [m for m in messages if m["kind"] == "mail"]
    attachment = first.attachment(mail["id"], 0)
    assert attachment.name == "practice-signal-log.csv"
    assert b"FIELD1,14:25,59,Clear" in attachment.data
    assert mail["arrival"]["link"] == "ip"


def test_live_link_acknowledges_new_posts_once_without_echoing_text_or_files(tls):
    first = Store.at(tls.root, "FIELD1")
    link = mailbox.mailbox_link_start(first, **_review(first, live=True))
    poll = lambda: mailbox.mailbox_link_poll(first, "HUB", session=link["session"])
    try:
        assert poll()["received"] == 2
        fresh = [first.queue(dict(kind="post", topic="skywave/general", body=f"test marker {i}",
                                  files=[dict(name="local.txt", data=base64.b64encode(b"marker").decode())]))
                 for i in range(2)]
        poll()
        assert poll()["received"] == 2
        assert not poll()["received"]
        replies = [m for m in first.snapshot()["messages"] if m["sender"] == "HUB" and m["parent"]]
        assert len(replies) == 2 and {r["parent"] for r in replies} == {m["id"] for m in fresh}
        assert all(r["kind"] == "post" and r["topic"] == "skywave/general" and not r["files"]
                   and "Practice" in r["body"] and "marker" not in r["body"] for r in replies)
    finally:
        mailbox.mailbox_link_stop(first.call, first.path, "HUB", session=link["session"])


def test_concurrent_practice_sessions_are_isolated_and_clean_up_on_exception(tls):
    with pytest.raises(ValueError, match="stop this practice"):
        with demo.practice() as other:
            assert other.hub and other.root != tls.root
            targets = [json.loads(p.config.read_text("utf-8"))["FIELD1"]["HUB"] for p in (tls, other)]
            assert targets[0]["port"] != targets[1]["port"]
            pins = [json.loads((p.config.parent / "FIELD1.json").read_text())["peers"]["HUB"]["sha256"]
                    for p in (tls, other)]
            assert pins[0] != pins[1]
            raise ValueError("stop this practice")
    assert not other.root.parent.exists() and tls.root.is_dir()
