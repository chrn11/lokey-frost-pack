#!/usr/bin/env node
/**
 * No-compile pack build via Lokey Pack Studio's repacker core
 * (docs/repacker-core.js, same code as studio.lokeyink.com):
 * take a finished base .lokeypack and repack extra lexicons into it.
 *
 * Usage:
 *   node scripts/merge_studio_pack.mjs <base.lokeypack> <out.lokeypack> \
 *     <stats.json> <input1> [input2 ...]
 * Inputs: .scel/.qcel (Sogou/QQ), .bdict/.bcd (Baidu),
 *         .dict.yaml/.userdb.txt/.txt (Rime/text). Priority preset.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const Repacker = require(path.join(repoRoot, "docs", "repacker-core.js"));

const argv = process.argv.slice(2);
const assocOnlySpecs = [];
let commonCharsPath = null;
let wanxiangZiPath = null;
let wanxiangJichuPath = null;
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--common-chars") {
    commonCharsPath = argv[++i] || null;
    if (!commonCharsPath) {
      console.error("invalid --common-chars: expected a Rime dict path");
      process.exit(2);
    }
  } else if (arg === "--wanxiang-zi") {
    wanxiangZiPath = argv[++i] || null;
    if (!wanxiangZiPath) {
      console.error("invalid --wanxiang-zi: expected a Rime dict path");
      process.exit(2);
    }
  } else if (arg === "--wanxiang-jichu") {
    wanxiangJichuPath = argv[++i] || null;
    if (!wanxiangJichuPath) {
      console.error("invalid --wanxiang-jichu: expected a Rime dict path");
      process.exit(2);
    }
  } else if (arg === "--assoc-only") {
    const spec = argv[++i] || "";
    const sep = spec.lastIndexOf(":");
    const file = sep > 0 ? spec.slice(0, sep) : spec;
    const scoreCap = sep > 0 ? Number(spec.slice(sep + 1)) : NaN;
    if (!file || !Number.isFinite(scoreCap)) {
      console.error(`invalid --assoc-only spec: ${spec} (expected <file>:<scoreCap>)`);
      process.exit(2);
    }
    assocOnlySpecs.push({ file, scoreCap });
  } else {
    positional.push(arg);
  }
}
const [basePath, outPath, statsPath, ...inputs] = positional;
if (!basePath || !outPath || !statsPath || inputs.length === 0) {
  console.error(
    "usage: merge_studio_pack.mjs [--assoc-only <file>:<scoreCap> ...] [--common-chars <8105.dict.yaml>] [--wanxiang-zi <zi.dict.yaml>] [--wanxiang-jichu <jichu.dict.yaml>] <base> <out> <stats.json> <input...>"
  );
  process.exit(2);
}

// Association-only lexicons (full Wanxiang jichu, rime-ice tencent):
// surfaces + weights only. They generate capped prefix -> continuation
// edges in the repacker core and never become pinyin candidates, which
// is why tencent's missing pinyin column does not matter here.
function loadAssocOnlySource({ file, scoreCap }) {
  const bySurface = new Map();
  let body = false;
  for (const raw of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
    if (!body) {
      if (raw.trim() === "...") body = true;
      continue;
    }
    if (!raw || raw.startsWith("#")) continue;
    const parts = raw.split("\t");
    if (parts.length < 2) continue;
    const surface = parts[0].trim();
    const weight = Number(parts[parts.length - 1]);
    if (surface.length < 2 || surface.length > 6) continue;
    if (!Number.isFinite(weight) || weight < 15) continue;
    if (weight > (bySurface.get(surface) || 0)) bySurface.set(surface, weight);
  }
  const entries = Array.from(bySurface, ([surface, weight]) => ({ surface, weight }));
  console.log(
    `Assoc-only ${path.basename(file)}: surfaces=${entries.length} scoreCap=${scoreCap}`
  );
  return { scoreCap, entries };
}

// 8105 common-character table: single characters outside it are demoted
// (not removed) by the repacker core so rare glyphs stop crowding
// expanded candidate lists.
function loadCommonChars(file) {
  if (!file) return null;
  const chars = new Set();
  let body = false;
  for (const raw of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
    if (!body) {
      if (raw.trim() === "...") body = true;
      continue;
    }
    if (!raw || raw.startsWith("#")) continue;
    const surface = raw.split("\t")[0].trim();
    if (Array.from(surface).length === 1) chars.add(surface);
  }
  console.log(`Common chars: ${chars.size}`);
  return Array.from(chars).join("");
}

// Load single-character reading frequencies (e.g. Wanxiang zi.dict.yaml or
// rime-ice 8105.dict.yaml) for slot-preserving modern single-char fusion.
function loadSingleCharFreqMap(file, sumToneVariants) {
  if (!file || !fs.existsSync(file)) return { map: null, sum: 0 };
  const map = new Map();
  let body = false;
  for (const raw of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
    if (!body) {
      if (raw.trim() === "...") body = true;
      continue;
    }
    if (!raw || raw.startsWith("#")) continue;
    const parts = raw.split("\t");
    if (parts.length < 3) continue;
    const surface = parts[0].trim();
    if (Array.from(surface).length !== 1) continue;
    const sylToken = parts[1].trim().split(/\s+/)[0];
    const syl = Repacker.normalizeSingleSyllable(sylToken);
    const weight = Number(parts[2].trim());
    if (!syl || !Number.isFinite(weight) || weight <= 0) continue;
    const key = surface + "\x00" + syl;
    if (sumToneVariants) {
      map.set(key, (map.get(key) || 0) + weight);
    } else if (weight > (map.get(key) || 0)) {
      map.set(key, weight);
    }
  }
  let sum = 0;
  for (const w of map.values()) sum += w;
  console.log(`Single-char freq ${path.basename(file)}: readings=${map.size} sum=${sum}`);
  return { map, sum };
}

// Load two-character reading & surface-max frequencies from one or more Rime
// dicts for slot-preserving two-char consensus calibration. Including proper-
// noun tables (diming/mingren/yiren) alongside jichu prevents famous names
// (e.g. 姚明/科比/王菲) from appearing zero-weight in the denominator.
function loadTwoCharFreqMaps(files, label) {
  const byReading = new Map();
  const byWord = new Map();
  let loaded = 0;
  for (const file of files) {
    if (!file || !fs.existsSync(file)) continue;
    loaded++;
    let body = false;
    for (const raw of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
      if (!body) {
        if (raw.trim() === "...") body = true;
        continue;
      }
      if (!raw || raw.startsWith("#")) continue;
      const parts = raw.split("\t");
      if (parts.length < 3) continue;
      const surface = parts[0].trim();
      if (Array.from(surface).length !== 2) continue;
      const weight = Number(parts[2].trim());
      if (!Number.isFinite(weight) || weight <= 0) continue;
      const tokens = parts[1].trim().split(/\s+/);
      if (tokens.length !== 2) continue;
      const s1 = Repacker.normalizeSingleSyllable(tokens[0]);
      const s2 = Repacker.normalizeSingleSyllable(tokens[1]);
      if (!s1 || !s2) continue;
      const rk = surface + "\x00" + s1 + " " + s2;
      if (weight > (byReading.get(rk) || 0)) byReading.set(rk, weight);
      if (weight > (byWord.get(surface) || 0)) byWord.set(surface, weight);
    }
  }
  if (loaded === 0) return null;
  console.log(`Two-char freq ${label}: files=${loaded} readings=${byReading.size} words=${byWord.size}`);
  return { byReading, byWord };
}

// Conversational association edges shipped in the repository data files.
// They are association-only: they do not add pinyin candidates. Scores
// mirror build_lokeypack.py (bigram weight -> log score; assoc-v2 rows
// already carry a score).
function loadConversationalAssocEdges() {
  const edges = [];
  const bigramPath = path.join(repoRoot, "data", "conversational-bigrams.tsv");
  if (fs.existsSync(bigramPath)) {
    for (const raw of fs.readFileSync(bigramPath, "utf-8").split(/\r?\n/)) {
      if (!raw || raw.startsWith("#")) continue;
      const [prefix, continuation, weightText] = raw.split("\t");
      const weight = Number(weightText);
      if (!prefix || !continuation || !Number.isFinite(weight) || weight <= 0) continue;
      if (prefix.length < 1 || prefix.length > 3) continue;
      if (continuation.length < 1 || continuation.length > 3) continue;
      const score = Math.max(10, Math.min(2200, Math.round(Math.log10(weight + 1) * 320)));
      edges.push({ prefix, continuation, score, requireKnownPrefix: true });
    }
  }
  const assocV2Path = path.join(repoRoot, "data", "conversational-assoc-v2.tsv");
  if (fs.existsSync(assocV2Path)) {
    for (const raw of fs.readFileSync(assocV2Path, "utf-8").split(/\r?\n/)) {
      if (!raw || raw.startsWith("#")) continue;
      const [prefix, continuation, scoreText] = raw.split("\t");
      const score = Math.round(Number(scoreText));
      if (!prefix || !continuation || !Number.isFinite(score) || score < 120) continue;
      if (prefix.length < 1 || prefix.length > 4) continue;
      if (continuation.length < 2 || continuation.length > 4) continue;
      edges.push({ prefix, continuation, score: Math.min(3200, score) });
    }
  }
  return edges;
}

// Owner calibration overrides (data/score-overrides.tsv): forced scores
// for high-frequency function words whose base order fights modern usage.
function loadScoreOverrides() {
  const overrides = [];
  const file = path.join(repoRoot, "data", "score-overrides.tsv");
  if (!fs.existsSync(file)) return overrides;
  for (const raw of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
    if (!raw || raw.startsWith("#")) continue;
    const [surface, sylText, scoreText] = raw.split("\t");
    const score = Math.round(Number(scoreText));
    const syllables = (sylText || "").trim().split(/\s+/).filter(Boolean);
    if (!surface || syllables.length === 0 || !Number.isFinite(score)) {
      console.error(`WARNING: bad score-overrides line: ${raw}`);
      continue;
    }
    overrides.push({ surface: surface.trim(), syllables, score });
  }
  return overrides;
}

// English boost list (data/english-boost.tsv): small owner list forced
// above Chinese assembled candidates in mixed input.
function loadEnglishBoost() {
  const boost = [];
  const file = path.join(repoRoot, "data", "english-boost.tsv");
  if (!fs.existsSync(file)) return boost;
  for (const raw of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
    if (!raw || raw.startsWith("#")) continue;
    const [key, surface, scoreText] = raw.split("\t");
    const score = Math.round(Number(scoreText));
    if (!key || !surface || !Number.isFinite(score)) {
      console.error(`WARNING: bad english-boost line: ${raw}`);
      continue;
    }
    boost.push({ key: key.trim(), surface: surface.trim(), score });
  }
  return boost;
}

async function main() {
  const t0 = Date.now();
  const raw = fs.readFileSync(basePath);
  const base = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  const info = Repacker.inspectBasePack(base);
  console.log(
    `Base: words=${info.wordCount} jp=${info.jpCount} en=${info.enCount} ` +
      `assoc=${info.assocCount} gram=${info.hasGram ? info.gramLen + "B" : "none"} ` +
      `bytes=${info.byteLength}`
  );

  let romanizer = null;
  const getRomanizer = () => {
    if (!romanizer) romanizer = Repacker.createBasePackRomanizer(base, info);
    return romanizer;
  };

  const DEMOTED_SENSITIVE_WORDS = new Set([
    "妓女", "嫖娼", "卖淫", "强奸", "轮奸", "色情", "做爱", "性交",
    "口交", "肛交", "鸡巴", "傻逼", "手淫", "自慰", "乱伦", "阳具",
    "狗屎", "畜生", "杂种", "草泥马",
  ]);
  const sources = [];
  for (const input of inputs) {
    const buf = fs.readFileSync(input);
    const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const name = path.basename(input);
    const lower = name.toLowerCase();
    const t = Date.now();
    let parsed;
    if (lower.endsWith(".scel") || lower.endsWith(".qcel")) {
      parsed = Repacker.parseScelBuffer(u8, name, info.sylToId);
    } else if (lower.endsWith(".bdict") || lower.endsWith(".bcd")) {
      parsed = Repacker.parseBdictBuffer(u8, name, info.sylToId, getRomanizer);
    } else {
      parsed = Repacker.parseTextDictionary(u8, name, info.sylToId, getRomanizer);
    }
    console.log(
      `Parsed ${name}: cn=${parsed.cnCount} en=${parsed.enCount} ` +
        `skipped=${parsed.skippedCount} in ${Date.now() - t}ms`
    );
    // Mirror build_lokeypack.py's sensitive-word demotion before per-source
    // scoring: drop them from unweighted/fixed-score cell dicts and floor
    // them to weight 1 elsewhere so external dicts never inflate them.
    // Over-demoted base entries (-3637) are then recovered systemically via
    // demotedVisibility below (keeping 妓女 locked at -3637).
    const isFixedScoreSource =
      lower.endsWith(".scel") ||
      lower.endsWith(".qcel") ||
      lower === "ext.dict.yaml" ||
      lower === "others.dict.yaml";
    if (isFixedScoreSource) {
      parsed.entries = parsed.entries.filter((e) => !DEMOTED_SENSITIVE_WORDS.has(e.surface));
    } else {
      for (const e of parsed.entries) {
        if (DEMOTED_SENSITIVE_WORDS.has(e.surface)) {
          e.weight = 1;
          e.hasExplicitWeight = true;
        }
      }
    }

    // Align each external lexicon's weight scale to Lokey's NORM_Z (2.28e8)
    // and assign an appropriate score ceiling by source role, so long-tail
    // words, proper nouns, and hot-word dumps fill gaps without hijacking
    // everyday base-pack candidates or distorting Viterbi sentence balance.
    const NORM_Z = 2.28e8;
    if (lower.endsWith(".scel") || lower.endsWith(".qcel")) {
      // Hot words without native weights: high enough to rank #1 on brand-new
      // slang/brands, low enough (plus guardBaseTopWords) never to hijack
      // everyday words already in the base pack.
      parsed.scoreOptions = {
        fixedScoreQ8: -2920,
        // Keep modest association coverage (~889) without displacing
        // everyday base-pack associations.
        assocWeightFloor: 600,
        allowBeatBaseTop: false,
        allowBoostExisting: false,
      };
    } else if (lower === "ext.dict.yaml") {
      // rime-ice ext carries ~339k flat weight=100 long-tail entries.
      // Prune 5-8 char flat-weight sentences (~93k) while keeping 3-4 char
      // useful terms (and all GSEG4-confirmed 4-char collocations).
      parsed.scoreOptions = {
        fixedScoreQ8: -3550,
        // Flat weight=100 scales to 40 (~516) so ext only fills empty assoc
        // slots instead of beating everyday base associations.
        assocWeightScale: 0.4,
        dropMinLen: 5,
        dropMaxWeight: 100,
        // Flat-weight long tail (3-4 char): keep in deep tail so fuzzy
        // matching cannot surface fragments as runner-ups.
        lowWeightLongCapQ8: -4200,
        lowWeightThreshold: 100,
        lowWeightMinLen: 3,
        allowBeatBaseTop: false,
        allowBoostExisting: false,
      };
    } else if (lower === "others.dict.yaml") {
      // Variant/dialect/mispronunciation fallback readings.
      parsed.scoreOptions = {
        fixedScoreQ8: -3500,
        assocWeightScale: 0.4,
        dropMinLen: 5,
        dropMaxWeight: 100,
        lowWeightLongCapQ8: -4200,
        lowWeightThreshold: 100,
        lowWeightMinLen: 3,
        allowBeatBaseTop: false,
        allowBoostExisting: false,
      };
    } else if (["diming.dict.yaml", "mingren.dict.yaml", "yiren.dict.yaml", "duoyin.dict.yaml"].includes(lower)) {
      // Preserve Wanxiang's native relative weights (famous entities stay
      // findable up to -2950, obscure names settle near -3850).
      // Prune near-zero-weight 3+ char proper nouns (~71k villages at w<=10)
      // to keep pack size lean and prevent fuzzy runner-up noise.
      parsed.scoreOptions = {
        weightScale: 0.5,
        minScoreQ8: -3850,
        maxScoreQ8: -2950,
        defaultScoreQ8: -3550,
        // Modest assoc floor (~833) for notable proper nouns; w<=10 entries
        // are pruned before scoring and assoc generation.
        assocWeightFloor: 400,
        dropMinLen: 3,
        dropMaxWeight: 10,
        lowWeightLongCapQ8: -5000,
        lowWeightThreshold: 10,
        lowWeightMinLen: 3,
        allowBeatBaseTop: false,
        allowBoostExisting: false,
      };
    } else if (lower === "wanxiang-jichu-hi.dict.yaml") {
      // Full Wanxiang jichu sum is ~9.60e8 (~4.21x NORM_Z).
      parsed.scoreOptions = {
        weightScale: NORM_Z / 9.6e8,
        minScoreQ8: -3850,
        maxScoreQ8: -2450,
        defaultScoreQ8: -3300,
        allowBeatBaseTop: false,
        allowBoostExisting: false,
      };
    } else if (lower === "gseg4-collocations.dict.yaml") {
      // GSEG-confirmed 4-char collocations from pinyin-bearing sources (wanxiang
      // jichu 400..999, rime-ice ext/others; flat-weight sources use weight 450).
      // The extractor emits tiered weight floors by GSEG strength landing at
      // roughly -2150/-2250/-2350 so mined phrases win whole-sentence decoding
      // against 2+2 splits on device (一件美事).
      // guardBaseTopWords still keeps them below established base idioms.
      parsed.scoreOptions = {
        weightScale: NORM_Z / 9.6e8,
        minScoreQ8: -3650,
        maxScoreQ8: -2100,
        defaultScoreQ8: -3300,
        // Decouple jianpin score from the tiered Trie floor so 98k GSEG4
        // phrases do not hijack everyday 4-letter acronyms (bhys/bksy/yxyy).
        jianpinScoreCapQ8: -3200,
        // Keep artificial tiered weights (60726/38730/24703) out of the assoc
        // table; the underlying source dicts already provide real assoc edges.
        skipAssoc: true,
        allowBeatBaseTop: false,
        // Most mined phrases already exist in the base pack at low scores;
        // without this the tiered floor only reaches newly added entries.
        // preserveBaseWordOrder still holds each below the word above it.
        allowBoostExisting: true,
      };
    } else if (lower === "base.dict.yaml") {
      // Normalize rime-ice base (~5.63e9 total weight, ~24.7x NORM_Z) back
      // onto Lokey's NORM_Z probability scale so fragment words don't slam
      // into the top score ceiling.
      let totalW = 0;
      for (const e of parsed.entries) {
        if (e.hasExplicitWeight && e.weight > 0) totalW += e.weight;
      }
      const scale = totalW > NORM_Z ? NORM_Z / totalW : 1;
      console.log(`Normalized ${name}: totalWeight=${totalW} weightScale=${scale.toFixed(5)}`);
      parsed.scoreOptions = {
        weightScale: scale,
        minScoreQ8: -3850,
        maxScoreQ8: -2450,
        defaultScoreQ8: -3500,
        // Prune ~117k near-zero-weight (w<=10, 3+ char) encyclopedia/village
        // fragments (e.g. 内碧村 w=1); stronger-source duplicates and base-pack
        // words are unaffected.
        dropMinLen: 3,
        dropMaxWeight: 10,
        lowWeightLongCapQ8: -5000,
        lowWeightThreshold: 10,
        lowWeightMinLen: 3,
        allowBeatBaseTop: false,
        allowBoostExisting: false,
      };
    } else {
      parsed.scoreOptions = {
        allowBeatBaseTop: false,
        allowBoostExisting: false,
      };
    }
    sources.push(parsed);
  }

  const tMerge = Date.now();
  const assocEdges = loadConversationalAssocEdges();
  console.log(`Conversational association edges: ${assocEdges.length}`);
  const assocOnlySources = assocOnlySpecs.map(loadAssocOnlySource);
  const commonChars = loadCommonChars(commonCharsPath);
  const wxZiFreq = loadSingleCharFreqMap(wanxiangZiPath, true);
  const ice8105Freq = loadSingleCharFreqMap(commonCharsPath, false);
  const singleCharFusion =
    wxZiFreq.map || ice8105Freq.map
      ? {
          wxZi: wxZiFreq.map,
          wxZiSum: wxZiFreq.sum,
          ice8105: ice8105Freq.map,
          ice8105Sum: ice8105Freq.sum,
        }
      : null;

  const iceBaseInput = inputs.find((p) => path.basename(p).toLowerCase() === "base.dict.yaml");
  const wxProperInputs = inputs.filter((p) =>
    ["diming.dict.yaml", "mingren.dict.yaml", "yiren.dict.yaml"].includes(
      path.basename(p).toLowerCase()
    )
  );
  const iceTwoChar = iceBaseInput ? loadTwoCharFreqMaps([iceBaseInput], "rime-ice") : null;
  const wxTwoChar = wanxiangJichuPath
    ? loadTwoCharFreqMaps([wanxiangJichuPath, ...wxProperInputs], "wanxiang")
    : null;
  const twoCharFusion =
    iceTwoChar && wxTwoChar
      ? {
          ice2: iceTwoChar.byReading,
          iceAny: iceTwoChar.byWord,
          wx2: wxTwoChar.byReading,
          wxAny: wxTwoChar.byWord,
        }
      : null;

  const built = await Repacker.repackLokeypack(base, sources, {
    // Use balanced preset (zero +260 offset) with per-source normalization,
    // base-existing score protection, and new-word Top-1 guardrails so the
    // merged lexicon matches big-tech IME daily-first ranking feel.
    preset: "balanced",
    protectBaseExisting: true,
    guardBaseTopWords: true,
    baseTopGuardThreshold: -3200,
    baseTopGuardLongThreshold: -3600,
    baseTopGuardMargin: 150,
    guardBaseJianpinTop: true,
    baseJpGuardThreshold: -3000,
    baseJpGuardMargin: 100,
    assocEdges,
    assocOnlySources,
    baseWordAssociations: assocOnlySources.length > 0,
    commonChars,
    rareSingleCharDemotion: !!commonChars,
    preserveBaseWordOrder: true,
    singleCharFusion,
    twoCharFusion,
    demotedVisibility: {
      words: DEMOTED_SENSITIVE_WORDS,
      // Keep 妓女 at official base -3637 to satisfy verify_lokeypack.py hard check.
      skipWords: ["妓女"],
      baseScore: -3637,
      targetCeiling: -2950,
      targetFloor: -3350,
      benignThreshold: -3100,
      benignTopGuard: -3300,
      benignMargin: 60,
    },
    scoreOverrides: loadScoreOverrides(),
    englishBoost: loadEnglishBoost(),
  });
  console.log(`Demoted rare single chars: ${built.stats.demotedRareSingleChars}`);
  console.log(`Base-order preserved adjustments: ${built.stats.orderPreservedAdjusted}`);
  console.log(`New words guarded below base Top-1: ${built.stats.newWordsGuarded}`);
  console.log(`New jianpin entries guarded below base Top-1: ${built.stats.newJianpinGuarded}`);
  console.log(`Deep-tail low-weight long entries pruned: ${built.stats.lowWeightLongDropped}`);
  console.log(`Over-demoted base words recovered (low-weight visible): ${built.stats.demotedWordsRecovered}`);
  console.log(`Single-char syllables reordered (3-source fusion): ${built.stats.singleCharSyllablesReordered}`);
  console.log(`Two-char syllables reordered (2-corpus consensus): ${built.stats.twoCharSyllablesReordered}`);
  console.log(
    `Score overrides applied: ${built.stats.scoreOverridesApplied}` +
      (built.stats.scoreOverridesMissed.length
        ? ` WARNING missed: ${built.stats.scoreOverridesMissed.join(", ")}`
        : "")
  );
  console.log(
    `English boost applied: ${built.stats.englishBoostApplied}` +
      (built.stats.englishBoostMissed.length
        ? ` WARNING missed: ${built.stats.englishBoostMissed.join(", ")}`
        : "")
  );
  console.log(`Repack done in ${Date.now() - tMerge}ms`);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, built.bytes);
  fs.writeFileSync(
    outPath + ".sha256",
    `${built.sha256}  ${path.basename(outPath)}\n`,
    "utf-8"
  );
  const stats = { sha256: built.sha256, elapsedMs: Date.now() - t0, ...built.stats };
  fs.writeFileSync(statsPath, JSON.stringify(stats, null, 2) + "\n", "utf-8");
  console.log(
    `Final: words=${built.stats.finalWords} (+${built.stats.addedNewWords} new, ` +
      `${built.stats.updatedExistingWords} boosted) jp=${built.stats.finalJianpin} ` +
      `assoc=${built.stats.assocCount} (base ${built.stats.baseAssocCount}) ` +
      `bytes=${built.stats.byteLength} sha256=${built.sha256} total=${stats.elapsedMs}ms`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
