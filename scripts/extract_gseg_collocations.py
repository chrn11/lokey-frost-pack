#!/usr/bin/env python3
"""Extract GSEG-confirmed 4-character collocations from pinyin-bearing Rime dicts.

Why this exists:
  1. Wanxiang jichu.dict.yaml is filtered at weight >= 1000 for general words,
     which drops ~95% of natural 4-character collocations in the 400..999 range
     (e.g. 一件美事=554, 是啥意思=958, 吃下午茶=860, 聊了一下=819).
  2. Flat-weight dicts like rime-ice ext.dict.yaml / others.dict.yaml are floored
     at -3550/-3500 so long-tail entries don't distort rankings, which makes valid
     4-char collocations inside them lose to 2+2 splits.

  Promoting 4-char phrases strongly confirmed by the base pack's own GSEG grammar
  (GSEG(w[:2]->w[2:]) >= threshold) into the 4-char Trie fixes collocations
  systemically across all pinyin-bearing sources without perturbing 2-char
  rankings or importing pinyin-less association dumps.
"""

from __future__ import annotations

import argparse
import struct
import sys
from pathlib import Path

# Trailing/leading glue characters that commonly indicate a cut-off sentence
# fragment rather than a standalone 4-char collocation.
DISALLOWED_BOUNDARY_TAIL = frozenset({"的", "地", "得", "和", "与", "或", "及", "而", "但", "却", "把", "被"})
DISALLOWED_BOUNDARY_HEAD = frozenset({"的", "地", "得", "了", "着", "过", "吗", "呢", "吧", "啊"})

# Flat-weight sources (no frequency info) get a conservative weight below
# mid/high-frequency Wanxiang collocations.
FLAT_WEIGHT = 450

# Score-floor tiers by GSEG confirmation strength. Raw mined weights
# (400..999, flat 450) normalize to about -3060..-3270 in the merged pack,
# which loses whole-sentence decoding to 2+2 splits of common words
# (e.g. 一件美事 -3194 vs 一件+美食 on device, despite winning a naive
# score sum). Emitting a tiered weight floor instead lands mined phrases
# at roughly -2150 / -2250 / -2350 after the wrapper's NORM_Z scaling
# (raised +200 on 2027-01-02: at -2450 一件美事 reached #2 on device but
# still lost whole-sentence decoding to the 一件+美食 assembly)
# (weight * 2.28e8/9.6e8, score = log10(w/NORM_Z)*512), high enough to
# compete as a whole word, while guardBaseTopWords still keeps them
# below established base-pack idioms in the same syllable group.
GSEG_WEIGHT_FLOORS = (
    (320, 60726),  # -> about -2150
    (250, 38730),  # -> about -2250
    (0, 24703),    # -> about -2350
)


def floored_weight(weight: int, gseg: int) -> int:
    for min_gseg, floor in GSEG_WEIGHT_FLOORS:
        if gseg >= min_gseg:
            return max(weight, floor)
    return weight


def open_gseg_reader(pack_path: Path):
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import grammar_segment

    data = pack_path.read_bytes()
    mv = memoryview(data)
    footer_off = len(data) - 16
    etrl_off = footer_off - 32
    gtrl_off = etrl_off - 16
    if bytes(mv[gtrl_off : gtrl_off + 4]) != b"LKGX":
        raise RuntimeError(f"Base pack has no embedded GSEG segment: {pack_path}")
    _, gtrl_ver, gram_off, gram_len = struct.unpack_from("<4s3I", mv, gtrl_off)
    if gtrl_ver != 1 or gram_len < 48:
        raise RuntimeError(f"Invalid GSEG directory in {pack_path}")
    return grammar_segment.GSEGReader(mv[gram_off : gram_off + gram_len])


def is_cjk_bmp(s: str) -> bool:
    return bool(s) and all(0x4E00 <= ord(ch) <= 0x9FFF for ch in s)


def scan_source(spec, rd, min_gseg_default, stats, cands):
    """spec = path[:min:max[:gseg]] ; weight range omitted => flat-weight source."""
    bits = spec.split(":")
    path = Path(bits[0])
    wmin = int(bits[1]) if len(bits) > 1 and bits[1] else None
    wmax = int(bits[2]) if len(bits) > 2 and bits[2] else None
    min_gseg = int(bits[3]) if len(bits) > 3 and bits[3] else min_gseg_default
    tag = path.name
    st = stats.setdefault(tag, {"scanned": 0, "boundary": 0, "kept": 0})
    body = False
    with path.open("r", encoding="utf-8", errors="ignore") as f:
        for raw in f:
            line = raw.rstrip("\r\n")
            if not body:
                if line.strip() == "...":
                    body = True
                continue
            if not line or line.startswith("#"):
                continue
            parts = line.split("\t")
            if len(parts) < 2:
                continue
            surface = parts[0].strip()
            if len(surface) != 4 or not is_cjk_bmp(surface):
                continue
            syls = parts[1].strip().split()
            if len(syls) != 4:
                continue
            if wmin is None:
                weight = FLAT_WEIGHT
            else:
                if len(parts) < 3 or not parts[2].strip().isdigit():
                    continue
                weight = int(parts[2].strip())
                if weight < wmin or weight > wmax:
                    continue
            st["scanned"] += 1
            if surface[0] in DISALLOWED_BOUNDARY_HEAD or surface[-1] in DISALLOWED_BOUNDARY_TAIL:
                st["boundary"] += 1
                continue
            gseg = rd.score_transition("", surface[:2], surface[2:])
            if gseg < min_gseg:
                continue
            st["kept"] += 1
            weight = floored_weight(weight, gseg)
            key = (surface, " ".join(syls))
            if key not in cands or cands[key][0] < weight:
                cands[key] = (weight, tag)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Extract GSEG-confirmed 4-char collocations from pinyin-bearing Rime dicts."
    )
    parser.add_argument("--base-pack", type=Path, required=True)
    parser.add_argument(
        "--source", action="append", default=[],
        help="path[:minWeight:maxWeight[:minGseg]]; omit weights for flat-weight dicts",
    )
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--min-gseg", type=int, default=180)
    args = parser.parse_args()
    if not args.source:
        parser.error("at least one --source is required")

    rd = open_gseg_reader(args.base_pack)
    stats: dict = {}
    cands: dict = {}
    for spec in args.source:
        scan_source(spec, rd, args.min_gseg, stats, cands)

    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("w", encoding="utf-8") as out:
        out.write("---\nname: gseg4-collocations\nversion: \"2\"\nsort: by_weight\n...\n")
        for (surface, syl), (weight, _tag) in sorted(cands.items()):
            out.write(f"{surface}\t{syl}\t{weight}\n")

    for tag, st in stats.items():
        print(f"  {tag}: scanned={st['scanned']:,} boundary_filtered={st['boundary']:,} gseg_kept={st['kept']:,}")
    print(f"GSEG 4-char collocations extracted: {len(cands):,} unique (default gseg>={args.min_gseg})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
