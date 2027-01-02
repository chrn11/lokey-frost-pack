#!/usr/bin/env python3
"""Extract GSEG-confirmed 4-character collocations from Wanxiang jichu.dict.yaml.

Why this exists:
  Wanxiang jichu.dict.yaml is filtered at weight >= 1000 for general words, which
  drops ~95% of natural 4-character Chinese collocations (whose raw counts sit in
  the 400..999 range, e.g. 一件美事=554, 是啥意思=958, 吃下午茶=860, 聊了一下=819).
  When a 4-char collocation A+B is missing from the Trie and B has a much higher-
  frequency homophone B' (e.g. 美事 -3294 vs 美食 -2299), GSEG's conservative
  transition bonus (max ~418) cannot overcome the ~1000-point unigram deficit.

  Promoting Wanxiang 4-char phrases that are BOTH corpus-frequent (400..999) AND
  strongly confirmed by the base pack's own GSEG grammar (GSEG(w[:2]->w[2:]) >= 180)
  into the 4-char Trie fixes tens of thousands of collocations systemically without
  perturbing 2-char rankings or introducing unverified noise.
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


def load_readings(paths):
    """word (2-char) -> most frequent reading, taken from dicts that carry pinyin."""
    from collections import Counter, defaultdict

    acc = defaultdict(Counter)
    for path in paths:
        body = False
        with Path(path).open("r", encoding="utf-8", errors="ignore") as f:
            for raw in f:
                line = raw.rstrip("\r\n")
                if not body:
                    if line.strip() == "...":
                        body = True
                    continue
                parts = line.split("\t")
                if len(parts) < 2 or len(parts[0]) != 2 or line.startswith("#"):
                    continue
                syls = parts[1].split()
                if len(syls) != 2:
                    continue
                w = int(parts[2]) if len(parts) > 2 and parts[2].strip().isdigit() else 1
                acc[parts[0]][" ".join(syls)] += max(w, 1)
    return {w: c.most_common(1)[0][0] for w, c in acc.items()}


READINGS: dict = {}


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
            no_pinyin = parts[1].strip().isdigit()
            if no_pinyin:
                parts = [parts[0], ""] + parts[1:]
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
            if no_pinyin:
                # pinyin-less source: derive from the two 2-char halves' dominant readings
                ra, rb = READINGS.get(surface[:2]), READINGS.get(surface[2:])
                if not ra or not rb:
                    st["noreading"] = st.get("noreading", 0) + 1
                    continue
                syls = (ra + " " + rb).split()
            else:
                syls = parts[1].strip().split()
            if len(syls) != 4:
                continue
            if rd.score_transition("", surface[:2], surface[2:]) < min_gseg:
                continue
            st["kept"] += 1
            key = (surface, " ".join(syls))
            if key not in cands or cands[key][0] < weight:
                cands[key] = (weight, tag)


# Flat-weight sources (no frequency info) get a mid-range weight.
FLAT_WEIGHT = 450


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Extract GSEG-confirmed 4-char collocations from Rime dicts."
    )
    parser.add_argument("--base-pack", type=Path, required=True)
    parser.add_argument(
        "--source", action="append", default=[],
        help="path[:minWeight:maxWeight[:minGseg]]; omit weights for flat-weight dicts",
    )
    parser.add_argument(
        "--readings", action="append", default=[],
        help="dict with pinyin used to derive readings for pinyin-less sources",
    )
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--min-gseg", type=int, default=180)
    args = parser.parse_args()
    if not args.source:
        parser.error("at least one --source is required")

    rd = open_gseg_reader(args.base_pack)
    READINGS.update(load_readings(args.readings))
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
        print(f"  {tag}: scanned={st['scanned']:,} boundary_filtered={st['boundary']:,} gseg_kept={st['kept']:,} noreading={st.get('noreading',0):,}")
    print(f"GSEG 4-char collocations extracted: {len(cands):,} unique (default gseg>={args.min_gseg})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
