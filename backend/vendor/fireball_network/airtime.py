"""First-attempt Direct airtime for a network envelope. No modem dependency."""
from __future__ import annotations

from .wire import MAX_WIRE

# recommend_mcs(snr_db, 3, margin_db=0, max_mcs=10), 2.4 kHz, 84 data symbols/block.
_MODES = {5: (4, 2, .60), 10: (6, 4, .54), 15: (8, 5, .75), 20: (10, 6, 5/6)}


def _capacity(snr_db: int, blocks: int) -> int:
    if type(snr_db) is not int or snr_db not in _MODES:
        raise ValueError("Select +5, +10, +15 or +20 dB")
    _, bits, rate = _MODES[snr_db]
    return round(blocks * 84 * bits * rate) // 8 - 10


def packet_budget(snr_db: int) -> int:
    """Maximum payload across all five Direct slots at the selected SNR."""
    return 5 * _capacity(snr_db, 19)


def estimate(size: int, *, snr_db: int = 20, turnaround_ms: int = 550) -> dict:
    """Seconds include one link receipt per packet. Exclude retries and return envelope."""
    if type(size) is not int or not 1 <= size <= MAX_WIRE:
        raise ValueError("Invalid envelope size")
    if type(turnaround_ms) is not int or not 0 <= turnaround_ms <= 5000:
        raise ValueError("Turnaround must be from 0 to 5000 ms")
    full = _capacity(snr_db, 19)
    mcs = _MODES[snr_db][0]
    header = 19 if size > 5 * full else 0
    width = 5 * full - header
    chunks = (size + width - 1) // width
    last = size - (chunks - 1) * width + header
    slots = (last - 1) // full
    tail = next(n for n in range(4, 20) if _capacity(snr_db, n) >= last - slots * full)
    blocks = 95 * (chunks - 1) + 19 * slots + tail
    seconds = blocks * .05 + chunks * (2 * 13/120 + .150 + turnaround_ms/1000)
    return dict(seconds=seconds, wire_bytes=size, chunks=chunks, blocks=blocks,
                snr_db=snr_db, turnaround_ms=turnaround_ms, mcs=mcs)
