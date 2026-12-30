#!/usr/bin/env python3
"""Fetch Sogou 网络流行新词【官方推荐】(.scel) and convert to a Rime dict.yaml.

The scel extension field is a rank-like permutation, not a usable frequency,
so every entry gets a fixed moderate weight. On any failure this writes a
header-only dict and exits 0, so a Sogou outage never breaks the pack build.
"""
import struct
import sys
import urllib.request

URL = (
    "https://pinyin.sogou.com/d/dict/download_cell.php?id=4"
    "&name=%E7%BD%91%E7%BB%9C%E6%B5%81%E8%A1%8C%E6%96%B0%E8%AF%8D"
    "%E3%80%90%E5%AE%98%E6%96%B9%E6%8E%A8%E8%8D%90%E3%80%91&f=detail"
)
WEIGHT = 5000
HEADER = """# Rime dictionary
# encoding: utf-8
# Source: Sogou 网络流行新词【官方推荐】 (cell dict id=4), converted from .scel
---
name: sogou_hot
version: "auto"
sort: by_weight
...
"""


def parse_scel(data: bytes):
    pos = 0x1540
    count, = struct.unpack_from("<I", data, pos)
    pos += 4
    pinyin = {}
    for _ in range(count):
        idx, ln = struct.unpack_from("<HH", data, pos)
        pos += 4
        pinyin[idx] = data[pos:pos + ln].decode("utf-16-le")
        pos += ln
    words = []
    while pos + 4 <= len(data):
        same, py_bytes = struct.unpack_from("<HH", data, pos)
        if same == 0 or py_bytes == 0 or py_bytes % 2:
            break  # trailing footer
        pos += 4
        idxs = struct.unpack_from("<%dH" % (py_bytes // 2), data, pos)
        pos += py_bytes
        py = " ".join(pinyin[i].lower() for i in idxs)
        for _ in range(same):
            wlen, = struct.unpack_from("<H", data, pos)
            pos += 2
            word = data[pos:pos + wlen].decode("utf-16-le")
            pos += wlen
            elen, = struct.unpack_from("<H", data, pos)
            pos += 2 + elen
            words.append((word, py))
    return words


def main() -> int:
    out_path = sys.argv[1] if len(sys.argv) > 1 else "/tmp/sogou-hot.dict.yaml"
    try:
        req = urllib.request.Request(URL, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=60) as resp:
            data = resp.read()
        words = parse_scel(data)
        if len(words) < 1000:
            raise ValueError(f"only {len(words)} words parsed, treating as failure")
    except Exception as exc:  # fail soft: build continues without hot words
        print(f"::warning::Sogou hot-words fetch failed ({exc}); continuing without it")
        with open(out_path, "w", encoding="utf-8") as fh:
            fh.write(HEADER)
        return 0

    seen = set()
    lines = []
    for word, py in words:
        if not (2 <= len(word) <= 8):
            continue
        if not all(s.isalpha() and s.islower() for s in py.split()):
            continue
        if (word, py) in seen:
            continue
        seen.add((word, py))
        lines.append(f"{word}\t{py}\t{WEIGHT}")
    with open(out_path, "w", encoding="utf-8") as fh:
        fh.write(HEADER)
        fh.write("\n".join(lines) + "\n")
    print(f"Sogou hot words: {len(words)} parsed, {len(lines)} written to {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
