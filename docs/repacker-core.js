/*!
 * Lokey Pack Studio — Pure Client-Side .lokeypack Binary Repacker & Multi-Format Lexicon Parser
 * License: GPL-3.0 (https://github.com/Kianuni/lokey-frost-pack)
 *
 * Runs 100% locally inside the user's browser Web Worker (or Node.js test runner).
 * Zero network uploads; preserves embedded model and grammar segments verbatim.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LokeyRepacker = factory();
  }
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  const MAGIC_PACK = 0x464c4b4c;
  const MAGIC_TAIL = 0x4d4c4e4c;
  const MAGIC_EXT = 0x58454b4c;
  const MAGIC_GDIR = 0x58474b4c;
  const MAGIC_GSEG = 0x4d52474c;

  const NORM_Z = 2.28e8;
  const utf8Encoder = new TextEncoder();
  const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
  const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
  const utf16leDecoder = new TextDecoder("utf-16le", { fatal: false });
  const utf16beDecoder = new TextDecoder("utf-16be", { fatal: false });

  // Tone-marked Pinyin vowel -> ASCII base vowel (`ü` family -> `v`)
  const TONE_CHAR_MAP = {
    ā: "a", á: "a", ǎ: "a", à: "a",
    ē: "e", é: "e", ě: "e", è: "e", ê: "e",
    ī: "i", í: "i", ǐ: "i", ì: "i",
    ō: "o", ó: "o", ǒ: "o", ò: "o",
    ū: "u", ú: "u", ǔ: "u", ù: "u",
    ǖ: "v", ǘ: "v", ǚ: "v", ǜ: "v", ü: "v",
    ń: "n", ň: "n", ǹ: "n",
    ḿ: "m", ế: "e", ề: "e",
  };

  const ASCII_WORD_RE = /^[A-Za-z][A-Za-z0-9._+-]{1,23}$/;
  const ASCII_PHRASE_RE = /^[A-Za-z][A-Za-z0-9 ._'+&-]{1,31}$/;

  const BDICT_SHENGMU = [
    "c", "d", "b", "f", "g", "h", "ch", "j", "k", "l", "m", "n",
    "", "p", "q", "r", "s", "t", "sh", "zh", "w", "x", "y", "z",
  ];

  const BDICT_YUNMU = [
    "uang", "iang", "iong", "ang", "eng", "ian", "iao", "ing", "ong",
    "uai", "uan", "ai", "an", "ao", "ei", "en", "er", "ua", "ie",
    "in", "iu", "ou", "ia", "ue", "ui", "un", "uo", "a", "e",
    "i", "o", "u", "v",
  ];

  const COMMON_SURNAME_READINGS = {
    单: "shan", 区: "ou", 仇: "qiu", 解: "xie",
    查: "zha", 曾: "zeng", 沈: "shen", 任: "ren",
    华: "hua", 纪: "ji", 盖: "ge", 朴: "piao",
    冼: "xian", 繁: "po", 乐: "yue", 费: "fei",
  };

  const WEIGHT_PRESETS = {
    gentle: {
      defaultScoreQ8: -3350,
      minScoreQ8: -4100,
      maxScoreQ8: -2650,
      scaleOffsetQ8: -240,
      enDefaultScoreQ8: -2020,
    },
    balanced: {
      defaultScoreQ8: -2997, // Matches `build_lokeypack.py --extra-dict` default `eff_w = 320.0`
      minScoreQ8: -3850,
      maxScoreQ8: -2320,
      scaleOffsetQ8: 0,
      enDefaultScoreQ8: -1820,
    },
    priority: {
      defaultScoreQ8: -2580,
      minScoreQ8: -3400,
      maxScoreQ8: -2020,
      scaleOffsetQ8: 260,
      enDefaultScoreQ8: -1720,
    },
  };

  function align8(n) {
    const rem = n & 7;
    return rem === 0 ? n : n + (8 - rem);
  }

  function clamp(val, lo, hi) {
    return val < lo ? lo : val > hi ? hi : val;
  }

  /**
   * Auto-detects UTF-8 (with/without BOM), UTF-16LE, UTF-16BE, and GB18030/GBK
   * so legacy Chinese wordlists exported on Windows never produce mojibake.
   */
  function decodeTextAuto(uint8) {
    if (!(uint8 instanceof Uint8Array)) {
      uint8 = new Uint8Array(uint8);
    }
    if (uint8.byteLength === 0) {
      return { text: "", encoding: "UTF-8" };
    }
    if (uint8.byteLength >= 3 && uint8[0] === 0xef && uint8[1] === 0xbb && uint8[2] === 0xbf) {
      return { text: utf8Decoder.decode(uint8.subarray(3)), encoding: "UTF-8" };
    }
    if (uint8.byteLength >= 2 && uint8[0] === 0xff && uint8[1] === 0xfe) {
      return { text: utf16leDecoder.decode(uint8.subarray(2)), encoding: "UTF-16LE" };
    }
    if (uint8.byteLength >= 2 && uint8[0] === 0xfe && uint8[1] === 0xff) {
      return { text: utf16beDecoder.decode(uint8.subarray(2)), encoding: "UTF-16BE" };
    }
    // Heuristic null-byte check for BOM-less UTF-16LE
    if (uint8.byteLength >= 8 && uint8[1] === 0x00 && uint8[3] === 0x00 && uint8[0] !== 0x00) {
      return { text: utf16leDecoder.decode(uint8), encoding: "UTF-16LE" };
    }
    try {
      const text = utf8FatalDecoder.decode(uint8);
      return { text, encoding: "UTF-8" };
    } catch (_) {
      try {
        const gbDecoder = new TextDecoder("gb18030", { fatal: false });
        return { text: gbDecoder.decode(uint8), encoding: "GB18030" };
      } catch (_err) {
        return { text: utf8Decoder.decode(uint8), encoding: "UTF-8" };
      }
    }
  }

  /**
   * Normalizes a single Pinyin token:
   * - Strips Wanxiang / Shuangpin `;auxiliary` suffix (`zhōng;vs` -> `zhōng`)
   * - Maps Unicode tone marks & `u:` / `ü` -> ASCII (`lüe` -> `lve`)
   * - Strips trailing tone digits `1..5` (`zhong1` -> `zhong`)
   * - Canonicalizes `lue` -> `lve` and `nue` -> `nve` to match pack syllable IDs
   */
  function normalizeSingleSyllable(rawToken) {
    if (!rawToken) return "";
    let s = rawToken.trim();
    const semiIdx = s.indexOf(";");
    if (semiIdx !== -1) {
      s = s.slice(0, semiIdx);
    }
    if (!s) return "";
    s = s.toLowerCase().replace(/u:/g, "v");
    let out = "";
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      out += TONE_CHAR_MAP[ch] !== undefined ? TONE_CHAR_MAP[ch] : ch;
    }
    out = out.replace(/[1-5]+$/g, "");
    if (out === "lue") return "lve";
    if (out === "nue") return "nve";
    if (out === "jv") return "ju";
    if (out === "qv") return "qu";
    if (out === "xv") return "xu";
    if (out === "yv") return "yu";
    if (out === "jve") return "jue";
    if (out === "qve") return "que";
    if (out === "xve") return "xue";
    if (out === "yve") return "yue";
    return out;
  }

  /**
   * Splits a Pinyin string separated by spaces or apostrophes (`'zhong'guo`, `zhong guo`, `zhōng;vs guó;ab`).
   */
  function splitAndNormalizeSyllables(rawCode) {
    if (!rawCode) return [];
    const cleaned = rawCode.trim().replace(/^'+|'+$/g, "");
    if (!cleaned) return [];
    const parts = cleaned.split(/[\s']+/).filter(Boolean);
    const syls = [];
    for (let i = 0; i < parts.length; i++) {
      const norm = normalizeSingleSyllable(parts[i]);
      if (!norm) return [];
      syls.push(norm);
    }
    return syls;
  }

  /**
   * Checks that a Chinese lexical surface contains 1..8 renderable Unicode code points,
   * contains at least one CJK ideograph, and excludes PUA / replacement / whitespace / control chars.
   */
  function validateChineseSurface(surface) {
    if (!surface) return { ok: false, charLen: 0 };
    let charLen = 0;
    let hasCJK = false;
    for (const ch of surface) {
      charLen++;
      if (charLen > 8) return { ok: false, charLen };
      const cp = ch.codePointAt(0);
      if (
        cp <= 0x20 ||
        (cp >= 0x7f && cp <= 0x9f) ||
        cp === 0xfffd ||
        (cp >= 0xe000 && cp <= 0xf8ff) ||
        cp >= 0xf0000 ||
        (cp & 0xfffe) === 0xfffe ||
        (cp >= 0xfdd0 && cp <= 0xfdef)
      ) {
        return { ok: false, charLen };
      }
      if (
        (cp >= 0x4e00 && cp <= 0x9fff) ||
        (cp >= 0x3400 && cp <= 0x4dbf) ||
        (cp >= 0x20000 && cp <= 0x2ebef)
      ) {
        hasCJK = true;
      }
    }
    return { ok: charLen >= 1 && charLen <= 8 && hasCJK, charLen };
  }

  function isPureCJKChars(surface) {
    if (!surface) return false;
    let count = 0;
    for (const ch of surface) {
      count++;
      if (count > 8) return false;
      const cp = ch.codePointAt(0);
      if (!(cp >= 0x4e00 && cp <= 0x9fff)) return false;
    }
    return count >= 1;
  }

  function hasAlignedSyllableLength(surface, charLen, sylCount) {
    if (sylCount < 1 || sylCount > 8) return false;
    if (isPureCJKChars(surface)) {
      return charLen === sylCount || (charLen === 1 && sylCount === 2);
    }
    return Math.abs(charLen - sylCount) <= 3;
  }

  function packCodeBE(acronym) {
    let val = 0n;
    const len = Math.min(8, acronym.length);
    for (let i = 0; i < 8; i++) {
      const b = i < len ? acronym.charCodeAt(i) & 0xff : 0;
      val = (val << 8n) | BigInt(b);
    }
    return val;
  }

  function calibrateScoreQ8(rawWeight, hasExplicitWeight, presetName, capOverrideQ8) {
    const preset = WEIGHT_PRESETS[presetName] || WEIGHT_PRESETS.balanced;
    if (!hasExplicitWeight || !(rawWeight > 0)) {
      return preset.defaultScoreQ8;
    }
    const logP = Math.log10(Math.max(rawWeight, 1e-4) / NORM_Z);
    const rawQ8 = Math.round(logP * 512.0) + preset.scaleOffsetQ8;
    // A source declaring maxScoreQ8 above the preset cap (e.g. GSEG
    // collocations at -2100 under balanced -2320) must actually be able
    // to reach it; otherwise the preset silently re-caps the source.
    const capQ8 =
      Number.isFinite(capOverrideQ8) && capOverrideQ8 > preset.maxScoreQ8
        ? capOverrideQ8
        : preset.maxScoreQ8;
    return clamp(rawQ8, preset.minScoreQ8, capQ8);
  }

  /**
   * Validates and inspects the header & embedded segments of a `.lokeypack` binary.
   */
  function inspectBasePack(uint8) {
    if (!(uint8 instanceof Uint8Array)) {
      uint8 = new Uint8Array(uint8);
    }
    const totalLen = uint8.byteLength;
    if (totalLen < 72 + 25376 + 16 || (totalLen & 7) !== 0) {
      throw new Error(`无效的 .lokeypack 文件长度（${totalLen} 字节，需 8 字节对齐）。`);
    }
    const view = new DataView(uint8.buffer, uint8.byteOffset, uint8.byteLength);
    const magic = view.getUint32(0, true);
    const version = view.getUint32(4, true);
    if (magic !== MAGIC_PACK || version !== 2) {
      throw new Error(`不支持的词库包头标识（magic=0x${magic.toString(16)}, version=${version}）。`);
    }

    const sylCount = view.getUint32(8, true);
    const sylOff = view.getUint32(12, true);
    const nodeCount = view.getUint32(16, true);
    const nodeOff = view.getUint32(20, true);
    const edgeCount = view.getUint32(24, true);
    const edgeOff = view.getUint32(28, true);
    const wordCount = view.getUint32(32, true);
    const wordOff = view.getUint32(36, true);
    const jpCount = view.getUint32(40, true);
    const jpOff = view.getUint32(44, true);
    const enCount = view.getUint32(48, true);
    const enOff = view.getUint32(52, true);
    const poolSize = view.getUint32(56, true);
    const poolOff = view.getUint32(60, true);
    const assocCount = view.getUint32(64, true);
    const assocOff = view.getUint32(68, true);

    const footerOff = totalLen - 16;
    const tailMagic = view.getUint32(footerOff, true);
    const tailVer = view.getUint32(footerOff + 4, true);
    const tailOff = view.getUint32(footerOff + 8, true);
    const tailSize = view.getUint32(footerOff + 12, true);
    if (tailMagic !== MAGIC_TAIL || tailVer !== 2) {
      throw new Error("词库包缺少有效的尾部校验块。");
    }
    const maxDictEnd = Math.max(
      sylOff + (sylCount + 1) * 16,
      nodeOff + nodeCount * 16,
      edgeOff + edgeCount * 8,
      wordOff + wordCount * 8,
      jpOff + jpCount * 16,
      enOff + enCount * 16,
      assocOff + assocCount * 16,
      poolOff + poolSize
    );
    if (tailOff < maxDictEnd || tailSize < 25376 || tailOff + tailSize > footerOff) {
      throw new Error("词库包内部模型段偏移越界或文件损坏。");
    }
    if (view.getUint32(tailOff, true) !== MAGIC_TAIL || view.getUint32(tailOff + 4, true) !== 32) {
      throw new Error("词库包模型段头校验失败。");
    }
    const modelCharCount = view.getUint32(tailOff + 8, true);
    const modelWordCount = view.getUint32(tailOff + 20, true);
    const endOfModel = tailOff + tailSize;

    let hasExt = false;
    let extOff = 0;
    let seg1Off = 0, seg1Len = 0, seg2Off = 0, seg2Len = 0, seg3Off = 0, seg3Len = 0;
    if (footerOff - endOfModel >= 32 && view.getUint32(footerOff - 32, true) === MAGIC_EXT) {
      const extVer = view.getUint32(footerOff - 28, true);
      if (extVer !== 1) {
        throw new Error(`不支持的扩展段版本（v=${extVer}）。`);
      }
      hasExt = true;
      extOff = footerOff - 32;
      seg1Off = view.getUint32(extOff + 8, true);
      seg1Len = view.getUint32(extOff + 12, true);
      seg2Off = view.getUint32(extOff + 16, true);
      seg2Len = view.getUint32(extOff + 20, true);
      seg3Off = view.getUint32(extOff + 24, true);
      seg3Len = view.getUint32(extOff + 28, true);
    }

    let hasGram = false;
    let gdirOff = 0;
    let gramOff = 0;
    let gramLen = 0;
    let gramContextCount = 0;
    let gramEdgeCount = 0;
    const trailerLimit = hasExt ? extOff : footerOff;
    if (trailerLimit - endOfModel >= 16) {
      const candOff = trailerLimit - 16;
      const overlapsExt =
        (seg1Len > 0 && seg1Off + seg1Len > candOff) ||
        (seg2Len > 0 && seg2Off + seg2Len > candOff) ||
        (seg3Len > 0 && seg3Off + seg3Len > candOff);
      if (!overlapsExt && view.getUint32(candOff, true) === MAGIC_GDIR) {
        const gdirVer = view.getUint32(candOff + 4, true);
        if (gdirVer !== 1) {
          throw new Error(`不支持的语法目录版本（v=${gdirVer}）。`);
        }
        gramOff = view.getUint32(candOff + 8, true);
        gramLen = view.getUint32(candOff + 12, true);
        if (gramLen > 0) {
          if (gramOff < endOfModel || gramOff + gramLen > candOff || view.getUint32(gramOff, true) !== MAGIC_GSEG) {
            throw new Error("内嵌语法段边界校验失败。");
          }
          hasGram = true;
          gdirOff = candOff;
          gramContextCount = view.getUint32(gramOff + 16, true);
          gramEdgeCount = view.getUint32(gramOff + 20, true);
        }
      }
    }

    // Load canonical syllable directory (`1..sylCount`)
    const idToSyl = new Array(sylCount + 1);
    idToSyl[0] = "";
    const sylToId = new Map();
    for (let sid = 1; sid <= sylCount; sid++) {
      const recOff = sylOff + sid * 16;
      const sLen = uint8[recOff + 9];
      let s = "";
      for (let k = 0; k < sLen; k++) {
        s += String.fromCharCode(uint8[recOff + k]);
      }
      idToSyl[sid] = s;
      sylToId.set(s, sid);
    }

    return {
      byteLength: totalLen,
      sylCount,
      sylOff,
      nodeCount,
      nodeOff,
      edgeCount,
      edgeOff,
      wordCount,
      wordOff,
      jpCount,
      jpOff,
      enCount,
      enOff,
      poolSize,
      poolOff,
      assocCount,
      assocOff,
      tailOff,
      tailSize,
      modelCharCount,
      modelWordCount,
      footerOff,
      hasExt,
      extOff,
      seg1Off,
      seg1Len,
      seg2Off,
      seg2Len,
      seg3Off,
      seg3Len,
      hasGram,
      gdirOff,
      gramOff,
      gramLen,
      gramContextCount,
      gramEdgeCount,
      idToSyl,
      sylToId,
    };
  }

  /**
   * Builds a lightweight on-demand Pinyin romanizer directly from the base `.lokeypack`
   * (1-char primary readings + high-frequency 2..4 char compounds for polyphone disambiguation).
   * Used ONLY when a user imports/pastes plain Chinese lines without Pinyin.
   */
  function createBasePackRomanizer(baseUint8, info) {
    const view = new DataView(baseUint8.buffer, baseUint8.byteOffset, baseUint8.byteLength);
    const { nodeOff, edgeOff, wordOff, poolOff, idToSyl } = info;

    const charReading = new Map(); // char -> { syl, score }
    const compoundReading = new Map(); // word(2..4 chars) -> { syls: string[], score }

    function decodePoolStr(sOff, sLen) {
      return utf8Decoder.decode(baseUint8.subarray(poolOff + sOff, poolOff + sOff + sLen));
    }

    function walkCompounds(nodeIdx, pathSyls) {
      const nBase = nodeOff + nodeIdx * 16;
      const firstEdge = view.getUint32(nBase, true);
      const eCount = view.getUint16(nBase + 4, true);
      const wCount = view.getUint16(nBase + 6, true);
      const firstWord = view.getUint32(nBase + 8, true);
      const depth = pathSyls.length;

      if (depth === 1) {
        for (let i = 0; i < wCount; i++) {
          const wBase = wordOff + (firstWord + i) * 8;
          const sOff = view.getUint32(wBase, true);
          const sLen = view.getUint16(wBase + 4, true);
          const sc = view.getInt16(wBase + 6, true);
          if (sLen >= 3 && sLen <= 4) {
            const txt = decodePoolStr(sOff, sLen);
            if ([...txt].length === 1) {
              const prev = charReading.get(txt);
              if (!prev || sc > prev.score) {
                charReading.set(txt, { syl: pathSyls[0], score: sc });
              }
            }
          }
        }
      } else if (depth >= 2 && depth <= 4) {
        // Only index reasonably common compounds (`sc >= -3550`) to keep polyphone lookup fast & clean
        for (let i = 0; i < wCount; i++) {
          const wBase = wordOff + (firstWord + i) * 8;
          const sc = view.getInt16(wBase + 6, true);
          if (sc < -3550) break;
          const sOff = view.getUint32(wBase, true);
          const sLen = view.getUint16(wBase + 4, true);
          if (sLen === depth * 3) {
            const txt = decodePoolStr(sOff, sLen);
            if ([...txt].length === depth) {
              const prev = compoundReading.get(txt);
              if (!prev || sc > prev.score) {
                compoundReading.set(txt, { syls: pathSyls.slice(), score: sc });
              }
            }
          }
        }
      }

      if (depth >= 4) return;
      for (let e = 0; e < eCount; e++) {
        const eBase = edgeOff + (firstEdge + e) * 8;
        const sid = view.getUint16(eBase, true);
        const childIdx = view.getUint32(eBase + 4, true);
        const childMax = view.getInt16(nodeOff + childIdx * 16 + 12, true);
        if (depth >= 1 && childMax < -3550) continue;
        pathSyls.push(idToSyl[sid]);
        walkCompounds(childIdx, pathSyls);
        pathSyls.pop();
      }
    }

    walkCompounds(0, []);

    // Also expose `(char + \0 + syl) -> scoreQ8` for pruning Cartesian polyphone expansions in Baidu `.bdict`
    const charSylScores = new Map();
    const rootBase = nodeOff;
    const rootFirstEdge = view.getUint32(rootBase, true);
    const rootEdgeCount = view.getUint16(rootBase + 4, true);
    for (let e = 0; e < rootEdgeCount; e++) {
      const ePos = edgeOff + (rootFirstEdge + e) * 8;
      const sid = view.getUint16(ePos, true);
      const syl = idToSyl[sid];
      const childIdx = view.getUint32(ePos + 4, true);
      const cBase = nodeOff + childIdx * 16;
      const wCount = view.getUint16(cBase + 6, true);
      const firstWord = view.getUint32(cBase + 8, true);
      for (let i = 0; i < wCount; i++) {
        const wBase = wordOff + (firstWord + i) * 8;
        const sOff = view.getUint32(wBase, true);
        const sLen = view.getUint16(wBase + 4, true);
        if (sLen >= 3 && sLen <= 4) {
          const sc = view.getInt16(wBase + 6, true);
          const txt = decodePoolStr(sOff, sLen);
          if ([...txt].length === 1) {
            const k = txt + "\x00" + syl;
            const prev = charSylScores.get(k);
            if (prev === undefined || sc > prev) charSylScores.set(k, sc);
          }
        }
      }
    }

    function romanizeChinesePhrase(surface) {
      const chars = Array.from(surface);
      if (chars.length < 1 || chars.length > 8) return null;
      const out = [];
      let i = 0;
      while (i < chars.length) {
        let matched = false;
        const maxW = Math.min(4, chars.length - i);
        for (let w = maxW; w >= 2; w--) {
          const sub = chars.slice(i, i + w).join("");
          const hit = compoundReading.get(sub);
          if (hit) {
            for (let k = 0; k < hit.syls.length; k++) out.push(hit.syls[k]);
            i += w;
            matched = true;
            break;
          }
        }
        if (matched) continue;
        const ch = chars[i];
        if (i === 0 && chars.length >= 2 && chars.length <= 4 && COMMON_SURNAME_READINGS[ch]) {
          const surnameSyl = COMMON_SURNAME_READINGS[ch];
          if (info.sylToId.has(surnameSyl)) {
            out.push(surnameSyl);
            i++;
            continue;
          }
        }
        const single = charReading.get(ch);
        if (!single) return null;
        out.push(single.syl);
        i++;
      }
      return out;
    }

    romanizeChinesePhrase.scoreReading = function (surface, syls) {
      const chars = Array.from(surface);
      if (chars.length !== syls.length) return -999999;
      let total = 0;
      for (let i = 0; i < chars.length; i++) {
        const sc = charSylScores.get(chars[i] + "\x00" + syls[i]);
        total += sc !== undefined ? sc : -9500;
      }
      for (let w = Math.min(4, chars.length); w >= 2; w--) {
        for (let i = 0; i <= chars.length - w; i++) {
          const sub = chars.slice(i, i + w).join("");
          const hit = compoundReading.get(sub);
          if (hit && hit.syls.every((s, k) => s === syls[i + k])) {
            total += (hit.score + 4200) * w;
          }
        }
      }
      return total;
    };

    return romanizeChinesePhrase;
  }

  function readUtf16NullTerm(uint8, start, end) {
    let stop = start;
    while (stop + 1 < end) {
      if (uint8[stop] === 0 && uint8[stop + 1] === 0) break;
      stop += 2;
    }
    if (stop <= start) return "";
    return utf16leDecoder.decode(uint8.subarray(start, stop)).trim();
  }

  /**
   * Parses binary Sogou Cell Dictionary (`.scel`) and QQ Pinyin Cell Dictionary (`.qcel`).
   */
  function parseScelBuffer(uint8, fileName, validSylMap) {
    if (!(uint8 instanceof Uint8Array)) {
      uint8 = new Uint8Array(uint8);
    }
    const isSogou =
      uint8.byteLength >= 0x2628 &&
      uint8[0] === 0x40 &&
      uint8[1] === 0x15 &&
      uint8[5] === 0x43 &&
      uint8[6] === 0x53;
    const isQQ =
      uint8.byteLength >= 0x2628 &&
      uint8[0] === 0x40 &&
      uint8[1] === 0x15 &&
      uint8[4] === 0xd2 &&
      uint8[5] === 0x6d &&
      uint8[6] === 0x53;
    if (!isSogou && !isQQ) {
      throw new Error(`文件 "${fileName}" 不是有效的搜狗 (.scel) 或 QQ 拼音 (.qcel) 细胞词库格式。`);
    }
    const variantByte = uint8[4];
    const wordOffset = variantByte === 0x45 ? 0x26c4 : 0x2628;
    if (uint8.byteLength < wordOffset) {
      throw new Error(`文件 "${fileName}" 数据不完整（长度不足）。`);
    }

    const metaTitle = readUtf16NullTerm(uint8, 0x130, 0x338);
    const metaCategory = readUtf16NullTerm(uint8, 0x338, 0x540);
    const metaDesc = readUtf16NullTerm(uint8, 0x540, 0xd40);

    const view = new DataView(uint8.buffer, uint8.byteOffset, uint8.byteLength);

    // 1. Parse Pinyin index table at `0x1540`
    const pyTable = new Map();
    let pos = 0x1544;
    while (pos + 4 <= wordOffset) {
      const idx = view.getUint16(pos, true);
      const byteLen = view.getUint16(pos + 2, true);
      if (byteLen === 0 || byteLen > 32 || (byteLen & 1) !== 0 || pos + 4 + byteLen > wordOffset) {
        break;
      }
      const rawPy = utf16leDecoder.decode(uint8.subarray(pos + 4, pos + 4 + byteLen));
      pyTable.set(idx, normalizeSingleSyllable(rawPy));
      pos += 4 + byteLen;
    }

    // 2. Parse word groups at `wordOffset`
    const entries = [];
    let skippedCount = 0;
    let totalRawCount = 0;
    pos = wordOffset;

    while (pos + 4 <= uint8.byteLength) {
      const samePyCount = view.getUint16(pos, true);
      const pyIdxBytes = view.getUint16(pos + 2, true);
      if (
        samePyCount === 0 ||
        samePyCount > 4096 ||
        pyIdxBytes < 2 ||
        pyIdxBytes > 64 ||
        (pyIdxBytes & 1) !== 0 ||
        pos + 4 + pyIdxBytes > uint8.byteLength
      ) {
        break;
      }
      const sylCount = pyIdxBytes >> 1;
      const syls = new Array(sylCount);
      let allPyOk = sylCount >= 1 && sylCount <= 8;
      for (let i = 0; i < sylCount; i++) {
        const pyIdx = view.getUint16(pos + 4 + i * 2, true);
        const syl = pyTable.get(pyIdx) || "";
        if (!syl || (validSylMap && !validSylMap.has(syl))) {
          allPyOk = false;
        }
        syls[i] = syl;
      }
      pos += 4 + pyIdxBytes;

      let aborted = false;
      for (let i = 0; i < samePyCount; i++) {
        if (pos + 2 > uint8.byteLength) {
          aborted = true;
          break;
        }
        const wordByteLen = view.getUint16(pos, true);
        pos += 2;
        if (
          wordByteLen < 2 ||
          wordByteLen > 128 ||
          (wordByteLen & 1) !== 0 ||
          pos + wordByteLen + 2 > uint8.byteLength
        ) {
          aborted = true;
          break;
        }
        const word = utf16leDecoder.decode(uint8.subarray(pos, pos + wordByteLen)).trim();
        pos += wordByteLen;

        const extLen = view.getUint16(pos, true);
        pos += 2;
        if (extLen > 256 || pos + extLen > uint8.byteLength) {
          aborted = true;
          break;
        }
        pos += extLen;
        totalRawCount++;

        const surfCheck = validateChineseSurface(word);
        if (!allPyOk || !surfCheck.ok || !hasAlignedSyllableLength(word, surfCheck.charLen, syls.length)) {
          skippedCount++;
          continue;
        }
        entries.push({
          kind: "cn",
          surface: word,
          syllables: syls.slice(),
          weight: 0,
          hasExplicitWeight: false,
          autoRomanized: false,
        });
      }
      if (aborted) break;
    }

    return {
      fileName,
      format: isQQ ? "qcel" : "scel",
      formatLabel: isQQ ? "QQ 分类词库 (.qcel)" : "搜狗细胞词库 (.scel)",
      encoding: "UTF-16LE",
      metaTitle: metaTitle || "",
      metaCategory: metaCategory || "",
      metaDesc: metaDesc || "",
      totalRawCount,
      cnCount: entries.length,
      enCount: 0,
      autoRomanizedCount: 0,
      skippedCount,
      entries,
    };
  }

  /**
   * Parses binary Baidu Pinyin Cell Dictionary (`.bdict` / `.bcd`, magic `"biptbdsw"`),
   * automatically pruning noisy Cartesian polyphone expansions (`女 -> ru`, `不 -> fou`, `且 -> ju`)
   * using empirical character & compound reading scores from the base `.lokeypack`.
   */
  function parseBdictBuffer(uint8, fileName, validSylMap, lazyGetRomanizer) {
    if (!(uint8 instanceof Uint8Array)) {
      uint8 = new Uint8Array(uint8);
    }
    if (
      uint8.byteLength < 0x350 ||
      uint8[0] !== 0x62 || // 'b'
      uint8[1] !== 0x69 || // 'i'
      uint8[2] !== 0x70 || // 'p'
      uint8[3] !== 0x74 || // 't'
      uint8[4] !== 0x62 || // 'b'
      uint8[5] !== 0x64 || // 'd'
      uint8[6] !== 0x73 || // 's'
      uint8[7] !== 0x77    // 'w'
    ) {
      throw new Error(`文件 "${fileName}" 不是有效的百度分类词库 (.bdict / .bcd) 二进制格式。`);
    }

    const view = new DataView(uint8.buffer, uint8.byteOffset, uint8.byteLength);
    const rawEndOff = view.getUint32(0x60, true);
    const endOff = rawEndOff >= 0x350 && rawEndOff <= uint8.byteLength ? rawEndOff : uint8.byteLength;

    const metaTitle = readUtf16NullTerm(uint8, 0x90, 0xd0);
    const metaCategory = readUtf16NullTerm(uint8, 0x110, 0x150);
    const metaDesc = readUtf16NullTerm(uint8, 0x150, 0x350);

    const variantsBySurface = new Map(); // surface -> Array<string[]>
    let totalRawCount = 0;
    let skippedCount = 0;
    let pos = 0x350;

    while (pos + 4 <= endOff) {
      const charCount = view.getUint32(pos, true);
      pos += 4;
      if (charCount === 0) continue;
      if (charCount > 64 || pos + charCount * 4 > endOff) {
        break;
      }

      const syls = new Array(charCount);
      let allPyOk = charCount >= 1 && charCount <= 8;
      for (let i = 0; i < charCount; i++) {
        const smIdx = uint8[pos + i * 2];
        const ymIdx = uint8[pos + i * 2 + 1];
        if (smIdx < BDICT_SHENGMU.length && ymIdx < BDICT_YUNMU.length) {
          const syl = normalizeSingleSyllable(BDICT_SHENGMU[smIdx] + BDICT_YUNMU[ymIdx]);
          if (!syl || (validSylMap && !validSylMap.has(syl))) {
            allPyOk = false;
          }
          syls[i] = syl;
        } else {
          allPyOk = false;
          syls[i] = "";
        }
      }
      pos += charCount * 2;

      const word = utf16leDecoder.decode(uint8.subarray(pos, pos + charCount * 2)).trim();
      pos += charCount * 2;
      totalRawCount++;

      const surfCheck = validateChineseSurface(word);
      if (!allPyOk || !surfCheck.ok || !hasAlignedSyllableLength(word, surfCheck.charLen, syls.length)) {
        skippedCount++;
        continue;
      }

      let bucket = variantsBySurface.get(word);
      if (!bucket) {
        bucket = [];
        variantsBySurface.set(word, bucket);
      }
      const key = syls.join(" ");
      if (!bucket.some((prev) => prev.join(" ") === key)) {
        bucket.push(syls);
      }
    }

    let romanizer = null;
    const entries = [];
    let prunedPolyphoneCount = 0;

    for (const [surface, readings] of variantsBySurface.entries()) {
      if (readings.length === 1) {
        entries.push({
          kind: "cn",
          surface,
          syllables: readings[0],
          weight: 0,
          hasExplicitWeight: false,
          autoRomanized: false,
        });
        continue;
      }

      if (!romanizer && lazyGetRomanizer) {
        romanizer = lazyGetRomanizer();
      }
      if (romanizer && typeof romanizer.scoreReading === "function") {
        const scored = readings
          .map((r) => ({ syls: r, sc: romanizer.scoreReading(surface, r) }))
          .sort((a, b) => b.sc - a.sc);
        const bestSc = scored[0].sc;
        // Keep primary reading + at most 1 genuinely close polyphonic reading (within 380 Q8, e.g. 行 xing/hang),
        // eliminating archaic Cartesian noise (`女 -> ru`, `不 -> fou`, `且 -> ju`, `了 -> liao`).
        let keptForWord = 0;
        for (let i = 0; i < scored.length && keptForWord < 2; i++) {
          if (i === 0 || scored[i].sc >= bestSc - 380) {
            entries.push({
              kind: "cn",
              surface,
              syllables: scored[i].syls,
              weight: 0,
              hasExplicitWeight: false,
              autoRomanized: false,
            });
            keptForWord++;
          }
        }
        prunedPolyphoneCount += readings.length - keptForWord;
      } else {
        entries.push({
          kind: "cn",
          surface,
          syllables: readings[0],
          weight: 0,
          hasExplicitWeight: false,
          autoRomanized: false,
        });
        prunedPolyphoneCount += readings.length - 1;
      }
    }

    return {
      fileName,
      format: "bdict",
      formatLabel: "百度分类词库 (.bdict)",
      encoding: "UTF-16LE",
      metaTitle: metaTitle || "",
      metaCategory: metaCategory || "",
      metaDesc: metaDesc || "",
      totalRawCount,
      cnCount: entries.length,
      enCount: 0,
      autoRomanizedCount: 0,
      skippedCount: skippedCount + prunedPolyphoneCount,
      prunedPolyphoneCount,
      entries,
    };
  }

  /**
   * Parses Rime `.dict.yaml`, Rime `.userdb.txt`, Sogou/Shenlan `'pin'yin` text, TSV, and plain Chinese wordlists.
   */
  function parseTextDictionary(uint8OrText, fileName, validSylMap, lazyGetRomanizer) {
    let text = "";
    let encoding = "UTF-8";
    if (typeof uint8OrText === "string") {
      text = uint8OrText;
    } else {
      const dec = decodeTextAuto(uint8OrText);
      text = dec.text;
      encoding = dec.encoding;
    }

    const lines = text.split(/\r?\n/);
    const lowerName = (fileName || "").toLowerCase();

    // Detect YAML header (`...` terminator) & column mapping
    let hasYamlTerminator = false;
    for (let i = 0; i < Math.min(lines.length, 400); i++) {
      if (lines[i].trim() === "...") {
        hasYamlTerminator = true;
        break;
      }
    }

    let isRimeUserDB = lowerName.endsWith(".userdb.txt");
    if (!isRimeUserDB) {
      for (let i = 0; i < Math.min(lines.length, 40); i++) {
        if (lines[i].startsWith("#@/db_type\tuserdb") || lines[i].includes("\tc=")) {
          if (/\tc=-?\d+/.test(lines[i])) {
            isRimeUserDB = true;
            break;
          }
        }
      }
    }

    let textCol = 0;
    let codeCol = 1;
    let weightCol = 2;
    if (hasYamlTerminator) {
      let inColumns = false;
      const cols = [];
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (trimmed === "...") break;
        if (trimmed.startsWith("columns:")) {
          inColumns = true;
          continue;
        }
        if (inColumns) {
          if (trimmed.startsWith("- ")) {
            cols.push(trimmed.slice(2).split("#")[0].trim());
          } else if (trimmed && !trimmed.startsWith("#")) {
            inColumns = false;
          }
        }
      }
      if (cols.length >= 2) {
        const ti = cols.indexOf("text");
        const ci = cols.indexOf("code");
        const wi = cols.indexOf("weight");
        if (ti !== -1) textCol = ti;
        if (ci !== -1) codeCol = ci;
        weightCol = wi !== -1 ? wi : -1;
      }
    }

    let inBody = !hasYamlTerminator;
    const entries = [];
    let cnCount = 0;
    let enCount = 0;
    let autoRomanizedCount = 0;
    let skippedCount = 0;
    let totalRawCount = 0;
    let romanizer = null;

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      if (!inBody) {
        if (rawLine.trim() === "...") {
          inBody = true;
        }
        continue;
      }
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;

      // Strip inline comment only when preceded by whitespace/tab (`word\tpin yin\t100 # note`)
      const cleanLine = rawLine.replace(/\s+#.*$/, "").trim();
      if (!cleanLine) continue;
      totalRawCount++;

      // Case 1: Rime `.userdb.txt` (`pin yin \t词条\tc=3 d=0.8 t=123`)
      if (isRimeUserDB && cleanLine.includes("\t")) {
        const parts = cleanLine.split("\t");
        if (parts.length >= 2) {
          const rawCode = parts[0].trim();
          const word = parts[1].trim();
          const meta = parts.slice(2).join(" ");
          const cMatch = meta.match(/(?:^|\s)c=(-?\d+)/);
          const countVal = cMatch ? parseInt(cMatch[1], 10) : 1;
          if (countVal <= 0) {
            skippedCount++;
            continue;
          }
          const syls = splitAndNormalizeSyllables(rawCode);
          const surfCheck = validateChineseSurface(word);
          if (
            surfCheck.ok &&
            hasAlignedSyllableLength(word, surfCheck.charLen, syls.length) &&
            (!validSylMap || syls.every((s) => validSylMap.has(s)))
          ) {
            entries.push({
              kind: "cn",
              surface: word,
              syllables: syls,
              weight: countVal * 80,
              hasExplicitWeight: countVal > 1,
              autoRomanized: false,
            });
            cnCount++;
          } else {
            skippedCount++;
          }
          continue;
        }
      }

      // Case 2: Tab-separated (`.dict.yaml` / `.tsv` / `custom_phrase.txt`)
      if (cleanLine.includes("\t")) {
        const parts = cleanLine.split("\t");
        let surface = (parts[textCol] || "").trim();
        let code = (parts[codeCol] || "").trim();
        let wStr = weightCol >= 0 && weightCol < parts.length ? (parts[weightCol] || "").trim() : "";

        // Detect reversed `'pin'yin\t词条` exported from Sogou / Shenlan text format
        if (
          textCol === 0 &&
          codeCol === 1 &&
          /^[a-zA-Z';\s1-5üÜvV:]+$/.test(surface) &&
          !ASCII_WORD_RE.test(code) &&
          validateChineseSurface(code).ok
        ) {
          const tmp = surface;
          surface = code;
          code = tmp;
        }

        if (!surface) {
          skippedCount++;
          continue;
        }

        wStr = wStr.replace(/%$/, "");
        const parsedW = wStr && /^\d+(\.\d+)?$/.test(wStr) ? parseFloat(wStr) : 0;
        const hasWeight = parsedW > 0;

        // English / CN-EN mixed token (`OpenRouter\topenrouter`)
        const lowerCode = code.toLowerCase();
        if (
          code &&
          !lowerCode.includes(" ") &&
          !lowerCode.includes("'") &&
          lowerCode.length >= 2 &&
          lowerCode.length <= 24 &&
          /^[a-z]+$/.test(lowerCode) &&
          (ASCII_WORD_RE.test(surface) || ASCII_PHRASE_RE.test(surface))
        ) {
          entries.push({
            kind: "en",
            surface,
            lowerKey: lowerCode,
            weight: parsedW,
            hasExplicitWeight: hasWeight,
          });
          enCount++;
          continue;
        }

        // Tabbed line with empty Pinyin (`阿司匹林\t\t500` or `阿司匹林\t500`)
        if ((!code || /^\d+(\.\d+)?$/.test(code)) && isPureCJKChars(surface)) {
          const altW = !hasWeight && /^\d+(\.\d+)?$/.test(code) ? parseFloat(code) : parsedW;
          if (!romanizer && lazyGetRomanizer) romanizer = lazyGetRomanizer();
          const autoSyls = romanizer ? romanizer(surface) : null;
          if (
            autoSyls &&
            autoSyls.length >= 1 &&
            autoSyls.length <= 8 &&
            (!validSylMap || autoSyls.every((s) => validSylMap.has(s)))
          ) {
            entries.push({
              kind: "cn",
              surface,
              syllables: autoSyls,
              weight: altW,
              hasExplicitWeight: altW > 0,
              autoRomanized: true,
            });
            cnCount++;
            autoRomanizedCount++;
            continue;
          }
        }

        const syls = splitAndNormalizeSyllables(code);
        const surfCheck = validateChineseSurface(surface);
        if (
          surfCheck.ok &&
          hasAlignedSyllableLength(surface, surfCheck.charLen, syls.length) &&
          (!validSylMap || syls.every((s) => validSylMap.has(s)))
        ) {
          entries.push({
            kind: "cn",
            surface,
            syllables: syls,
            weight: parsedW,
            hasExplicitWeight: hasWeight,
            autoRomanized: false,
          });
          cnCount++;
        } else {
          skippedCount++;
        }
        continue;
      }

      // Case 3: Space-separated Sogou/Shenlan text (`'pin'yin 词条` or `词条 pin yin [weight]`)
      if (/\s/.test(cleanLine)) {
        // 3a: `'pin'yin 词条`
        const leadPyMatch = cleanLine.match(/^'([a-zA-Z'1-5üÜvV:]+)\s+([^\s]+)(?:\s+(\d+(?:\.\d+)?))?$/);
        if (leadPyMatch) {
          const syls = splitAndNormalizeSyllables(leadPyMatch[1]);
          const surface = leadPyMatch[2].trim();
          const wVal = leadPyMatch[3] ? parseFloat(leadPyMatch[3]) : 0;
          const surfCheck = validateChineseSurface(surface);
          if (
            surfCheck.ok &&
            hasAlignedSyllableLength(surface, surfCheck.charLen, syls.length) &&
            (!validSylMap || syls.every((s) => validSylMap.has(s)))
          ) {
            entries.push({
              kind: "cn",
              surface,
              syllables: syls,
              weight: wVal,
              hasExplicitWeight: wVal > 0,
              autoRomanized: false,
            });
            cnCount++;
            continue;
          }
        }

        // 3b: `词条 pin yin [weight]`
        const tokens = cleanLine.split(/\s+/);
        const leadSurfCheck = tokens.length >= 2 ? validateChineseSurface(tokens[0]) : { ok: false, charLen: 0 };
        if (leadSurfCheck.ok) {
          const surface = tokens[0];
          let endIdx = tokens.length;
          let wVal = 0;
          if (tokens.length >= 3 && /^\d+(\.\d+)?$/.test(tokens[tokens.length - 1])) {
            wVal = parseFloat(tokens[tokens.length - 1]);
            endIdx = tokens.length - 1;
          }
          const syls = splitAndNormalizeSyllables(tokens.slice(1, endIdx).join(" "));
          if (
            hasAlignedSyllableLength(surface, leadSurfCheck.charLen, syls.length) &&
            (!validSylMap || syls.every((s) => validSylMap.has(s)))
          ) {
            entries.push({
              kind: "cn",
              surface,
              syllables: syls,
              weight: wVal,
              hasExplicitWeight: wVal > 0,
              autoRomanized: false,
            });
            cnCount++;
            continue;
          }
        }
      }

      // Case 4: Pure single-column Chinese term (`阿司匹林肠溶片`) -> Auto-romanize via base `.lokeypack`
      if (isPureCJKChars(cleanLine)) {
        if (!romanizer && lazyGetRomanizer) romanizer = lazyGetRomanizer();
        const autoSyls = romanizer ? romanizer(cleanLine) : null;
        if (
          autoSyls &&
          autoSyls.length >= 1 &&
          autoSyls.length <= 8 &&
          (!validSylMap || autoSyls.every((s) => validSylMap.has(s)))
        ) {
          entries.push({
            kind: "cn",
            surface: cleanLine,
            syllables: autoSyls,
            weight: 0,
            hasExplicitWeight: false,
            autoRomanized: true,
          });
          cnCount++;
          autoRomanizedCount++;
          continue;
        }
      }

      skippedCount++;
    }

    const format = isRimeUserDB
      ? "userdb"
      : hasYamlTerminator || lowerName.endsWith(".yaml")
        ? "rime_yaml"
        : "text";
    const formatLabel =
      format === "userdb"
        ? "Rime 同步词表 (.userdb.txt)"
        : format === "rime_yaml"
          ? "Rime 词典 (.dict.yaml)"
          : "文本词表 (.txt / .tsv)";

    return {
      fileName: fileName || "自定义词表.txt",
      format,
      formatLabel,
      encoding,
      metaTitle: "",
      metaCategory: "",
      metaDesc: "",
      totalRawCount,
      cnCount,
      enCount,
      autoRomanizedCount,
      skippedCount,
      entries,
    };
  }

  function bytesEqual(bufA, offA, lenA, bufB, offB, lenB) {
    if (lenA !== lenB) return false;
    for (let i = 0; i < lenA; i++) {
      if (bufA[offA + i] !== bufB[offB + i]) return false;
    }
    return true;
  }

  /**
   * Pure-JS SHA-256 fallback for environments where `crypto.subtle` is unavailable (e.g. `file://` or plain LAN HTTP).
   */
  const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  function sha256PureJS(uint8) {
    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;

    const len = uint8.byteLength;
    const bitLenHi = Math.floor((len * 8) / 4294967296);
    const bitLenLo = (len * 8) >>> 0;

    const padLen = ((len + 9 + 63) & ~63);
    const tailLen = padLen - (len & ~63);
    const tail = new Uint8Array(tailLen);
    const remStart = len & ~63;
    tail.set(uint8.subarray(remStart));
    tail[len - remStart] = 0x80;
    const tailView = new DataView(tail.buffer);
    tailView.setUint32(tailLen - 8, bitLenHi, false);
    tailView.setUint32(tailLen - 4, bitLenLo, false);

    const w = new Uint32Array(64);
    const mainView = new DataView(uint8.buffer, uint8.byteOffset, remStart);

    function processBlock(dv, offset) {
      for (let i = 0; i < 16; i++) {
        w[i] = dv.getUint32(offset + i * 4, false);
      }
      for (let i = 16; i < 64; i++) {
        const v15 = w[i - 15];
        const s0 = ((v15 >>> 7) | (v15 << 25)) ^ ((v15 >>> 18) | (v15 << 14)) ^ (v15 >>> 3);
        const v2 = w[i - 2];
        const s1 = ((v2 >>> 17) | (v2 << 15)) ^ ((v2 >>> 19) | (v2 << 13)) ^ (v2 >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e;
        e = (d + temp1) >>> 0;
        d = c; c = b; b = a;
        a = (temp1 + temp2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }

    for (let off = 0; off < remStart; off += 64) {
      processBlock(mainView, off);
    }
    for (let off = 0; off < tailLen; off += 64) {
      processBlock(tailView, off);
    }

    return [h0, h1, h2, h3, h4, h5, h6, h7]
      .map((v) => v.toString(16).padStart(8, "0"))
      .join("");
  }

  async function sha256Hex(uint8) {
    if (typeof crypto !== "undefined" && crypto.subtle && typeof crypto.subtle.digest === "function") {
      try {
        const slice =
          uint8.byteOffset === 0 && uint8.byteLength === uint8.buffer.byteLength
            ? uint8.buffer
            : uint8.slice().buffer;
        const hashBuf = await crypto.subtle.digest("SHA-256", slice);
        const arr = new Uint8Array(hashBuf);
        let hex = "";
        for (let i = 0; i < arr.length; i++) {
          hex += arr[i].toString(16).padStart(2, "0");
        }
        return hex;
      } catch (_) {
        return sha256PureJS(uint8);
      }
    }
    return sha256PureJS(uint8);
  }

  /**
   * Merges parsed custom dictionaries into `baseUint8` using Overlay-DFS:
   * - Untouched Trie nodes, untouched Jianpin buckets, Assoc table, old String Pool prefix, and
   *   embedded model / grammar segments are copied zero-decode directly from `baseUint8`.
   * - When `sources` has 0 entries, produces a 100% bit-for-bit identical `.lokeypack` (same SHA-256).
   */
  async function repackLokeypack(baseUint8, parsedSources, options, onProgress) {
    const report = typeof onProgress === "function" ? onProgress : function () {};
    const presetName = (options && options.preset) || "balanced";
    const preset = WEIGHT_PRESETS[presetName] || WEIGHT_PRESETS.balanced;

    report(8, "正在校验基础词库底座结构…");
    const info = inspectBasePack(baseUint8);
    const baseView = new DataView(baseUint8.buffer, baseUint8.byteOffset, baseUint8.byteLength);

    const oldNodeCount = info.nodeCount;
    const oldNodeOff = info.nodeOff;
    const oldEdgeOff = info.edgeOff;
    const oldWordOff = info.wordOff;
    const oldPoolOff = info.poolOff;
    const oldPoolSize = info.poolSize;

    // Overlay maps ONLY for touched/new Trie nodes (`nodeId >= oldNodeCount` are newly created nodes)
    let nextVirtualNodeId = oldNodeCount;
    const dirtyEdges = new Map(); // nodeId -> Map<sid, childNodeId>
    const dirtyWords = new Map(); // nodeId -> Array<{ sOff, sLen, score }>

    // Appended UTF-8 string pool chunks after `oldPoolSize`
    const appendedChunks = [];
    let appendedByteLen = 0;
    const newInternedStrings = new Map(); // surface -> { sOff, sLen, bytes }

    function internNewString(str) {
      let hit = newInternedStrings.get(str);
      if (hit) return hit;
      const bytes = utf8Encoder.encode(str);
      const sOff = oldPoolSize + appendedByteLen;
      appendedChunks.push(bytes);
      appendedByteLen += bytes.byteLength;
      hit = { sOff, sLen: bytes.byteLength, bytes };
      newInternedStrings.set(str, hit);
      return hit;
    }

    function ensureMutableEdges(nodeId) {
      let map = dirtyEdges.get(nodeId);
      if (map) return map;
      map = new Map();
      if (nodeId < oldNodeCount) {
        const nBase = oldNodeOff + nodeId * 16;
        const firstEdge = baseView.getUint32(nBase, true);
        const eCount = baseView.getUint16(nBase + 4, true);
        for (let i = 0; i < eCount; i++) {
          const eBase = oldEdgeOff + (firstEdge + i) * 8;
          const sid = baseView.getUint16(eBase, true);
          const target = baseView.getUint32(eBase + 4, true);
          map.set(sid, target);
        }
      }
      dirtyEdges.set(nodeId, map);
      return map;
    }

    function stepOrCreateChild(nodeId, sid) {
      const m = dirtyEdges.get(nodeId);
      if (m) {
        const hit = m.get(sid);
        if (hit !== undefined) return hit;
        const newId = nextVirtualNodeId++;
        m.set(sid, newId);
        return newId;
      }
      if (nodeId < oldNodeCount) {
        const nBase = oldNodeOff + nodeId * 16;
        const firstEdge = baseView.getUint32(nBase, true);
        const eCount = baseView.getUint16(nBase + 4, true);
        // Binary search existing sorted outgoing edges
        let lo = 0, hi = eCount - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const midSid = baseView.getUint16(oldEdgeOff + (firstEdge + mid) * 8, true);
          if (midSid === sid) {
            return baseView.getUint32(oldEdgeOff + (firstEdge + mid) * 8 + 4, true);
          }
          if (midSid < sid) lo = mid + 1;
          else hi = mid - 1;
        }
      }
      const mutable = ensureMutableEdges(nodeId);
      const newId = nextVirtualNodeId++;
      mutable.set(sid, newId);
      return newId;
    }

    function ensureMutableWords(nodeId) {
      let list = dirtyWords.get(nodeId);
      if (list) return list;
      list = [];
      if (nodeId < oldNodeCount) {
        const nBase = oldNodeOff + nodeId * 16;
        const wCount = baseView.getUint16(nBase + 6, true);
        const firstWord = baseView.getUint32(nBase + 8, true);
        for (let i = 0; i < wCount; i++) {
          const wBase = oldWordOff + (firstWord + i) * 8;
          const baseScore = baseView.getInt16(wBase + 6, true);
          list.push({
            sOff: baseView.getUint32(wBase, true),
            sLen: baseView.getUint16(wBase + 4, true),
            score: baseScore,
            baseScore,
            baseRank: i,
            bytes: null, // resides in `baseUint8` `[oldPoolOff + sOff .. +sLen]`
          });
        }
      }
      dirtyWords.set(nodeId, list);
      return list;
    }

    // Optional rare single-character demotion. The official base pack
    // carries ~24.7k single characters, including thousands of CJK
    // Extension A/B glyphs that surface in expanded candidate lists.
    // Keep them searchable, but push every single character outside the
    // 8105 common set to the pack's minimum score (-15000, the compiler
    // floor), so they only surface when explicitly hunted for.
    // Optional base-order preservation. The preset score cap flattens
    // every high-weight homophone group to one tied score (e.g. wu bi:
    // 无比/务必/舞弊/五笔 all hit the priority cap), so the app's
    // sentence rerank picks among ties arbitrarily. When enabled, a
    // boosted existing word may rise, but never past the word above it
    // in the base pack minus their original score gap: the group shifts
    // up as a whole with its internal order and gaps intact.
    const preserveBaseWordOrder = !!(options && options.preserveBaseWordOrder);
    let orderPreservedAdjusted = 0;
    const commonChars =
      options && typeof options.commonChars === "string" ? new Set(Array.from(options.commonChars)) : null;
    const demoteRareSingleChars = !!(options && options.rareSingleCharDemotion && commonChars);
    const rareSingleCharScoreCap = (surface) => {
      if (!demoteRareSingleChars || typeof surface !== "string") return null;
      const chars = Array.from(surface);
      if (chars.length !== 1 || commonChars.has(chars[0])) return null;
      const cp = chars[0].codePointAt(0);
      if (
        (cp >= 0x3400 && cp <= 0x4dbf) ||
        (cp >= 0x4e00 && cp <= 0x9fff) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        cp >= 0x20000
      ) {
        return -15000;
      }
      return null;
    };
    let demotedRareSingleChars = 0;
    if (demoteRareSingleChars) {
      for (let nodeId = 0; nodeId < oldNodeCount; nodeId++) {
        const nBase = oldNodeOff + nodeId * 16;
        const wCount = baseView.getUint16(nBase + 6, true);
        if (wCount === 0) continue;
        const firstWord = baseView.getUint32(nBase + 8, true);
        let needsDemotion = false;
        for (let i = 0; i < wCount; i++) {
          const wBase = oldWordOff + (firstWord + i) * 8;
          const sOff = baseView.getUint32(wBase, true);
          const sLen = baseView.getUint16(wBase + 4, true);
          if (sLen > 4) continue;
          const surface = utf8Decoder.decode(baseUint8.subarray(oldPoolOff + sOff, oldPoolOff + sOff + sLen));
          const cap = rareSingleCharScoreCap(surface);
          if (cap !== null && baseView.getInt16(wBase + 6, true) > cap) {
            needsDemotion = true;
            break;
          }
        }
        if (!needsDemotion) continue;
        const list = ensureMutableWords(nodeId);
        for (const item of list) {
          if (item.sLen > 4) continue;
          const surface = item.bytes
            ? utf8Decoder.decode(item.bytes)
            : utf8Decoder.decode(baseUint8.subarray(oldPoolOff + item.sOff, oldPoolOff + item.sOff + item.sLen));
          const cap = rareSingleCharScoreCap(surface);
          if (cap !== null) {
            item.rareDemoted = true;
            if (item.score > cap) {
              item.score = cap;
              demotedRareSingleChars++;
            }
          }
        }
      }
    }

    report(22, "正在去重合并自定义专业词条…");

    // Deduplicate incoming custom entries first (`(surface + \0 + sylKey)` -> max calibrated score)
    const protectBaseExisting = !!(options && options.protectBaseExisting);
    const dedupCn = new Map();
    const dedupEn = new Map();
    let rawInputEntries = 0;
    let lowWeightLongDropped = 0;

    for (let sIdx = 0; sIdx < (parsedSources || []).length; sIdx++) {
      const src = parsedSources[sIdx];
      if (!src || !Array.isArray(src.entries)) continue;
      const srcOpts = src.scoreOptions || null;
      const weightScale =
        srcOpts && Number.isFinite(srcOpts.weightScale) && srcOpts.weightScale > 0
          ? srcOpts.weightScale
          : 1;
      const fixedScoreQ8 =
        srcOpts && Number.isFinite(srcOpts.fixedScoreQ8) ? Math.round(srcOpts.fixedScoreQ8) : null;
      const srcMinQ8 =
        srcOpts && Number.isFinite(srcOpts.minScoreQ8) ? Math.round(srcOpts.minScoreQ8) : null;
      const srcMaxQ8 =
        srcOpts && Number.isFinite(srcOpts.maxScoreQ8) ? Math.round(srcOpts.maxScoreQ8) : null;
      const srcDefaultQ8 =
        srcOpts && Number.isFinite(srcOpts.defaultScoreQ8) ? Math.round(srcOpts.defaultScoreQ8) : null;
      const allowBeatBaseTop = !!(srcOpts && srcOpts.allowBeatBaseTop);
      const allowBoostExisting = !!(srcOpts && srcOpts.allowBoostExisting);
      const canBoostExisting = !protectBaseExisting || allowBoostExisting;
      // Association generation uses raw entry weight, decoupled from the
      // calibrated candidate score. Sources whose candidate scores were
      // deliberately lowered (hot words, proper nouns) may declare an
      // assocWeightFloor so their association edges keep the strength they
      // had before candidate-score calibration; without it, lowering
      // candidate scores silently deletes association edges in cap-12
      // competition (the -39k assoc drop of 2027-01-02).
      const assocWeightFloor =
        srcOpts && Number.isFinite(srcOpts.assocWeightFloor) ? srcOpts.assocWeightFloor : 0;
      const skipAssoc = !!(srcOpts && srcOpts.skipAssoc);
      const assocWeightScale =
        srcOpts && Number.isFinite(srcOpts.assocWeightScale) && srcOpts.assocWeightScale >= 0
          ? srcOpts.assocWeightScale
          : weightScale;
      // Optional systemic deep-tail pruning: drop ultra-low-weight long entries
      // (e.g. w<=10 villages/encyclopedia fragments, 5+ char flat-weight sentences)
      // before entering the Trie/Jianpin/Assoc tables. Stronger sources containing
      // the same phrase still add it normally, and base-pack words are untouched.
      const dropMinLen =
        srcOpts && Number.isFinite(srcOpts.dropMinLen) ? Math.round(srcOpts.dropMinLen) : null;
      const dropMaxWeight =
        srcOpts && Number.isFinite(srcOpts.dropMaxWeight) ? srcOpts.dropMaxWeight : null;
      // Systemic tail cap for near-zero-weight long entries (village names,
      // encyclopedia fragments): a source may cap entries at/below a raw
      // weight threshold with at least N characters to a deep-tail score,
      // so fuzzy matching cannot surface them as runner-up candidates.
      // Entries also present in a stronger source keep that source's score
      // via dedup max; nothing is deleted.
      const lowWeightLongCapQ8 =
        srcOpts && Number.isFinite(srcOpts.lowWeightLongCapQ8)
          ? Math.round(srcOpts.lowWeightLongCapQ8)
          : null;
      const lowWeightThreshold =
        srcOpts && Number.isFinite(srcOpts.lowWeightThreshold) ? srcOpts.lowWeightThreshold : 0;
      const lowWeightMinLen =
        srcOpts && Number.isFinite(srcOpts.lowWeightMinLen) ? srcOpts.lowWeightMinLen : 3;
      // Optional jianpin score cap decoupled from the full-pinyin Trie score.
      // GSEG-confirmed 4-char collocations need high Trie scores (-2150..-2350)
      // to win whole-sentence Viterbi decoding against 2+2 splits, but writing
      // those inflated scores into the jianpin table hijacks everyday 4-letter
      // acronyms (bhys/bksy/yxyy/jszy). Tracking jpScoreQ8 separately lets the
      // Trie and jianpin tables stay independently calibrated.
      const jianpinScoreCapQ8 =
        srcOpts && Number.isFinite(srcOpts.jianpinScoreCapQ8)
          ? Math.round(srcOpts.jianpinScoreCapQ8)
          : null;

      for (let i = 0; i < src.entries.length; i++) {
        const item = src.entries[i];
        rawInputEntries++;
        if (item.kind === "en") {
          const enScore = item.hasExplicitWeight && item.weight >= 500 ? -1720 : preset.enDefaultScoreQ8;
          const prev = dedupEn.get(item.lowerKey);
          if (!prev || enScore >= prev.score) {
            dedupEn.set(item.lowerKey, { surface: item.surface, score: enScore });
          }
          continue;
        }
        const sylIds = new Array(item.syllables.length);
        let valid = item.syllables.length >= 1 && item.syllables.length <= 8;
        let acronym = "";
        for (let k = 0; k < item.syllables.length; k++) {
          const sid = info.sylToId.get(item.syllables[k]);
          if (!sid) {
            valid = false;
            break;
          }
          sylIds[k] = sid;
          acronym += item.syllables[k][0];
        }
        if (!valid) continue;
        const charLen = Array.from(item.surface).length;
        if (
          dropMinLen !== null &&
          dropMaxWeight !== null &&
          charLen >= dropMinLen &&
          (!item.hasExplicitWeight || !(item.weight > dropMaxWeight))
        ) {
          lowWeightLongDropped++;
          continue;
        }
        let scoreQ8;
        if (fixedScoreQ8 !== null) {
          scoreQ8 = fixedScoreQ8;
        } else if (!item.hasExplicitWeight || !(item.weight > 0)) {
          scoreQ8 = srcDefaultQ8 !== null ? srcDefaultQ8 : preset.defaultScoreQ8;
        } else {
          scoreQ8 = calibrateScoreQ8(item.weight * weightScale, true, presetName, srcMaxQ8);
        }
        if (srcMinQ8 !== null && scoreQ8 < srcMinQ8) scoreQ8 = srcMinQ8;
        if (srcMaxQ8 !== null && scoreQ8 > srcMaxQ8) scoreQ8 = srcMaxQ8;
        if (
          lowWeightLongCapQ8 !== null &&
          charLen >= lowWeightMinLen &&
          (!item.hasExplicitWeight || !(item.weight > lowWeightThreshold)) &&
          scoreQ8 > lowWeightLongCapQ8
        ) {
          scoreQ8 = lowWeightLongCapQ8;
        }
        const rareCap = rareSingleCharScoreCap(item.surface);
        if (rareCap !== null && scoreQ8 > rareCap) scoreQ8 = rareCap;
        const itemJpScoreQ8 =
          jianpinScoreCapQ8 !== null ? Math.min(scoreQ8, jianpinScoreCapQ8) : scoreQ8;
        const belowLowThreshold =
          lowWeightLongCapQ8 !== null &&
          item.hasExplicitWeight &&
          !(item.weight > lowWeightThreshold);
        let assocWeight = 0;
        if (!skipAssoc) {
          const scaledW =
            item.hasExplicitWeight && item.weight > 0
              ? item.weight * assocWeightScale
              : 320;
          // Never inflate near-zero-weight entries (e.g. 71k diming villages at w<=10)
          // with assocWeightFloor; unweighted sources (like .scel) still receive it.
          assocWeight = !belowLowThreshold ? Math.max(scaledW, assocWeightFloor) : scaledW;
        }
        const key = item.surface + "\x00" + sylIds.join(",");
        const prev = dedupCn.get(key);
        if (!prev) {
          dedupCn.set(key, {
            surface: item.surface,
            sylIds,
            acronym,
            scoreQ8,
            jpScoreQ8: itemJpScoreQ8,
            boostScoreQ8: canBoostExisting ? scoreQ8 : -32768,
            boostJpScoreQ8: canBoostExisting ? itemJpScoreQ8 : -32768,
            weight: assocWeight,
            allowBeatBaseTop,
            allowBoostExisting: canBoostExisting,
          });
        } else {
          if (scoreQ8 > prev.scoreQ8) prev.scoreQ8 = scoreQ8;
          if (itemJpScoreQ8 > prev.jpScoreQ8) prev.jpScoreQ8 = itemJpScoreQ8;
          if (canBoostExisting) {
            if (scoreQ8 > prev.boostScoreQ8) prev.boostScoreQ8 = scoreQ8;
            if (itemJpScoreQ8 > prev.boostJpScoreQ8) prev.boostJpScoreQ8 = itemJpScoreQ8;
            prev.allowBoostExisting = true;
          }
          if (assocWeight > prev.weight) prev.weight = assocWeight;
          if (allowBeatBaseTop) prev.allowBeatBaseTop = true;
        }
      }
    }

    const guardBaseTopWords = !!(options && options.guardBaseTopWords);
    const baseTopGuardThreshold =
      options && Number.isFinite(options.baseTopGuardThreshold) ? options.baseTopGuardThreshold : -3200;
    const baseTopGuardLongThreshold =
      options && Number.isFinite(options.baseTopGuardLongThreshold)
        ? options.baseTopGuardLongThreshold
        : baseTopGuardThreshold;
    const baseTopGuardMargin =
      options && Number.isFinite(options.baseTopGuardMargin) ? options.baseTopGuardMargin : 150;

    let addedNewWords = 0;
    let updatedExistingWords = 0;
    let unchangedExistingWords = 0;
    let newWordsGuarded = 0;
    const newJianpinByKey = new Map(); // BigInt(codeBE) -> Array<{ sOff, sLen, score, jpCap, bytes, wordItem }>

    for (const entry of dedupCn.values()) {
      let nodeId = 0;
      for (let k = 0; k < entry.sylIds.length; k++) {
        nodeId = stepOrCreateChild(nodeId, entry.sylIds[k]);
      }
      const wordsList = ensureMutableWords(nodeId);
      const surfBytes = utf8Encoder.encode(entry.surface);

      let matchedExisting = null;
      for (let i = 0; i < wordsList.length; i++) {
        const w = wordsList[i];
        const ok = w.bytes
          ? bytesEqual(w.bytes, 0, w.sLen, surfBytes, 0, surfBytes.byteLength)
          : bytesEqual(baseUint8, oldPoolOff + w.sOff, w.sLen, surfBytes, 0, surfBytes.byteLength);
        if (ok) {
          matchedExisting = w;
          break;
        }
      }

      let finalSOff = 0;
      let finalSLen = surfBytes.byteLength;
      let finalScore = entry.scoreQ8;
      let refBytes = null;

      let wordItem = matchedExisting;
      let entryJpCap = entry.jpScoreQ8;
      if (matchedExisting) {
        finalSOff = matchedExisting.sOff;
        finalSLen = matchedExisting.sLen;
        if (entry.allowBoostExisting && entry.boostScoreQ8 > matchedExisting.score) {
          // Record the desired boosted score; the base-order pass below
          // may hold it back so it cannot leapfrog the word above it.
          matchedExisting.desiredScore = entry.boostScoreQ8;
          if (!preserveBaseWordOrder) matchedExisting.score = entry.boostScoreQ8;
          finalScore = entry.boostScoreQ8;
          updatedExistingWords++;
        } else {
          finalScore = matchedExisting.score;
          unchangedExistingWords++;
        }
        const baseSc =
          matchedExisting.baseScore !== null && matchedExisting.baseScore !== undefined
            ? matchedExisting.baseScore
            : matchedExisting.score;
        entryJpCap = entry.allowBoostExisting ? Math.max(baseSc, entry.boostJpScoreQ8) : baseSc;
      } else {
        if (guardBaseTopWords && !entry.allowBeatBaseTop) {
          let baseTopScore = null;
          for (let i = 0; i < wordsList.length; i++) {
            const w = wordsList[i];
            if (w.baseScore !== null && w.baseScore !== undefined && !w.rareDemoted) {
              if (baseTopScore === null || w.baseScore > baseTopScore) {
                baseTopScore = w.baseScore;
              }
            }
          }
          const guardThreshold =
            entry.sylIds.length >= 3 ? baseTopGuardLongThreshold : baseTopGuardThreshold;
          if (baseTopScore !== null && baseTopScore >= guardThreshold) {
            const guarded = Math.max(-15000, baseTopScore - baseTopGuardMargin);
            if (finalScore > guarded) {
              finalScore = guarded;
              newWordsGuarded++;
            }
          }
        }
        const interned = internNewString(entry.surface);
        finalSOff = interned.sOff;
        finalSLen = interned.sLen;
        refBytes = interned.bytes;
        wordItem = {
          sOff: finalSOff,
          sLen: finalSLen,
          score: finalScore,
          baseScore: null,
          baseRank: -1,
          isCustomPriority: entry.allowBeatBaseTop,
          bytes: refBytes,
        };
        wordsList.push(wordItem);
        addedNewWords++;
      }

      if (entry.sylIds.length >= 2 && entry.sylIds.length <= 8) {
        const codeBE = packCodeBE(entry.acronym);
        let bucket = newJianpinByKey.get(codeBE);
        if (!bucket) {
          bucket = [];
          newJianpinByKey.set(codeBE, bucket);
        }
        bucket.push({
          sOff: finalSOff,
          sLen: finalSLen,
          score: finalScore,
          jpCap: entryJpCap,
          bytes: refBytes || surfBytes,
          wordItem,
        });
      }
    }

    // Finalize modified word lists (sort descending by score & cap at 96 for depth 1, 28 for depth >= 2)
    report(42, "正在编译静态拼音词典树…");
    const totalVirtualNodes = nextVirtualNodeId;
    const flatToVirtual = new Int32Array(totalVirtualNodes);
    const virtualToFlat = new Int32Array(totalVirtualNodes);
    virtualToFlat.fill(-1);
    const flatDepth = new Uint16Array(totalVirtualNodes);
    const flatMaxSubtree = new Int16Array(totalVirtualNodes);

    // Base-order preservation pass: within each node, existing words
    // keep their base-pack relative order and at least their original
    // score gaps, however hard the preset cap boosts them.
    if (preserveBaseWordOrder) {
      for (const list of dirtyWords.values()) {
        const existing = list
          .filter((item) => item.baseScore !== null && item.baseScore !== undefined)
          .sort((a, b) => a.baseRank - b.baseRank);
        let prevBaseScore = null;
        let prevFinalScore = null;
        for (const item of existing) {
          if (item.rareDemoted) continue;
          const desired = item.desiredScore !== undefined ? item.desiredScore : item.score;
          let final = desired;
          if (prevFinalScore !== null) {
            const gap = Math.max(0, prevBaseScore - item.baseScore);
            final = Math.min(desired, prevFinalScore - gap);
          }
          if (final < -15000) final = -15000;
          if (final < desired) orderPreservedAdjusted++;
          item.score = final;
          prevBaseScore = item.baseScore;
          prevFinalScore = final;
        }
      }
    }

    // Slot-preserving three-source single-character fusion: aligns depth-1
    // common character ordering with modern spoken Chinese frequencies
    // (Wanxiang zi + rime-ice 8105 + base pack) while keeping each syllable's
    // exact base score slots intact for Viterbi / GSEG balance.
    const singleCharFusion = options && options.singleCharFusion ? options.singleCharFusion : null;
    let singleCharSyllablesReordered = 0;
    if (singleCharFusion && (singleCharFusion.wxZi || singleCharFusion.ice8105)) {
      const { wxZi, wxZiSum = 0, ice8105, ice8105Sum = 0 } = singleCharFusion;
      const rootChildren = new Map();
      const dRoot = dirtyEdges.get(0);
      if (dRoot) {
        for (const [sid, cid] of dRoot.entries()) rootChildren.set(sid, cid);
      } else if (oldNodeCount > 0) {
        const firstEdge = baseView.getUint32(oldNodeOff, true);
        const eCount = baseView.getUint16(oldNodeOff + 4, true);
        for (let i = 0; i < eCount; i++) {
          const eBase = oldEdgeOff + (firstEdge + i) * 8;
          rootChildren.set(baseView.getUint16(eBase, true), baseView.getUint32(eBase + 4, true));
        }
      }
      for (const [sid, childNodeId] of rootChildren.entries()) {
        const syl = info.idToSyl[sid];
        if (!syl) continue;
        const list = ensureMutableWords(childNodeId);
        const commonItems = [];
        for (const item of list) {
          if (item.baseScore === null || item.baseScore === undefined || item.rareDemoted) continue;
          if (item.sLen > 4) continue;
          const surface = item.bytes
            ? utf8Decoder.decode(item.bytes)
            : utf8Decoder.decode(baseUint8.subarray(oldPoolOff + item.sOff, oldPoolOff + item.sOff + item.sLen));
          const chars = Array.from(surface);
          if (chars.length !== 1) continue;
          if (commonChars && !commonChars.has(chars[0])) continue;
          commonItems.push({ item, surface: chars[0] });
        }
        if (commonItems.length < 2) continue;
        commonItems.sort((a, b) => b.item.score - a.item.score || a.item.baseRank - b.item.baseRank);
        const slots = commonItems.map((x) => x.item.score);
        const origOrder = commonItems.map((x) => x.surface);
        for (const entry of commonItems) {
          const pBase = entry.item.baseScore / 512.0;
          let num = 0.30 * pBase;
          let den = 0.30;
          const k = entry.surface + "\x00" + syl;
          const wWx = wxZi ? wxZi.get(k) || 0 : 0;
          if (wWx > 0 && wxZiSum > 0) {
            num += 0.45 * Math.log10(wWx / wxZiSum);
            den += 0.45;
          }
          const wIce = ice8105 ? ice8105.get(k) || 0 : 0;
          if (wIce > 0 && ice8105Sum > 0) {
            num += 0.25 * Math.log10(wIce / ice8105Sum);
            den += 0.25;
          }
          entry.blend = num / den;
        }
        commonItems.sort((a, b) => b.blend - a.blend || a.item.baseRank - b.item.baseRank);
        let changed = false;
        for (let i = 0; i < commonItems.length; i++) {
          if (commonItems[i].surface !== origOrder[i]) changed = true;
          commonItems[i].item.score = slots[i];
        }
        if (changed) singleCharSyllablesReordered++;
      }
    }

    const jianpinOverrideScores = new Map(); // acronym + "\x00" + surface -> score

    // Slot-preserving two-character consensus calibration: fixes base-pack
    // niche-corpus inversions (e.g. 竞品>精品, 耗时>好事, 回撤>回车, 肩袖>检修)
    // when BOTH external modern corpora (rime-ice base + Wanxiang) strongly
    // agree (ice >= 4.0x, wx >= 3.6x, product >= 17.5x) using polyphone- and
    // proper-noun-safe denominators. Only rotates base-pack score slots so
    // Viterbi scale is untouched and demoted sensitive words (-3637) are never lifted.
    const twoCharFusion = options && options.twoCharFusion ? options.twoCharFusion : null;
    let twoCharSyllablesReordered = 0;
    if (
      twoCharFusion &&
      twoCharFusion.ice2 &&
      twoCharFusion.iceAny &&
      twoCharFusion.wx2 &&
      twoCharFusion.wxAny
    ) {
      const { ice2, iceAny, wx2, wxAny } = twoCharFusion;
      const getChildEdges = (vNodeId) => {
        const d = dirtyEdges.get(vNodeId);
        if (d) return Array.from(d.entries());
        if (vNodeId >= oldNodeCount) return [];
        const nBase = oldNodeOff + vNodeId * 16;
        const firstEdge = baseView.getUint32(nBase, true);
        const eCount = baseView.getUint16(nBase + 4, true);
        const outEdges = [];
        for (let i = 0; i < eCount; i++) {
          const eBase = oldEdgeOff + (firstEdge + i) * 8;
          outEdges.push([baseView.getUint16(eBase, true), baseView.getUint32(eBase + 4, true)]);
        }
        return outEdges;
      };
      const decodeWordSurface = (w) =>
        w.bytes
          ? utf8Decoder.decode(w.bytes)
          : utf8Decoder.decode(baseUint8.subarray(oldPoolOff + w.sOff, oldPoolOff + w.sOff + w.sLen));

      for (const [sid1, node1] of getChildEdges(0)) {
        const syl1 = info.idToSyl[sid1];
        if (!syl1) continue;
        for (const [sid2, node2] of getChildEdges(node1)) {
          if (node2 >= oldNodeCount) continue; // base-pack nodes only
          const syl2 = info.idToSyl[sid2];
          if (!syl2) continue;
          // Peek base word count quickly before materializing dirtyWords
          const existingList = dirtyWords.get(node2);
          if (!existingList) {
            const wCnt = baseView.getUint16(oldNodeOff + node2 * 16 + 6, true);
            if (wCnt < 2) continue;
          } else if (existingList.length < 2) {
            continue;
          }
          // Read base items without dirtying unmodified nodes unless we actually swap
          const rawItems = [];
          if (existingList) {
            for (const item of existingList) {
              if (item.baseScore === null || item.baseScore === undefined || item.rareDemoted) continue;
              const surf = decodeWordSurface(item);
              if (Array.from(surf).length !== 2) continue;
              rawItems.push({ surf, score: item.score, baseRank: item.baseRank });
            }
          } else {
            const nBase = oldNodeOff + node2 * 16;
            const wCnt = baseView.getUint16(nBase + 6, true);
            const firstWord = baseView.getUint32(nBase + 8, true);
            for (let i = 0; i < wCnt; i++) {
              const wOff = oldWordOff + (firstWord + i) * 8;
              const sOff = baseView.getUint32(wOff, true);
              const sLen = baseView.getUint16(wOff + 4, true);
              const sc = baseView.getInt16(wOff + 6, true);
              const surf = utf8Decoder.decode(baseUint8.subarray(oldPoolOff + sOff, oldPoolOff + sOff + sLen));
              if (Array.from(surf).length !== 2) continue;
              rawItems.push({ surf, score: sc, baseRank: i });
            }
          }
          if (rawItems.length < 2) continue;
          rawItems.sort((a, b) => b.score - a.score || a.baseRank - b.baseRank);
          const topA = rawItems[0];
          if (topA.score < -3000 || topA.score > -2300) continue;
          const ia = iceAny.get(topA.surf) || 0;
          const wa = wxAny.get(topA.surf) || 0;
          if (ia === 0 && wa === 0) continue;

          const sylKey = syl1 + " " + syl2;
          let bestIdx = -1;
          let bestGain = -1;
          for (let i = 1; i < rawItems.length; i++) {
            const cand = rawItems[i];
            if (cand.score < -3200) continue;
            if (topA.score - cand.score > 420) continue;
            const ck = cand.surf + "\x00" + sylKey;
            const ib = ice2.get(ck) || 0;
            const wb = wx2.get(ck) || 0;
            if (ib < 2000 || wb < 1000) continue;
            const ri = ib / Math.max(1, ia);
            const rw = wb / Math.max(1, wa);
            if (ri >= 4.0 && rw >= 3.6 && ri * rw >= 17.5) {
              const gain = Math.log10(ri) + Math.log10(rw);
              if (gain > bestGain) {
                bestGain = gain;
                bestIdx = i;
              }
            }
          }
          if (bestIdx <= 0) continue;

          // Materialize node and rotate base score slots [0..bestIdx]
          const list = ensureMutableWords(node2);
          const baseTwo = [];
          for (const item of list) {
            if (item.baseScore === null || item.baseScore === undefined || item.rareDemoted) continue;
            const surf = decodeWordSurface(item);
            if (Array.from(surf).length !== 2) continue;
            baseTwo.push({ item, surf });
          }
          baseTwo.sort((a, b) => b.item.score - a.item.score || a.item.baseRank - b.item.baseRank);
          if (bestIdx >= baseTwo.length) continue;
          const slots = baseTwo.slice(0, bestIdx + 1).map((x) => x.item.score);
          const rotated = [baseTwo[bestIdx], ...baseTwo.slice(0, bestIdx)];
          const acronym = syl1[0] + syl2[0];
          const codeBE = packCodeBE(acronym);
          if (!newJianpinByKey.has(codeBE)) newJianpinByKey.set(codeBE, []);
          for (let i = 0; i < rotated.length; i++) {
            rotated[i].item.score = slots[i];
            jianpinOverrideScores.set(acronym + "\x00" + rotated[i].surf, slots[i]);
          }
          twoCharSyllablesReordered++;
        }
      }
    }

    // Systemic low-weight visibility recovery for over-demoted base words
    // (e.g. official base -3637 list): lifts each matching base word (except
    // explicitly skipped entries like 妓女) into a visible score band strictly
    // behind common benign homophones at the same syllable node.
    const demotedVisibility =
      options && options.demotedVisibility ? options.demotedVisibility : null;
    let demotedWordsRecovered = 0;
    if (demotedVisibility && demotedVisibility.words) {
      const wordSet =
        demotedVisibility.words instanceof Set
          ? demotedVisibility.words
          : new Set(demotedVisibility.words);
      const skipSet = demotedVisibility.skipWords
        ? demotedVisibility.skipWords instanceof Set
          ? demotedVisibility.skipWords
          : new Set(demotedVisibility.skipWords)
        : new Set();
      const baseDemotedScore = Number.isFinite(demotedVisibility.baseScore)
        ? Math.round(demotedVisibility.baseScore)
        : -3637;
      const targetCeiling = Number.isFinite(demotedVisibility.targetCeiling)
        ? Math.round(demotedVisibility.targetCeiling)
        : -2950;
      const targetFloor = Number.isFinite(demotedVisibility.targetFloor)
        ? Math.round(demotedVisibility.targetFloor)
        : -3350;
      const benignThreshold = Number.isFinite(demotedVisibility.benignThreshold)
        ? Math.round(demotedVisibility.benignThreshold)
        : -3100;
      const benignTopGuard = Number.isFinite(demotedVisibility.benignTopGuard)
        ? Math.round(demotedVisibility.benignTopGuard)
        : -3300;
      const benignMargin = Number.isFinite(demotedVisibility.benignMargin)
        ? Math.round(demotedVisibility.benignMargin)
        : 60;

      const decodeWordSurface = (w) =>
        w.bytes
          ? utf8Decoder.decode(w.bytes)
          : utf8Decoder.decode(
              baseUint8.subarray(oldPoolOff + w.sOff, oldPoolOff + w.sOff + w.sLen)
            );
      const walkStack = [{ nid: 0, syls: [] }];
      while (walkStack.length > 0) {
        const { nid, syls } = walkStack.pop();
        const nBase = oldNodeOff + nid * 16;
        const firstEdge = baseView.getUint32(nBase, true);
        const eCount = baseView.getUint16(nBase + 4, true);
        const wCount = baseView.getUint16(nBase + 6, true);
        const firstWord = baseView.getUint32(nBase + 8, true);
        if (syls.length >= 2 && wCount > 0) {
          let matchSurf = false;
          for (let i = 0; i < wCount; i++) {
            const wOff = oldWordOff + (firstWord + i) * 8;
            if (baseView.getInt16(wOff + 6, true) !== baseDemotedScore) continue;
            const sOff = baseView.getUint32(wOff, true);
            const sLen = baseView.getUint16(wOff + 4, true);
            const surf = utf8Decoder.decode(
              baseUint8.subarray(oldPoolOff + sOff, oldPoolOff + sOff + sLen)
            );
            if (wordSet.has(surf) && !skipSet.has(surf)) {
              matchSurf = true;
              break;
            }
          }
          if (matchSurf) {
            const list = ensureMutableWords(nid);
            let lowestCommonBenign = null;
            let highestBenign = null;
            for (const w of list) {
              if (w.baseScore === null || w.baseScore === undefined || w.rareDemoted) continue;
              const surf = decodeWordSurface(w);
              if (wordSet.has(surf)) continue;
              if (highestBenign === null || w.score > highestBenign) highestBenign = w.score;
              if (w.score >= benignThreshold) {
                if (lowestCommonBenign === null || w.score < lowestCommonBenign) {
                  lowestCommonBenign = w.score;
                }
              }
            }
            let target = targetCeiling;
            if (lowestCommonBenign !== null) {
              target = Math.min(target, lowestCommonBenign - benignMargin);
            } else if (highestBenign !== null && highestBenign >= benignTopGuard) {
              target = Math.min(target, highestBenign - benignMargin);
            }
            target = clamp(target, targetFloor, targetCeiling);
            const acronym = syls.map((x) => x[0]).join("");
            const codeBE = packCodeBE(acronym);
            for (const w of list) {
              if (w.baseScore !== baseDemotedScore) continue;
              const surf = decodeWordSurface(w);
              if (!wordSet.has(surf) || skipSet.has(surf)) continue;
              if (target > w.score) {
                w.score = target;
                if (!newJianpinByKey.has(codeBE)) newJianpinByKey.set(codeBE, []);
                jianpinOverrideScores.set(acronym + "\x00" + surf, target);
                demotedWordsRecovered++;
              }
            }
          }
        }
        for (let i = 0; i < eCount; i++) {
          const eBase = oldEdgeOff + (firstEdge + i) * 8;
          const sid = baseView.getUint16(eBase, true);
          const childId = baseView.getUint32(eBase + 4, true);
          const syl = info.idToSyl[sid];
          if (syl) walkStack.push({ nid: childId, syls: [...syls, syl] });
        }
      }
    }

    // Score overrides: owner-maintained calibration for high-frequency
    // function words whose base-pack order fights modern spoken usage
    // (or the owner's reported habits). Applied after rare-single
    // demotion and base-order preservation, before emit, so an override
    // deliberately bypasses the preset cap and the preserved gaps.
    // Misses are reported in stats, never silently dropped.
    const scoreOverrides = Array.isArray(options && options.scoreOverrides)
      ? options.scoreOverrides
      : [];
    let scoreOverridesApplied = 0;
    const scoreOverridesMissed = [];
    if (scoreOverrides.length > 0) {
      const lookupChild = (nodeId, sid) => {
        const m = dirtyEdges.get(nodeId);
        if (m) return m.has(sid) ? m.get(sid) : null;
        if (nodeId >= oldNodeCount) return null;
        const nBase = oldNodeOff + nodeId * 16;
        const firstEdge = baseView.getUint32(nBase, true);
        const eCount = baseView.getUint16(nBase + 4, true);
        let lo = 0, hi = eCount - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const midSid = baseView.getUint16(oldEdgeOff + (firstEdge + mid) * 8, true);
          if (midSid === sid) return baseView.getUint32(oldEdgeOff + (firstEdge + mid) * 8 + 4, true);
          if (midSid < sid) lo = mid + 1;
          else hi = mid - 1;
        }
        return null;
      };
      for (const ov of scoreOverrides) {
        if (!ov || typeof ov.surface !== "string" || !Array.isArray(ov.syllables) ||
            !Number.isFinite(ov.score)) {
          scoreOverridesMissed.push(String(ov && ov.surface));
          continue;
        }
        let nodeId = 0;
        let ok = true;
        for (const syl of ov.syllables) {
          const sid = info.sylToId.get(syl);
          if (!sid) { ok = false; break; }
          nodeId = lookupChild(nodeId, sid);
          if (nodeId === null) { ok = false; break; }
        }
        if (!ok) { scoreOverridesMissed.push(ov.surface); continue; }
        const list = ensureMutableWords(nodeId);
        const surfBytes = utf8Encoder.encode(ov.surface);
        let hit = null;
        for (const w of list) {
          const eq = w.bytes
            ? bytesEqual(w.bytes, 0, w.sLen, surfBytes, 0, surfBytes.byteLength)
            : bytesEqual(baseUint8, oldPoolOff + w.sOff, w.sLen, surfBytes, 0, surfBytes.byteLength);
          if (eq) { hit = w; break; }
        }
        if (!hit) { scoreOverridesMissed.push(ov.surface); continue; }
        hit.score = Math.max(-15000, Math.min(32767, Math.round(ov.score)));
        scoreOverridesApplied++;
        if (ov.syllables.length >= 2) {
          const acronym = ov.syllables.map((x) => x[0]).join("");
          jianpinOverrideScores.set(acronym + "\x00" + ov.surface, hit.score);
        }
      }
    }

    // Finalize all dirty word arrays once before DFS
    for (const [nodeId, list] of dirtyWords.entries()) {
      list.sort((a, b) => b.score - a.score);
    }

    // Iterative or recursive DFS? Max trie depth is 8 (`<= 8` syllables)! Recursion depth is at most 9 frames!
    let flatCount = 0;
    let totalEdges = 0;
    let totalWords = 0;

    function dfsAssign(vNodeId, depth) {
      const flatIdx = flatCount++;
      flatToVirtual[flatIdx] = vNodeId;
      virtualToFlat[vNodeId] = flatIdx;
      flatDepth[flatIdx] = depth;

      let best = -32000;
      const cap = depth === 1 ? 96 : 28;
      const dWords = dirtyWords.get(vNodeId);
      if (dWords) {
        if (dWords.length > cap) {
          if (protectBaseExisting) {
            // Preserve custom priority additions and existing base-pack words
            // so long-tail external dicts never evict real base entries past cap.
            const kept = [];
            const extraNew = [];
            for (let i = 0; i < dWords.length; i++) {
              const w = dWords[i];
              if (w.isCustomPriority || (w.baseScore !== null && w.baseScore !== undefined)) {
                kept.push(w);
              } else {
                extraNew.push(w);
              }
            }
            if (kept.length > cap) {
              kept.length = cap;
            } else {
              const room = cap - kept.length;
              for (let i = 0; i < room && i < extraNew.length; i++) {
                kept.push(extraNew[i]);
              }
            }
            kept.sort((a, b) => b.score - a.score);
            dWords.length = 0;
            for (let i = 0; i < kept.length; i++) dWords.push(kept[i]);
          } else {
            dWords.length = cap;
          }
        }
        totalWords += dWords.length;
        if (dWords.length > 0) best = dWords[0].score;
      } else if (vNodeId < oldNodeCount) {
        const nBase = oldNodeOff + vNodeId * 16;
        const wCount = baseView.getUint16(nBase + 6, true);
        totalWords += wCount;
        if (wCount > 0) {
          const firstWord = baseView.getUint32(nBase + 8, true);
          best = baseView.getInt16(oldWordOff + firstWord * 8 + 6, true);
        }
      }

      const dEdges = dirtyEdges.get(vNodeId);
      if (dEdges) {
        const sortedSids = Array.from(dEdges.keys()).sort((a, b) => a - b);
        totalEdges += sortedSids.length;
        for (let i = 0; i < sortedSids.length; i++) {
          const childBest = dfsAssign(dEdges.get(sortedSids[i]), depth + 1);
          if (childBest > best) best = childBest;
        }
      } else if (vNodeId < oldNodeCount) {
        const nBase = oldNodeOff + vNodeId * 16;
        const firstEdge = baseView.getUint32(nBase, true);
        const eCount = baseView.getUint16(nBase + 4, true);
        totalEdges += eCount;
        for (let i = 0; i < eCount; i++) {
          const childOldId = baseView.getUint32(oldEdgeOff + (firstEdge + i) * 8 + 4, true);
          const childBest = dfsAssign(childOldId, depth + 1);
          if (childBest > best) best = childBest;
        }
      }

      flatMaxSubtree[flatIdx] = clamp(best, -32768, 32767);
      return best;
    }

    dfsAssign(0, 0);

    // Prepare English section bytes
    report(58, "正在构建简拼索引与中英混输表…");
    let enSectionBytes = null;
    let finalEnCount = info.enCount;
    let addedEnWords = 0;

    const englishBoost = Array.isArray(options && options.englishBoost)
      ? options.englishBoost
      : [];
    let englishBoostApplied = 0;
    const englishBoostMissed = [];
    if (dedupEn.size === 0 && englishBoost.length === 0) {
      enSectionBytes = baseUint8.subarray(info.enOff, info.enOff + info.enCount * 16);
    } else {
      const enMap = new Map();
      for (let i = 0; i < info.enCount; i++) {
        const eBase = info.enOff + i * 16;
        const lOff = baseView.getUint32(eBase, true);
        const dOff = baseView.getUint32(eBase + 4, true);
        const lLen = baseView.getUint16(eBase + 8, true);
        const dLen = baseView.getUint16(eBase + 10, true);
        const sc = baseView.getInt16(eBase + 12, true);
        const lowerKey = utf8Decoder.decode(baseUint8.subarray(oldPoolOff + lOff, oldPoolOff + lOff + lLen));
        const display = utf8Decoder.decode(baseUint8.subarray(oldPoolOff + dOff, oldPoolOff + dOff + dLen));
        enMap.set(lowerKey, { lOff, dOff, lLen, dLen, score: sc, display });
      }
      for (const [lowerKey, customEn] of dedupEn.entries()) {
        const prev = enMap.get(lowerKey);
        if (!prev) {
          const lkIntern = internNewString(lowerKey);
          const dpIntern = customEn.surface === lowerKey ? lkIntern : internNewString(customEn.surface);
          enMap.set(lowerKey, {
            lOff: lkIntern.sOff,
            dOff: dpIntern.sOff,
            lLen: lkIntern.sLen,
            dLen: dpIntern.sLen,
            score: customEn.score,
            display: customEn.surface,
          });
          addedEnWords++;
        } else if (customEn.score > prev.score) {
          const dpIntern = internNewString(customEn.surface);
          enMap.set(lowerKey, {
            lOff: prev.lOff,
            dOff: dpIntern.sOff,
            lLen: prev.lLen,
            dLen: dpIntern.sLen,
            score: customEn.score,
            display: customEn.surface,
          });
        }
      }
      // English boost: a small owner list (device-ecosystem terms) forced
      // above Chinese assembled candidates in mixed input. Syncs canonical
      // display casing (e.g. max -> Max) for existing entries and creates
      // missing keys.
      for (const boost of englishBoost) {
        if (!boost || typeof boost.key !== "string" || !Number.isFinite(boost.score)) {
          englishBoostMissed.push(String(boost && boost.key));
          continue;
        }
        const key = boost.key.toLowerCase();
        const score = Math.max(-15000, Math.min(32767, Math.round(boost.score)));
        const prev = enMap.get(key);
        if (prev) {
          if (score > prev.score) prev.score = score;
          if (typeof boost.surface === "string" && boost.surface && boost.surface !== prev.display) {
            const dpIntern =
              boost.surface === key
                ? { sOff: prev.lOff, sLen: prev.lLen }
                : internNewString(boost.surface);
            prev.dOff = dpIntern.sOff;
            prev.dLen = dpIntern.sLen;
            prev.display = boost.surface;
          }
          englishBoostApplied++;
        } else if (typeof boost.surface === "string" && boost.surface) {
          const lkIntern = internNewString(key);
          const dpIntern = boost.surface === key ? lkIntern : internNewString(boost.surface);
          enMap.set(key, {
            lOff: lkIntern.sOff, dOff: dpIntern.sOff,
            lLen: lkIntern.sLen, dLen: dpIntern.sLen, score,
            display: boost.surface,
          });
          addedEnWords++;
          englishBoostApplied++;
        } else {
          englishBoostMissed.push(boost.key);
        }
      }
      const sortedEnKeys = Array.from(enMap.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      finalEnCount = sortedEnKeys.length;
      enSectionBytes = new Uint8Array(finalEnCount * 16);
      const enDv = new DataView(enSectionBytes.buffer);
      for (let i = 0; i < finalEnCount; i++) {
        const rec = enMap.get(sortedEnKeys[i]);
        const off = i * 16;
        enDv.setUint32(off, rec.lOff, true);
        enDv.setUint32(off + 4, rec.dOff, true);
        enDv.setUint16(off + 8, rec.lLen, true);
        enDv.setUint16(off + 10, rec.dLen, true);
        enDv.setInt16(off + 12, rec.score, true);
        enDv.setUint16(off + 14, 0, true);
      }
    }

    // Prepare Assoc section bytes: merge base associations with edges
    // generated from the input lexicons, mirroring build_lokeypack.py
    // step 3.5 (split 2-6 char words at high-frequency prefixes).
    report(62, "正在生成联想索引…");
    let assocSectionBytes = null;
    let finalAssocCount = info.assocCount;
    const assocOnlySources =
      options && Array.isArray(options.assocOnlySources) ? options.assocOnlySources : [];
    const assocEdges = options && Array.isArray(options.assocEdges) ? options.assocEdges : [];
    const hasBaseWordAssoc = !!(options && options.baseWordAssociations);
    if (
      dedupCn.size === 0 &&
      assocOnlySources.length === 0 &&
      assocEdges.length === 0 &&
      !hasBaseWordAssoc
    ) {
      assocSectionBytes =
        info.assocCount > 0
          ? baseUint8.subarray(info.assocOff, info.assocOff + info.assocCount * 16)
          : new Uint8Array(0);
    } else {
      const hasSurrogate = (s) => {
        for (let i = 0; i < s.length; i++) {
          const c = s.charCodeAt(i);
          if (c >= 0xd800 && c <= 0xdfff) return true;
        }
        return false;
      };
      const cpLength = (s) => (hasSurrogate(s) ? Array.from(s).length : s.length);
      const compareUtf8Order = (a, b) => {
        let i = 0;
        let j = 0;
        while (i < a.length && j < b.length) {
          const ca = a.codePointAt(i);
          const cb = b.codePointAt(j);
          if (ca !== cb) return ca - cb;
          i += ca > 0xffff ? 2 : 1;
          j += cb > 0xffff ? 2 : 1;
        }
        return (a.length - i) - (b.length - j);
      };

      const assocMap = new Map(); // pref -> {kOff,kLen,baseCount,conts:Map cont->{vOff,vLen,score,fromBase}}
      for (let i = 0; i < info.assocCount; i++) {
        const aBase = info.assocOff + i * 16;
        const kOff = baseView.getUint32(aBase, true);
        const vOff = baseView.getUint32(aBase + 4, true);
        const kLen = baseView.getUint16(aBase + 8, true);
        const vLen = baseView.getUint16(aBase + 10, true);
        const sc = baseView.getInt16(aBase + 12, true);
        const pref = utf8Decoder.decode(baseUint8.subarray(oldPoolOff + kOff, oldPoolOff + kOff + kLen));
        const cont = utf8Decoder.decode(baseUint8.subarray(oldPoolOff + vOff, oldPoolOff + vOff + vLen));
        let rec = assocMap.get(pref);
        if (!rec) {
          rec = { kOff, kLen, baseCount: 0, conts: new Map() };
          assocMap.set(pref, rec);
        }
        const prevCont = rec.conts.get(cont);
        if (!prevCont || sc > prevCont.score) {
          rec.conts.set(cont, { vOff, vLen, score: sc, fromBase: true });
        }
      }
      for (const rec of assocMap.values()) {
        rec.baseCount = rec.conts.size;
      }

      const wordMaxW = new Map();
      for (const entry of dedupCn.values()) {
        if (entry.weight >= 15 && entry.weight > (wordMaxW.get(entry.surface) || 0)) {
          wordMaxW.set(entry.surface, entry.weight);
        }
      }
      const noisyDeVerbPrefixes = new Set([
        "跑", "走", "写", "看", "吃", "睡", "飞", "跳", "打", "做", "说", "唱", "游", "骑",
      ]);
      const prefixSet = new Set(assocMap.keys());
      const ranked = Array.from(wordMaxW.entries())
        .filter(([txt]) => {
          const n = cpLength(txt);
          return n >= 1 && n <= 3;
        })
        .sort((a, b) => b[1] - a[1]);
      // Steady association expansion: every known 1-3 char word may act
      // as an association prefix, not only the top 80k. The per-prefix
      // cap below stays at 12 (or baseCount for curated 14-cap prefixes),
      // so this widens coverage without inflating slots per prefix.
      for (let i = 0; i < ranked.length; i++) prefixSet.add(ranked[i][0]);

      const addAssocEdge = (pref, cont, sc) => {
        let rec = assocMap.get(pref);
        if (!rec) {
          const interned = internNewString(pref);
          rec = { kOff: interned.sOff, kLen: interned.sLen, baseCount: 0, conts: new Map() };
          assocMap.set(pref, rec);
        }
        const prevCont = rec.conts.get(cont);
        if (!prevCont) {
          const interned = internNewString(cont);
          rec.conts.set(cont, { vOff: interned.sOff, vLen: interned.sLen, score: sc, fromBase: false });
        } else if (sc > prevCont.score) {
          prevCont.score = sc;
        }
      };
      const splitAssocSurface = (txt, weight, scoreCap, allowIdiomSplit) => {
        if (weight < 15) return;
        const useChars = hasSurrogate(txt);
        const chars = useChars ? Array.from(txt) : null;
        const tlen = useChars ? chars.length : txt.length;
        if (tlen < 2 || tlen > 6) return;
        if (commonChars) {
          for (let i = 0; i < tlen; i++) {
            if (!commonChars.has(useChars ? chars[i] : txt[i])) return;
          }
        }
        const rawScore = Math.max(10, Math.min(2200, Math.round(Math.log10(weight + 1) * 320)));
        const sc = scoreCap ? Math.min(rawScore, scoreCap) : rawScore;
        for (const k of [1, 2, 3]) {
          if (k >= tlen) continue;
          const pref = useChars ? chars.slice(0, k).join("") : txt.slice(0, k);
          const isIdiomSplit = allowIdiomSplit && tlen === 4 && k === 2 && weight >= 180;
          if (!prefixSet.has(pref) && !isIdiomSplit) continue;
          const contLen = tlen - k;
          if (contLen < 1 || contLen > 3) continue;
          const cont = useChars ? chars.slice(k).join("") : txt.slice(k);
          if (!cont || cont === pref) continue;
          if (cont === "的" && noisyDeVerbPrefixes.has(pref)) continue;
          if (k === 1 && contLen === 1 && weight < 45) continue;
          if (contLen >= 2) {
            const cw = wordMaxW.get(cont);
            if (cw !== undefined && cw < 5) continue;
          }
          addAssocEdge(pref, cont, sc);
        }
      };

      for (const entry of dedupCn.values()) {
        splitAssocSurface(entry.surface, entry.weight, null, true);
      }

      // Strong association expansion: large lexicons may be supplied as
      // association-only sources. Their surfaces are split into
      // prefix -> continuation edges with a capped score, but they never
      // enter the pinyin trie or jianpin index. The cap keeps these weak
      // edges behind existing associations; they mostly fill empty slots.
      const cjkOnly = /^[\u3400-\u4DBF\u4E00-\u9FFF]+$/;
      for (const source of assocOnlySources) {
        if (!source || !Array.isArray(source.entries)) continue;
        const scoreCap = Math.round(Number(source.scoreCap));
        if (!Number.isFinite(scoreCap) || scoreCap < 120) continue;
        for (const entry of source.entries) {
          if (!entry || typeof entry.surface !== "string") continue;
          if (!cjkOnly.test(entry.surface)) continue;
          splitAssocSurface(entry.surface, Number(entry.weight) || 0, scoreCap, false);
        }
      }

      // Also split the base pack's own words. The official base assoc
      // table was capped during compilation; regenerating from base
      // surfaces recovers continuations for prefixes that only became
      // known after merging the extra lexicons. Candidate score is
      // mapped back to a pseudo-weight on a log scale.
      if (hasBaseWordAssoc) {
        const baseWordScore = new Map();
        for (let nodeId = 0; nodeId < info.nodeCount; nodeId++) {
          const nBase = info.nodeOff + nodeId * 16;
          const wCount = baseView.getUint16(nBase + 6, true);
          const firstWord = baseView.getUint32(nBase + 8, true);
          for (let i = 0; i < wCount; i++) {
            const wBase = info.wordOff + (firstWord + i) * 8;
            const sOff = baseView.getUint32(wBase, true);
            const sLen = baseView.getUint16(wBase + 4, true);
            const score = baseView.getInt16(wBase + 6, true);
            const surface = utf8Decoder.decode(
              baseUint8.subarray(oldPoolOff + sOff, oldPoolOff + sOff + sLen)
            );
            if (surface.length < 2 || surface.length > 6) continue;
            if (!cjkOnly.test(surface)) continue;
            if (score > (baseWordScore.get(surface) ?? -32768)) {
              baseWordScore.set(surface, score);
            }
          }
        }
        for (const [surface, score] of baseWordScore) {
          const pseudoWeight = Math.pow(
            10,
            ((score + 3600) / 1800) * Math.log10(5000 / 20) + Math.log10(20)
          );
          splitAssocSurface(surface, pseudoWeight, null, false);
        }
      }

      // Optional association-only edges (e.g. conversational bigrams from
      // the repository data files). These never enter the pinyin trie or
      // jianpin index; they only add prefix -> continuation rows.
      for (const edge of assocEdges) {
        if (!edge) continue;
        const pref = edge.prefix;
        const cont = edge.continuation;
        const score = Math.round(Number(edge.score));
        if (typeof pref !== "string" || typeof cont !== "string") continue;
        const prefLen = cpLength(pref);
        const contLen = cpLength(cont);
        if (prefLen < 1 || prefLen > 4) continue;
        if (contLen < 1 || contLen > 4 || cont === pref) continue;
        if (!Number.isFinite(score) || score < 120) continue;
        if (edge.requireKnownPrefix && !prefixSet.has(pref)) continue;
        addAssocEdge(pref, cont, Math.min(3200, score));
      }

      const sortedPrefs = Array.from(assocMap.keys()).sort(compareUtf8Order);
      const assocChunks = [];
      let totalAssoc = 0;
      for (const pref of sortedPrefs) {
        const rec = assocMap.get(pref);
        const isSpecial = "!:=~@$#".includes(pref[0]);
        const cap = Math.max(isSpecial ? 14 : 12, rec.baseCount || 0);
        let items = Array.from(rec.conts.values());
        if (!isSpecial) items = items.filter((it) => it.fromBase || it.score >= 120);
        items.sort((a, b) => b.score - a.score);
        items = items.slice(0, cap);
        if (items.length === 0) continue;
        const chunk = new Uint8Array(items.length * 16);
        const dv = new DataView(chunk.buffer);
        for (let j = 0; j < items.length; j++) {
          const off = j * 16;
          dv.setUint32(off, rec.kOff, true);
          dv.setUint32(off + 4, items[j].vOff, true);
          dv.setUint16(off + 8, rec.kLen, true);
          dv.setUint16(off + 10, items[j].vLen, true);
          dv.setInt16(off + 12, items[j].score, true);
          dv.setUint16(off + 14, j, true);
        }
        assocChunks.push(chunk);
        totalAssoc += items.length;
      }
      finalAssocCount = totalAssoc;
      assocSectionBytes = new Uint8Array(finalAssocCount * 16);
      let assocCursor = 0;
      for (const chunk of assocChunks) {
        assocSectionBytes.set(chunk, assocCursor);
        assocCursor += chunk.byteLength;
      }
    }

    // Assemble complete new string pool so Jianpin surface byte-dedup can inspect any `sOff`
    const newPoolSize = oldPoolSize + appendedByteLen;
    const newPoolBytes = new Uint8Array(newPoolSize);
    newPoolBytes.set(baseUint8.subarray(oldPoolOff, oldPoolOff + oldPoolSize), 0);
    let poolWriteCursor = oldPoolSize;
    for (let i = 0; i < appendedChunks.length; i++) {
      newPoolBytes.set(appendedChunks[i], poolWriteCursor);
      poolWriteCursor += appendedChunks[i].byteLength;
    }

    // Prepare Jianpin section bytes (`jpSectionBytes`)
    let jpSectionBytes = null;
    let finalJpCount = info.jpCount;
    const guardBaseJianpinTop = !!(
      options &&
      (options.guardBaseJianpinTop !== undefined
        ? options.guardBaseJianpinTop
        : options.guardBaseTopWords)
    );
    const baseJpGuardThreshold =
      options && Number.isFinite(options.baseJpGuardThreshold)
        ? Math.round(options.baseJpGuardThreshold)
        : -3000;
    const baseJpGuardMargin =
      options && Number.isFinite(options.baseJpGuardMargin)
        ? Math.round(options.baseJpGuardMargin)
        : 100;
    let newJianpinGuarded = 0;

    if (newJianpinByKey.size === 0) {
      jpSectionBytes = baseUint8.subarray(info.jpOff, info.jpOff + info.jpCount * 16);
    } else {
      const sortedNewKeys = Array.from(newJianpinByKey.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const outJpChunks = [];
      let totalJpRecs = 0;

      let oldIdx = 0;
      const oldJpCount = info.jpCount;
      const oldJpOff = info.jpOff;
      let newKeyIdx = 0;

      function emitMergedBucket(codeBE, existingSliceStart, existingSliceEnd, addedItems) {
        const combined = [];
        let baseJpTopScore = null;
        for (let j = existingSliceStart; j < existingSliceEnd; j++) {
          const rOff = oldJpOff + j * 16;
          const bScore = baseView.getInt16(rOff + 14, true);
          if (baseJpTopScore === null || bScore > baseJpTopScore) baseJpTopScore = bScore;
          combined.push({
            sOff: baseView.getUint32(rOff + 8, true),
            sLen: baseView.getUint16(rOff + 12, true),
            score: bScore,
          });
        }
        for (let j = 0; j < addedItems.length; j++) {
          const item = addedItems[j];
          // Read the word item's final score so base-order adjustment
          // applies to the jianpin index too, then apply any decoupled
          // source jianpin score cap (e.g. GSEG4 collocations).
          const rawScore = item.wordItem ? item.wordItem.score : item.score;
          let jpScore = Number.isFinite(item.jpCap) ? Math.min(rawScore, item.jpCap) : rawScore;
          // Cross-syllable jianpin Top-1 guardrail: newly added external words
          // and boosted non-top base words from a different syllable node must
          // not hijack high-frequency base jianpin Top-1 candidates
          // (e.g. rmj: 入门级, blt: 柏拉图, ysjs: 意思就是).
          const baseSc =
            item.wordItem && item.wordItem.baseScore !== null && item.wordItem.baseScore !== undefined
              ? item.wordItem.baseScore
              : null;
          const canGuard =
            guardBaseJianpinTop &&
            baseJpTopScore !== null &&
            baseJpTopScore >= baseJpGuardThreshold &&
            (!item.wordItem || !item.wordItem.isCustomPriority) &&
            (baseSc === null || baseSc < baseJpTopScore);
          if (canGuard) {
            let guardedJp = Math.max(-15000, baseJpTopScore - baseJpGuardMargin);
            if (baseSc !== null) {
              guardedJp = Math.min(baseJpTopScore - 1, Math.max(baseSc, guardedJp));
            }
            if (jpScore > guardedJp) {
              jpScore = guardedJp;
              newJianpinGuarded++;
            }
          }
          combined.push({
            sOff: item.sOff,
            sLen: item.sLen,
            score: jpScore,
          });
        }
        if (jianpinOverrideScores.size > 0) {
          let acronym = "";
          for (let b = 7; b >= 0; b--) {
            const byte = Number((codeBE >> BigInt(b * 8)) & 0xffn);
            if (byte === 0) break;
            acronym += String.fromCharCode(byte);
          }
          for (const cand of combined) {
            const surface = utf8Decoder.decode(
              newPoolBytes.subarray(cand.sOff, cand.sOff + cand.sLen)
            );
            const forced = jianpinOverrideScores.get(acronym + "\x00" + surface);
            if (forced !== undefined) cand.score = forced;
          }
        }
        combined.sort((a, b) => b.score - a.score);
        const isTwoLetter = ((codeBE >> 40n) & 0xffn) === 0n;
        const cap = isTwoLetter ? 16 : 8;
        const kept = [];
        for (let j = 0; j < combined.length; j++) {
          const cand = combined[j];
          let dup = false;
          for (let m = 0; m < kept.length; m++) {
            if (
              cand.sOff === kept[m].sOff ||
              bytesEqual(newPoolBytes, cand.sOff, cand.sLen, newPoolBytes, kept[m].sOff, kept[m].sLen)
            ) {
              dup = true;
              break;
            }
          }
          if (dup) continue;
          kept.push(cand);
          if (kept.length >= cap) break;
        }
        const chunk = new Uint8Array(kept.length * 16);
        const dv = new DataView(chunk.buffer);
        for (let j = 0; j < kept.length; j++) {
          const off = j * 16;
          dv.setBigUint64(off, codeBE, false);
          dv.setUint32(off + 8, kept[j].sOff, true);
          dv.setUint16(off + 12, kept[j].sLen, true);
          dv.setInt16(off + 14, kept[j].score, true);
        }
        outJpChunks.push(chunk);
        totalJpRecs += kept.length;
      }

      while (oldIdx < oldJpCount || newKeyIdx < sortedNewKeys.length) {
        if (newKeyIdx >= sortedNewKeys.length) {
          // Copy remaining untouched old Jianpin records in one contiguous slice!
          const remSlice = baseUint8.subarray(oldJpOff + oldIdx * 16, oldJpOff + oldJpCount * 16);
          outJpChunks.push(remSlice);
          totalJpRecs += oldJpCount - oldIdx;
          break;
        }
        if (oldIdx >= oldJpCount) {
          const newKey = sortedNewKeys[newKeyIdx++];
          emitMergedBucket(newKey, 0, 0, newJianpinByKey.get(newKey));
          continue;
        }

        const curOldKey = baseView.getBigUint64(oldJpOff + oldIdx * 16, false);
        const nextNewKey = sortedNewKeys[newKeyIdx];

        if (curOldKey < nextNewKey) {
          // Scan contiguous untouched old records strictly `< nextNewKey` and copy as a single slice!
          const copyStart = oldIdx;
          oldIdx++;
          while (oldIdx < oldJpCount && baseView.getBigUint64(oldJpOff + oldIdx * 16, false) < nextNewKey) {
            oldIdx++;
          }
          outJpChunks.push(baseUint8.subarray(oldJpOff + copyStart * 16, oldJpOff + oldIdx * 16));
          totalJpRecs += oldIdx - copyStart;
        } else if (curOldKey > nextNewKey) {
          newKeyIdx++;
          emitMergedBucket(nextNewKey, 0, 0, newJianpinByKey.get(nextNewKey));
        } else {
          // Keys match: find end of `curOldKey` run in `oldJp`
          const bucketStart = oldIdx;
          oldIdx++;
          while (oldIdx < oldJpCount && baseView.getBigUint64(oldJpOff + oldIdx * 16, false) === curOldKey) {
            oldIdx++;
          }
          newKeyIdx++;
          emitMergedBucket(curOldKey, bucketStart, oldIdx, newJianpinByKey.get(curOldKey));
        }
      }

      finalJpCount = totalJpRecs;
      jpSectionBytes = new Uint8Array(finalJpCount * 16);
      let jpCursor = 0;
      for (let i = 0; i < outJpChunks.length; i++) {
        jpSectionBytes.set(outJpChunks[i], jpCursor);
        jpCursor += outJpChunks[i].byteLength;
      }
    }

    // Compute exact section offsets (matching `build_lokeypack.py` 8-byte aligned layout)
    report(74, "正在序列化二进制镜像与模型段…");
    const sylByteLen = (info.sylCount + 1) * 16;
    const newSylOff = 72;
    const newNodeOff = align8(newSylOff + sylByteLen);
    const newEdgeOff = align8(newNodeOff + flatCount * 16);
    const newWordOff = align8(newEdgeOff + totalEdges * 8);
    const newJpOff = align8(newWordOff + totalWords * 8);
    const newEnOff = align8(newJpOff + finalJpCount * 16);
    const newAssocOff = align8(newEnOff + finalEnCount * 16);
    const newPoolOff = align8(newAssocOff + finalAssocCount * 16);
    const newTailOff = align8(newPoolOff + newPoolSize);

    const tailByteLen = info.byteLength - info.tailOff;
    const newTotalLen = newTailOff + tailByteLen;
    const delta = newTailOff - info.tailOff;

    const out = new Uint8Array(newTotalLen);
    const outView = new DataView(out.buffer);

    // 1. Syllables (copied verbatim)
    out.set(baseUint8.subarray(info.sylOff, info.sylOff + sylByteLen), newSylOff);

    // 2. Nodes, Edges, Words in `flatIdx` order (`0 ..< flatCount`)
    const sylInitByte = new Uint8Array(info.sylCount + 1);
    for (let sid = 1; sid <= info.sylCount; sid++) {
      sylInitByte[sid] = info.idToSyl[sid].charCodeAt(0);
    }

    let edgeCursor = 0;
    let wordCursor = 0;

    for (let flatIdx = 0; flatIdx < flatCount; flatIdx++) {
      const vNodeId = flatToVirtual[flatIdx];
      const firstEdge = edgeCursor;
      let eCount = 0;

      const dEdges = dirtyEdges.get(vNodeId);
      if (dEdges) {
        const sortedSids = Array.from(dEdges.keys()).sort((a, b) => a - b);
        eCount = sortedSids.length;
        for (let i = 0; i < eCount; i++) {
          const sid = sortedSids[i];
          const childFlat = virtualToFlat[dEdges.get(sid)];
          const ePos = newEdgeOff + edgeCursor * 8;
          outView.setUint16(ePos, sid, true);
          out[ePos + 2] = sylInitByte[sid];
          out[ePos + 3] = 0;
          outView.setUint32(ePos + 4, childFlat, true);
          edgeCursor++;
        }
      } else if (vNodeId < oldNodeCount) {
        const oldNBase = oldNodeOff + vNodeId * 16;
        const oldFirstEdge = baseView.getUint32(oldNBase, true);
        eCount = baseView.getUint16(oldNBase + 4, true);
        for (let i = 0; i < eCount; i++) {
          const oldEPos = oldEdgeOff + (oldFirstEdge + i) * 8;
          const sid = baseView.getUint16(oldEPos, true);
          const childOld = baseView.getUint32(oldEPos + 4, true);
          const ePos = newEdgeOff + edgeCursor * 8;
          outView.setUint16(ePos, sid, true);
          out[ePos + 2] = baseUint8[oldEPos + 2];
          out[ePos + 3] = 0;
          outView.setUint32(ePos + 4, virtualToFlat[childOld], true);
          edgeCursor++;
        }
      }

      const firstWord = wordCursor;
      let wCount = 0;
      const dWords = dirtyWords.get(vNodeId);
      if (dWords) {
        wCount = dWords.length;
        for (let i = 0; i < wCount; i++) {
          const wPos = newWordOff + wordCursor * 8;
          outView.setUint32(wPos, dWords[i].sOff, true);
          outView.setUint16(wPos + 4, dWords[i].sLen, true);
          outView.setInt16(wPos + 6, dWords[i].score, true);
          wordCursor++;
        }
      } else if (vNodeId < oldNodeCount) {
        const oldNBase = oldNodeOff + vNodeId * 16;
        wCount = baseView.getUint16(oldNBase + 6, true);
        const oldFirstWord = baseView.getUint32(oldNBase + 8, true);
        if (wCount > 0) {
          out.set(
            baseUint8.subarray(oldWordOff + oldFirstWord * 8, oldWordOff + (oldFirstWord + wCount) * 8),
            newWordOff + wordCursor * 8
          );
          wordCursor += wCount;
        }
      }

      const nPos = newNodeOff + flatIdx * 16;
      outView.setUint32(nPos, firstEdge, true);
      outView.setUint16(nPos + 4, eCount, true);
      outView.setUint16(nPos + 6, wCount, true);
      outView.setUint32(nPos + 8, firstWord, true);
      outView.setInt16(nPos + 12, flatMaxSubtree[flatIdx], true);
      outView.setUint16(nPos + 14, flatDepth[flatIdx], true);
    }

    // 3. Jianpin, English, Assoc, String Pool
    out.set(jpSectionBytes, newJpOff);
    out.set(enSectionBytes, newEnOff);
    out.set(assocSectionBytes, newAssocOff);
    out.set(newPoolBytes, newPoolOff);

    // 4. Write 72-byte pack header (`<18I`)
    const hdrFields = [
      MAGIC_PACK,
      2,
      info.sylCount,
      newSylOff,
      flatCount,
      newNodeOff,
      totalEdges,
      newEdgeOff,
      totalWords,
      newWordOff,
      finalJpCount,
      newJpOff,
      finalEnCount,
      newEnOff,
      newPoolSize,
      newPoolOff,
      finalAssocCount,
      newAssocOff,
    ];
    for (let i = 0; i < 18; i++) {
      outView.setUint32(i * 4, hdrFields[i], true);
    }

    // 5. Copy entire tail (`[oldTailOff .. EOF)`) verbatim & relocate file-level offsets by `+ delta`
    out.set(baseUint8.subarray(info.tailOff), newTailOff);

    if (delta !== 0) {
      outView.setUint32(newTailOff + 12, baseView.getUint32(info.tailOff + 12, true) + delta, true);
      outView.setUint32(newTailOff + 16, baseView.getUint32(info.tailOff + 16, true) + delta, true);
      outView.setUint32(newTailOff + 24, baseView.getUint32(info.tailOff + 24, true) + delta, true);
      outView.setUint32(newTailOff + 28, baseView.getUint32(info.tailOff + 28, true) + delta, true);

      const newFooterOff = newTotalLen - 16;
      if (info.hasExt) {
        const newExtOff = newFooterOff - 32;
        if (info.seg1Len > 0) outView.setUint32(newExtOff + 8, info.seg1Off + delta, true);
        if (info.seg2Len > 0) outView.setUint32(newExtOff + 16, info.seg2Off + delta, true);
        if (info.seg3Len > 0) outView.setUint32(newExtOff + 24, info.seg3Off + delta, true);
      }
      if (info.hasGram && info.gramLen > 0) {
        const newTrailerLimit = info.hasExt ? newFooterOff - 32 : newFooterOff;
        const newGdirOff = newTrailerLimit - 16;
        outView.setUint32(newGdirOff + 8, info.gramOff + delta, true);
      }
      outView.setUint32(newFooterOff + 8, newTailOff, true);
    }

    report(90, "正在计算整包 SHA-256 完整性签名…");
    const sha256 = await sha256Hex(out);
    report(100, "生成完成");

    return {
      bytes: out,
      sha256,
      stats: {
        baseWords: info.wordCount,
        finalWords: totalWords,
        addedNewWords,
        updatedExistingWords,
        unchangedExistingWords,
        baseJianpin: info.jpCount,
        finalJianpin: finalJpCount,
        baseEnglish: info.enCount,
        finalEnglish: finalEnCount,
        addedEnWords,
        assocCount: finalAssocCount,
        baseAssocCount: info.assocCount,
        demotedRareSingleChars,
        orderPreservedAdjusted,
        newWordsGuarded,
        newJianpinGuarded,
        lowWeightLongDropped,
        demotedWordsRecovered,
        singleCharSyllablesReordered,
        twoCharSyllablesReordered,
        scoreOverridesApplied,
        scoreOverridesMissed,
        englishBoostApplied,
        englishBoostMissed,
        hasGrammar: info.hasGram,
        gramBytes: info.gramLen,
        gramContexts: info.gramContextCount,
        gramEdges: info.gramEdgeCount,
        rawInputEntries,
        uniqueCustomCn: dedupCn.size,
        uniqueCustomEn: dedupEn.size,
        byteLength: newTotalLen,
      },
    };
  }

  return {
    WEIGHT_PRESETS,
    decodeTextAuto,
    normalizeSingleSyllable,
    splitAndNormalizeSyllables,
    validateChineseSurface,
    inspectBasePack,
    createBasePackRomanizer,
    parseScelBuffer,
    parseBdictBuffer,
    parseTextDictionary,
    repackLokeypack,
    sha256Hex,
  };
});
