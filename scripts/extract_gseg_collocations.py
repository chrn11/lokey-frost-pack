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


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Extract GSEG-confirmed 4-char collocations from a Rime dict."
    )
    parser.add_argument("--base-pack", type=Path, required=True)
    parser.add_argument("--dict", dest="dict_path", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--min-weight", type=int, default=400)
    parser.add_argument("--max-weight", type=int, default=999)
    parser.add_argument("--min-gseg", type=int, default=180)
    args = parser.parse_args()

    rd = open_gseg_reader(args.base_pack)

    kept_lines: list[str] = []
    scanned = 0
    filtered_boundary = 0
    body = False

    with args.dict_path.open("r", encoding="utf-8", errors="ignore") as f:
        for raw in f:
            line = raw.rstrip("\r\n")
            if not body:
                if line.strip() == "...":
                    body = True
                continue
            if not line or line.startswith("#"):
                continue
            parts = line.split("\t")
            if len(parts) < 3:
                continue
            surface = parts[0].strip()
            if len(surface) != 4 or not is_cjk_bmp(surface):
                continue
            w_str = parts[2].strip()
            if not w_str.isdigit():
                continue
            weight = int(w_str)
            if weight < args.min_weight or weight > args.max_weight:
                continue
            scanned += 1
            if surface[0] in DISALLOWED_BOUNDARY_HEAD or surface[-1] in DISALLOWED_BOUNDARY_TAIL:
                filtered_boundary += 1
                continue
            syls = parts[1].strip().split()
            if len(syls) != 4:
                continue
            gseg_sc = rd.score_transition("", surface[:2], surface[2:])
            if gseg_sc < args.min_gseg:
                continue
            kept_lines.append(line)

    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("w", encoding="utf-8") as out:
        out.write("---\nname: wanxiang-jichu-gseg4\nversion: \"1\"\nsort: by_weight\n...\n")
        for line in kept_lines:
            out.write(line + "\n")

    print(
        f"GSEG 4-char collocations extracted: {len(kept_lines):,} / {scanned:,} "
        f"(weight={args.min_weight}..{args.max_weight}, gseg>={args.min_gseg}, "
        f"boundary_filtered={filtered_boundary:,})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
