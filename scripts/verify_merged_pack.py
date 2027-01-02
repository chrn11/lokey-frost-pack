#!/usr/bin/env python3
"""Permanent regression verifier for the merged .lokeypack build.

Checks invariants that verify_lokeypack.py (tuned to upstream rime-frost) does
not cover:
1. Studio repack stats have zero missed score overrides or English boosts.
2. Rare single-character demotion does not cascade onto common characters.
3. Association table is strictly sorted in UTF-8 byte order and free of U+FFFD
   mojibake from surrogate-pair splits.
4. All owner-maintained calibration files (score-overrides, english-boost)
   took effect in the compiled binary.
5. Key homophone ordering and calibration assertions hold.
"""

from __future__ import annotations

import argparse
import json
import struct
import sys
from pathlib import Path


def load_common_chars(common_chars_path: Path | None, data_dir: Path) -> set[str]:
    if common_chars_path is not None and common_chars_path.is_file():
        chars: set[str] = set()
        body = False
        for raw in common_chars_path.read_text(encoding="utf-8").splitlines():
            if not body:
                if raw.strip() == "...":
                    body = True
                continue
            if not raw or raw.startswith("#"):
                continue
            surf = raw.split("\t")[0].strip()
            if len(surf) == 1:
                chars.add(surf)
        return chars
    fallback = data_dir / "model_chars.txt"
    if fallback.is_file():
        return set(fallback.read_text(encoding="utf-8").strip())
    return set()


def load_score_overrides(path: Path) -> list[tuple[str, tuple[str, ...], int]]:
    if not path.is_file():
        return []
    out: list[tuple[str, tuple[str, ...], int]] = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        if not raw or raw.startswith("#"):
            continue
        parts = raw.split("\t")
        if len(parts) < 3:
            continue
        surf = parts[0].strip()
        syls = tuple(parts[1].strip().split())
        score = int(round(float(parts[2])))
        if surf and syls:
            out.append((surf, syls, score))
    return out


def load_english_boost(path: Path) -> list[tuple[str, str, int]]:
    if not path.is_file():
        return []
    out: list[tuple[str, str, int]] = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        if not raw or raw.startswith("#"):
            continue
        parts = raw.split("\t")
        if len(parts) < 3:
            continue
        key = parts[0].strip().lower()
        surf = parts[1].strip()
        score = int(round(float(parts[2])))
        if key and surf:
            out.append((key, surf, score))
    return out


def main() -> int:
    repo_root = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser(description="Run merged-pack regression assertions.")
    parser.add_argument("pack", type=Path, help="Path to merged .lokeypack file")
    parser.add_argument("--stats", type=Path, default=None, help="Path to studio_stats.json")
    parser.add_argument(
        "--common-chars",
        type=Path,
        default=None,
        help="Path to 8105.dict.yaml (falls back to data/model_chars.txt)",
    )
    parser.add_argument("--data-dir", type=Path, default=repo_root / "data")
    args = parser.parse_args()

    errors: list[str] = []

    def check(cond: bool, msg: str) -> None:
        if not cond:
            errors.append(msg)

    raw = args.pack.read_bytes()
    mv = memoryview(raw)
    hdr = struct.unpack_from("<18I", mv, 0)
    (
        magic,
        version,
        syl_count,
        syl_off,
        node_count,
        node_off,
        edge_count,
        edge_off,
        word_count,
        word_off,
        jp_count,
        jp_off,
        en_count,
        en_off,
        pool_size,
        pool_off,
        assoc_count,
        assoc_off,
    ) = hdr
    check(magic == 0x464C4B4C and version == 2, f"Invalid header magic={hex(magic)} version={version}")
    if errors:
        for e in errors:
            print(f"ERROR: {e}", file=sys.stderr)
        return 1

    syl_to_id: dict[str, int] = {}
    id_to_syl: dict[int, str] = {}
    for sid in range(1, syl_count + 1):
        raw8, _, slen, _, _ = struct.unpack_from("<8sBBHI", mv, syl_off + sid * 16)
        s = bytes(raw8[:slen]).decode("ascii")
        syl_to_id[s] = sid
        id_to_syl[sid] = s

    def read_str(s_off: int, s_len: int) -> str:
        return bytes(mv[pool_off + s_off : pool_off + s_off + s_len]).decode("utf-8")

    def lookup_trie(syls: tuple[str, ...]) -> list[tuple[str, int]]:
        node_idx = 0
        for s in syls:
            sid = syl_to_id.get(s)
            if sid is None:
                return []
            fe, ec, _, _, _, _ = struct.unpack_from("<IHHIhH", mv, node_off + node_idx * 16)
            lo, hi = 0, ec - 1
            nxt = None
            while lo <= hi:
                mid = (lo + hi) >> 1
                esid, _, _, tidx = struct.unpack_from("<HBBI", mv, edge_off + (fe + mid) * 8)
                if esid == sid:
                    nxt = tidx
                    break
                if esid < sid:
                    lo = mid + 1
                else:
                    hi = mid - 1
            if nxt is None:
                return []
            node_idx = nxt
        _, _, wc, fw, _, _ = struct.unpack_from("<IHHIhH", mv, node_off + node_idx * 16)
        out: list[tuple[str, int]] = []
        for i in range(wc):
            so, sl, sc = struct.unpack_from("<IHh", mv, word_off + (fw + i) * 8)
            out.append((read_str(so, sl), sc))
        return out

    def lookup_english(lower_key: str) -> tuple[str, int] | None:
        lo, hi = 0, en_count - 1
        while lo <= hi:
            mid = (lo + hi) >> 1
            lo_off, do_off, l_len, d_len, sc, _ = struct.unpack_from("<IIHHhH", mv, en_off + mid * 16)
            k_str = read_str(lo_off, l_len)
            if k_str == lower_key:
                return (read_str(do_off, d_len), sc)
            if k_str < lower_key:
                lo = mid + 1
            else:
                hi = mid - 1
        return None

    def lookup_assoc(prefix: str) -> list[tuple[str, int]]:
        target = prefix.encode("utf-8")
        lo, hi = 0, assoc_count
        while lo < hi:
            mid = (lo + hi) >> 1
            k_off, _, k_len, _, _, _ = struct.unpack_from("<IIHHhH", mv, assoc_off + mid * 16)
            kb = bytes(mv[pool_off + k_off : pool_off + k_off + k_len])
            if kb < target:
                lo = mid + 1
            else:
                hi = mid
        out: list[tuple[str, int]] = []
        idx = lo
        while idx < assoc_count:
            k_off, v_off, k_len, v_len, sc, _ = struct.unpack_from("<IIHHhH", mv, assoc_off + idx * 16)
            if bytes(mv[pool_off + k_off : pool_off + k_off + k_len]) != target:
                break
            out.append((read_str(v_off, v_len), sc))
            idx += 1
        return out

    def lookup_jianpin(acronym: str) -> list[tuple[str, int]]:
        target = struct.unpack(">Q", acronym.encode("ascii")[:8].ljust(8, b"\x00"))[0]
        lo, hi = 0, jp_count
        while lo < hi:
            mid = (lo + hi) >> 1
            k = struct.unpack_from(">Q", mv, jp_off + mid * 16)[0]
            if k < target:
                lo = mid + 1
            else:
                hi = mid
        out: list[tuple[str, int]] = []
        idx = lo
        while idx < jp_count:
            k = struct.unpack_from(">Q", mv, jp_off + idx * 16)[0]
            if k != target:
                break
            w_off, w_len, sc = struct.unpack_from("<IHh", mv, jp_off + idx * 16 + 8)
            out.append((read_str(w_off, w_len), sc))
            idx += 1
        return out

    score_overrides = load_score_overrides(args.data_dir / "score-overrides.tsv")
    english_boost = load_english_boost(args.data_dir / "english-boost.tsv")

    # 1. Stats checks
    if args.stats is not None:
        stats = json.loads(args.stats.read_text(encoding="utf-8"))
        check(
            stats.get("scoreOverridesMissed") == [],
            f"Missed score overrides: {stats.get('scoreOverridesMissed')}",
        )
        check(
            stats.get("scoreOverridesApplied") == len(score_overrides),
            f"Expected {len(score_overrides)} score overrides applied, got {stats.get('scoreOverridesApplied')}",
        )
        check(
            stats.get("englishBoostMissed") == [],
            f"Missed English boosts: {stats.get('englishBoostMissed')}",
        )
        check(
            stats.get("englishBoostApplied") == len(english_boost),
            f"Expected {len(english_boost)} English boosts applied, got {stats.get('englishBoostApplied')}",
        )

    # 2. Rare single-character demotion must not drag common characters down to -15000
    common_chars = load_common_chars(args.common_chars, args.data_dir)
    if common_chars:
        root_fe, root_ec, _, _, _, _ = struct.unpack_from("<IHHIhH", mv, node_off)
        crushed_examples: list[str] = []
        crushed_total = 0
        for i in range(root_ec):
            sid, _, _, child_idx = struct.unpack_from("<HBBI", mv, edge_off + (root_fe + i) * 8)
            _, _, wc, fw, _, _ = struct.unpack_from("<IHHIhH", mv, node_off + child_idx * 16)
            crushed_in_syl = []
            for j in range(wc):
                so, sl, sc = struct.unpack_from("<IHh", mv, word_off + (fw + j) * 8)
                w = read_str(so, sl)
                if len(w) == 1 and w in common_chars and sc <= -15000:
                    crushed_in_syl.append(w)
            if crushed_in_syl:
                crushed_total += len(crushed_in_syl)
                if len(crushed_examples) < 6:
                    crushed_examples.append(f"{id_to_syl[sid]}:{''.join(crushed_in_syl[:6])}")
        check(
            crushed_total == 0,
            f"Common single characters crushed to <= -15000: total={crushed_total} ({', '.join(crushed_examples)})",
        )

    xian_map = dict(lookup_trie(("xian",)))
    for ch in ("纤", "宪", "舷", "涎"):
        check(
            ch in xian_map and xian_map[ch] > -5000,
            f"Common char '{ch}' under 'xian' has unexpectedly low score: {xian_map.get(ch)}",
        )
    if "蚿" in xian_map:
        check(
            xian_map["蚿"] == -15000,
            f"Rare char '蚿' under 'xian' was not demoted to -15000 (got {xian_map['蚿']})",
        )

    # 3. Assoc table: strictly sorted in UTF-8 byte order and zero U+FFFD mojibake
    prev_k = b""
    out_of_order = 0
    fffd_edges: list[str] = []
    high_score_village_assoc = 0
    village_tails = ("村", "乡", "镇", "屯", "堡")
    special_pref_bytes = b"!:=~@$#"
    for i in range(assoc_count):
        k_off, v_off, k_len, v_len, sc, _ = struct.unpack_from("<IIHHhH", mv, assoc_off + i * 16)
        kb = bytes(mv[pool_off + k_off : pool_off + k_off + k_len])
        vb = bytes(mv[pool_off + v_off : pool_off + v_off + v_len])
        if kb < prev_k:
            out_of_order += 1
        prev_k = kb
        if b"\xef\xbf\xbd" in kb or b"\xef\xbf\xbd" in vb:
            if len(fffd_edges) < 5:
                fffd_edges.append(f"{kb.decode('utf-8', 'replace')}->{vb.decode('utf-8', 'replace')}")
        if sc >= 800 and kb and kb[0] not in special_pref_bytes:
            vs = vb.decode("utf-8", "ignore")
            if len(vs) >= 2 and vs[-1] in village_tails:
                high_score_village_assoc += 1
    check(out_of_order == 0, f"Assoc table has {out_of_order} out-of-UTF8-order transitions")
    check(len(fffd_edges) == 0, f"Assoc table contains U+FFFD mojibake edges: {fffd_edges}")

    # 4. Homophone base-order preservation
    wu_bi = lookup_trie(("wu", "bi"))
    wu_bi_top4 = [w for w, _ in wu_bi[:4]]
    check(
        wu_bi_top4 == ["无比", "务必", "舞弊", "五笔"],
        f"Expected wu_bi top 4 ['无比', '务必', '舞弊', '五笔'], got {wu_bi[:6]}",
    )
    if len(wu_bi) >= 4:
        scores = [sc for _, sc in wu_bi[:4]]
        check(
            scores[0] > scores[1] > scores[2] > scores[3],
            f"Expected strictly descending wu_bi scores, got {wu_bi[:4]}",
        )

    # 5. Score overrides (all rows + key top-rank invariants)
    for surf, syls, expected_score in score_overrides:
        words_at = dict(lookup_trie(syls))
        check(
            words_at.get(surf) == expected_score,
            f"Score override mismatch for '{surf}' under {syls}: expected {expected_score}, got {words_at.get(surf)}",
        )

    for syls, top_word in [
        (("na", "you"), "那有"),
        (("na",), "那"),
        (("de",), "的"),
        (("shi", "de"), "是的"),
        (("xing",), "行"),
        (("yi",), "一"),
        (("en",), "嗯"),
        (("ei",), "诶"),
        (("dun",), "顿"),
        (("ken",), "肯"),
        (("dong",), "动"),
        (("ban",), "办"),
        (("qin",), "亲"),
        (("pian",), "片"),
        (("cun",), "存"),
        (("ban", "de"), "办的"),
        (("xiang", "de"), "想的"),
    ]:
        words_at = lookup_trie(syls)
        check(
            bool(words_at) and words_at[0][0] == top_word,
            f"Expected top word '{top_word}' under {syls}, got {words_at[:4]}",
        )

    # Single-char fusion sanity: archaic/encyclopedia #1s must no longer top these syllables
    for syl, forbidden_top in [("yan", "盐"), ("jie", "届"), ("hu", "壶"), ("fu", "附"), ("yang", "杨")]:
        words_at = lookup_trie((syl,))
        check(
            bool(words_at) and words_at[0][0] != forbidden_top,
            f"Outdated single-char #1 '{forbidden_top}' still topped '{syl}': {words_at[:5]}",
        )
    # Single-char pairs formerly in score-overrides.tsv, now maintained solely by singleCharFusion
    for syl, higher_ch, lower_ch in [
        ("ta", "她", "它"),
        ("ge", "哥", "各"),
        ("guo", "果", "锅"),
        ("he", "合", "核"),
        ("mei", "美", "每"),
        ("chang", "常", "场"),
        ("ye", "夜", "页"),
        ("ye", "业", "页"),
        ("zhang", "长", "章"),
        ("ma", "马", "妈"),
    ]:
        words_at = dict(lookup_trie((syl,)))
        check(
            higher_ch in words_at and lower_ch in words_at and words_at[higher_ch] > words_at[lower_ch],
            f"singleCharFusion order regressed under '{syl}': expected {higher_ch} > {lower_ch}, got {words_at.get(higher_ch)} vs {words_at.get(lower_ch)}",
        )

    # Anti-hijack guardrail: everyday base Top-1s must not be overtaken by obscure new words/proper nouns/Sogou
    for syls, expected_top in [
        (("mo", "yang"), "模样"),
        (("shui", "fu"), "说服"),
        (("gong", "gei"), "供给"),
        (("han", "han"), "韩寒"),
        (("mian", "di"), "面的"),
        (("de", "jia"), "德甲"),
        (("zhang", "yu"), "章鱼"),
        (("ye", "lu"), "耶鲁"),
        (("dou", "di"), "兜底"),
        (("you", "shang"), "友商"),
        (("zai", "he"), "载荷"),
        (("zi", "di"), "子弟"),
        (("ma", "jing"), "马竞"),
        (("ni", "ke"), "尼克"),
        (("fang", "shi", "he"), "方式和"),
    ]:
        words_at = lookup_trie(syls)
        check(
            bool(words_at) and words_at[0][0] == expected_top,
            f"Everyday base Top-1 hijacked under {syls}: expected '{expected_top}', got {words_at[:4]}",
        )

    # Anti-inflation sanity: low-frequency '*得' phrases must not be slammed to -2020
    for syls, w_de in [
        (("xiang", "de"), "想得"),
        (("pian", "de"), "骗得"),
        (("tuo", "de"), "拖得"),
        (("nao", "de"), "闹得"),
    ]:
        words_at = dict(lookup_trie(syls))
        if w_de in words_at:
            check(
                words_at[w_de] < -2300,
                f"Low-frequency '{w_de}' under {syls} still inflated (score={words_at[w_de]})",
            )

    # 28-entry node cap protection: real base words must not be evicted by long-tail additions
    for syls, must_keep in [
        (("yi", "zhi"), "益智"),
        (("yi", "zhi"), "遗志"),
        (("yi", "shi"), "易逝"),
        (("yi", "shi"), "疑是"),
        (("shi", "shi"), "誓师"),
        (("ji", "shi"), "吉时"),
    ]:
        words_at = dict(lookup_trie(syls))
        check(
            must_keep in words_at,
            f"Base word '{must_keep}' under {syls} was evicted past node cap!",
        )

    # Low-weight visible sensitive words: keep benign homophones strictly ahead while avoiding -3637 pruning
    for syls, benign, demoted in [
        (("chu", "sheng"), "出生", "畜生"),
        (("chu", "sheng"), "出声", "畜生"),
        (("ji", "ba"), "几把", "鸡巴"),
        (("zi", "wei"), "滋味", "自慰"),
        (("zi", "wei"), "自卫", "自慰"),
        (("qiang", "jian"), "强健", "强奸"),
        (("za", "zhong"), "砸中", "杂种"),
        (("shou", "yin"), "收音", "手淫"),
        (("lun", "jian"), "论剑", "轮奸"),
        (("ji", "nv"), "继女", "妓女"),
    ]:
        words_at = dict(lookup_trie(syls))
        check(
            benign in words_at and demoted in words_at and words_at[benign] > words_at[demoted],
            f"Benign '{benign}' must outrank '{demoted}' under {syls}, got {words_at.get(benign)} vs {words_at.get(demoted)}",
        )
    # Systemic demotedVisibility recovery: recovered words stay in visible band (>= -3200),
    # while 妓女 stays locked at -3637 for verify_lokeypack.py.
    for syls, word in [
        (("cao", "ni", "ma"), "草泥马"),
        (("gou", "shi"), "狗屎"),
        (("zuo", "ai"), "做爱"),
        (("se", "qing"), "色情"),
        (("piao", "chang"), "嫖娼"),
        (("mai", "yin"), "卖淫"),
        (("chu", "sheng"), "畜生"),
        (("ji", "ba"), "鸡巴"),
        (("zi", "wei"), "自慰"),
        (("qiang", "jian"), "强奸"),
        (("za", "zhong"), "杂种"),
        (("shou", "yin"), "手淫"),
    ]:
        words_at = dict(lookup_trie(syls))
        check(
            word in words_at and words_at[word] >= -3200,
            f"Systemically recovered word '{word}' under {syls} too weak/missing: {words_at.get(word)}",
        )
    jinv_at = dict(lookup_trie(("ji", "nv")))
    check(
        jinv_at.get("妓女") == -3637,
        f"Expected '妓女' to remain locked at -3637, got {jinv_at.get('妓女')}",
    )
    shabi_at = dict(lookup_trie(("sha", "bi")))
    check(
        "傻逼" in shabi_at and "煞笔" in shabi_at and shabi_at["傻逼"] > shabi_at["煞笔"],
        f"Expected '傻逼' to outrank '煞笔' under ('sha', 'bi'), got {shabi_at}",
    )

    # GSEG-confirmed 4-char collocations from Wanxiang jichu (400..999)
    for syls, expected_phrase in [
        (("yi", "jian", "mei", "shi"), "一件美事"),
        (("shi", "sha", "yi", "si"), "是啥意思"),
        (("chi", "xia", "wu", "cha"), "吃下午茶"),
        (("liao", "le", "yi", "xia"), "聊了一下"),
        (("wo", "bu", "zai", "jia"), "我不在家"),
    ]:
        words_at = dict(lookup_trie(syls))
        check(
            expected_phrase in words_at and words_at[expected_phrase] >= -2350,
            f"GSEG 4-char collocation '{expected_phrase}' missing/weak under {syls}: {words_at}",
        )
    # Tiered score floor: 一件美事 (GSEG 284, mid tier) must land near -2250,
    # not the -3194 raw-weight mapping that lost to 多是一件美食 on device,
    # nor the -2450 that only reached #2 behind the 一件+美食 assembly.
    yijian_meishi = dict(lookup_trie(("yi", "jian", "mei", "shi")))
    check(
        yijian_meishi.get("一件美事", -15000) >= -2300,
        f"一件美事 score floor regressed: {yijian_meishi}",
    )
    # Promoting 一件美事 must not disturb everyday 2-char mei shi ordering
    mei_shi_top3 = [w for w, _ in lookup_trie(("mei", "shi"))[:3]]
    check(
        mei_shi_top3 == ["没事", "美食", "美式"],
        f"Unexpected 2-char ('mei', 'shi') top-3 ordering: {mei_shi_top3}",
    )

    # Association count floor & quality guards: after normalizing external assoc
    # weights, skipping GSEG4 artificial tiered weights, blocking w<=10 village
    # inflation (~28k bogus edges removed), and enforcing 8105 char filtering,
    # healthy merged assoc sits around ~1.00M (vs 419k base).
    check(
        assoc_count >= 950000,
        f"Association count regressed below floor: {assoc_count} < 950000",
    )
    check(
        high_score_village_assoc <= 300,
        f"High-score (>=800) village/town assoc edges regressed: {high_score_village_assoc} > 300",
    )
    for bad_pref, bad_cont in [
        ("一碗", "泉村"),
        ("丁兰", "集村"),
        ("东成", "瀬村"),
        ("万俟", "卨"),
        ("优波", "毱多"),
    ]:
        bad_hits = [w for w, _ in lookup_assoc(bad_pref)]
        check(
            bad_cont not in bad_hits,
            f"Polluted/non-8105 assoc edge reappeared: {bad_pref}->{bad_cont} in {bad_hits[:6]}",
        )

    # Everyday high-frequency association quality assertions
    for pref, required_top6, forbidden_top8 in [
        ("微信", ["公众号", "支付", "群"], []),
        ("苹果", ["手机", "公司"], ["华为"]),
        ("吃饭", ["的", "了"], []),
        ("实在", ["是", "不", "太", "不行"], ["是美"]),
        ("手机", ["的", "上", "里"], []),
        ("电脑", ["上", "的", "里"], []),
    ]:
        hits = [w for w, _ in lookup_assoc(pref)]
        top6 = hits[:6]
        top8 = hits[:8]
        for req in required_top6:
            check(
                req in top6,
                f"Expected '{req}' in top-6 assoc for '{pref}', got {top6}",
            )
        for bad in forbidden_top8:
            check(
                bad not in top8,
                f"Unexpected polluted assoc '{bad}' in top-8 for '{pref}', got {top8}",
            )

    for pref, allowed_top1 in [
        ("上", ("的", "面")),
        ("非", ("常",)),
        ("专", ("业",)),
        ("生", ("活",)),
        ("用", ("户",)),
    ]:
        hits = [w for w, _ in lookup_assoc(pref)]
        check(
            bool(hits) and hits[0] in allowed_top1,
            f"Assoc Top-1 regressed for '{pref}': expected in {allowed_top1}, got {hits[:4]}",
        )
    lao_top3 = [w for w, _ in lookup_assoc("老")[:3]]
    check(
        "师" in lao_top3,
        f"Expected '师' in top-3 assoc for '老', got {lao_top3}",
    )

    # Near-zero-weight long tail must be pruned away systemically (not
    # per-word patches): 内碧村 is rime-ice base weight=1 and surfaced as
    # fuzzy #2 for mei bi yao at the old -3850 floor.
    neibicun = dict(lookup_trie(("nei", "bi", "cun")))
    check(
        "内碧村" not in neibicun,
        f"Deep-tail low-weight pruning regressed: 内碧村 still present ({neibicun.get('内碧村')})",
    )
    mei_bi_yao = lookup_trie(("mei", "bi", "yao"))
    check(
        bool(mei_bi_yao) and mei_bi_yao[0][0] == "没必要",
        f"Expected 没必要 top under mei bi yao, got {mei_bi_yao[:4]}",
    )

    # 3/4-letter jianpin anti-hijack: GSEG4 Trie score floors (-2150..-2350) stay
    # decoupled via jianpinScoreCapQ8, and cross-syllable guardBaseJianpinTop
    # prevents new external words from overtaking high-frequency base acronyms.
    for jp_code, expected_top in [
        ("rmj", "入门级"),
        ("blt", "柏拉图"),
        ("slj", "四六级"),
        ("yjl", "研究了"),
        ("ysjs", "意思就是"),
        ("zgzy", "至关重要"),
        ("jhsj", "交互设计"),
        ("xxzl", "学习资料"),
        ("bhys", "不好意思"),
        ("bksy", "不可思议"),
        ("yxyy", "一心一意"),
        ("smys", "什么意思"),
        ("jszy", "就是这样"),
        ("zdls", "总的来说"),
        ("xwdj", "希望大家"),
        ("ybzd", "也不知道"),
        ("hjhs", "换句话说"),
        ("wqmy", "完全没有"),
        ("hwyw", "毫无疑问"),
        ("dysj", "第一时间"),
    ]:
        jp_hits = lookup_jianpin(jp_code)
        check(
            bool(jp_hits) and jp_hits[0][0] == expected_top,
            f"Jianpin '{jp_code}' Top-1 hijacked: expected '{expected_top}', got {jp_hits[:4]}",
        )

    # 3+ char exact-syllable guardrail (baseTopGuardLongThreshold=-3600):
    # New entries (Sogou/GSEG4/ext) must not overtake established base Top-1 words.
    for syls, expected_top in [
        (("ya", "po", "li"), "压迫力"),
        (("ni", "shi", "you"), "你室友"),
        (("zi", "you", "shi"), "自由式"),
        (("dong", "jing", "shi"), "东京市"),
        (("pei", "dai", "kou", "zhao"), "佩戴口罩"),
        (("mai", "dian", "ying", "piao"), "买电影票"),
        (("yi", "kuai", "ji", "rou"), "一块肌肉"),
    ]:
        hits = lookup_trie(syls)
        check(
            bool(hits) and hits[0][0] == expected_top,
            f"3+/4-char Top-1 hijacked under {syls}: expected '{expected_top}', got {hits[:4]}",
        )

    # Systemic two-char consensus calibration (twoCharFusion):
    # Covers both the 11 former hand-written overrides (now removed from
    # score-overrides.tsv) and newly auto-fixed niche-corpus inversions.
    for syls, expected_top in [
        (("zhi", "fa"), "执法"),
        (("yi", "fa"), "依法"),
        (("jing", "pin"), "精品"),
        (("hao", "shi"), "好事"),
        (("de", "yi"), "得意"),
        (("zhen", "xing"), "振兴"),
        (("bao", "fei"), "报废"),
        (("jia", "ji"), "加急"),
        (("cheng", "jian"), "城建"),
        (("xue", "shuo"), "学说"),
        (("ban", "de"), "办的"),
        (("hui", "che"), "回车"),
        (("shi", "xiang"), "事项"),
        (("hou", "yao"), "后腰"),
        (("jian", "xiu"), "检修"),
        (("qing", "jian"), "请见"),
        (("yang", "mei"), "杨梅"),
        (("zhang", "yu"), "章鱼"),
        (("ni", "le"), "腻了"),
    ]:
        hits = lookup_trie(syls)
        check(
            bool(hits) and hits[0][0] == expected_top,
            f"twoCharFusion failed under {syls}: expected '{expected_top}', got {hits[:4]}",
        )
    if args.stats is not None:
        check(
            stats.get("twoCharSyllablesReordered", 0) >= 100,
            f"twoCharSyllablesReordered unexpectedly low: {stats.get('twoCharSyllablesReordered')}",
        )
        check(
            stats.get("demotedWordsRecovered", 0) >= 15,
            f"demotedWordsRecovered unexpectedly low: {stats.get('demotedWordsRecovered')}",
        )
        check(
            stats.get("lowWeightLongDropped", 0) >= 200000,
            f"lowWeightLongDropped unexpectedly low: {stats.get('lowWeightLongDropped')}",
        )

    # 6. English boosts (both score and canonical display casing, e.g. max -> Max)
    for key, surf, min_score in english_boost:
        hit = lookup_english(key)
        check(
            hit is not None and hit[0] == surf and hit[1] >= min_score,
            f"English boost mismatch for '{key}': expected ({surf!r}, >= {min_score}), got {hit}",
        )

    if errors:
        for e in errors:
            print(f"ERROR: {e}", file=sys.stderr)
        return 1

    print(
        f"MERGED VERIFY OK: {args.pack.name} "
        f"(words={word_count:,}, jp={jp_count:,}, en={en_count:,}, assoc={assoc_count:,}, "
        f"overrides={len(score_overrides)}, en_boost={len(english_boost)})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
