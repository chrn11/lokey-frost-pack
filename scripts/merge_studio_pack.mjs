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
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--common-chars") {
    commonCharsPath = argv[++i] || null;
    if (!commonCharsPath) {
      console.error("invalid --common-chars: expected a Rime dict path");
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
    "usage: merge_studio_pack.mjs [--assoc-only <file>:<scoreCap> ...] [--common-chars <8105.dict.yaml>] <base> <out> <stats.json> <input...>"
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

// Personal association edges maintained by the pack owner. These cover
// phrases the user types often that no upstream corpus contains as a
// whole (so word-splitting can never generate them).
function loadCustomAssocEdges() {
  const edges = [];
  const customPath = path.join(repoRoot, "data", "custom-assoc.tsv");
  if (!fs.existsSync(customPath)) return edges;
  for (const raw of fs.readFileSync(customPath, "utf-8").split(/\r?\n/)) {
    if (!raw || raw.startsWith("#")) continue;
    const [prefix, continuation, scoreText] = raw.split("\t");
    const score = Math.round(Number(scoreText));
    if (!prefix || !continuation || !Number.isFinite(score) || score < 120) continue;
    if (Array.from(prefix).length > 4 || Array.from(continuation).length > 4) continue;
    edges.push({ prefix, continuation, score: Math.min(3200, score) });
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
    // Sogou/QQ cell dicts carry no explicit weight, so their entries would
    // all land on the preset default score. Give hot words a real weight
    // (5000 -> score about -2125 under priority, near the -2020 cap) so
    //流行词 rank near the front without beating top daily words.
    if (lower.endsWith(".scel") || lower.endsWith(".qcel")) {
      for (const e of parsed.entries) {
        e.weight = 5000;
        e.hasExplicitWeight = true;
      }
    }
    // Wanxiang specialized tables use a small weight scale (mostly <1000);
    // floor them at 1000 so place/person/artist names rank findably.
    if (["diming.dict.yaml", "mingren.dict.yaml", "yiren.dict.yaml", "duoyin.dict.yaml"].includes(lower)) {
      for (const e of parsed.entries) {
        e.weight = Math.max(e.weight || 0, 1000);
        e.hasExplicitWeight = true;
      }
    }
    // Mirror build_lokeypack.py's sensitive-word demotion: otherwise the
    // preset boosts e.g. 妓女 to the score cap and verify_lokeypack.py's
    // demotion check fails. Weight 10 keeps score below -3400 even under
    // the priority preset's +260 offset.
    const DEMOTED = new Set([
      "妓女", "嫖娼", "卖淫", "强奸", "轮奸", "色情", "做爱", "性交",
      "口交", "肛交", "鸡巴", "傻逼", "手淫", "自慰", "乱伦", "阳具",
      "狗屎", "畜生", "杂种", "草泥马",
    ]);
    for (const e of parsed.entries) {
      if (DEMOTED.has(e.surface)) {
        e.weight = 10;
        e.hasExplicitWeight = true;
      }
    }
    sources.push(parsed);
  }

  const tMerge = Date.now();
  // Priority preset: raises the score cap (-2020) so high-frequency daily
  // words from rime-ice base and Sogou hot words rank higher, while the
  // cap still keeps them below the base pack's top everyday words.
  const assocEdges = [...loadConversationalAssocEdges(), ...loadCustomAssocEdges()];
  console.log(`Conversational + custom association edges: ${assocEdges.length}`);
  const assocOnlySources = assocOnlySpecs.map(loadAssocOnlySource);
  const commonChars = loadCommonChars(commonCharsPath);
  const built = await Repacker.repackLokeypack(base, sources, {
    preset: "priority",
    assocEdges,
    assocOnlySources,
    baseWordAssociations: assocOnlySources.length > 0,
    commonChars,
    rareSingleCharDemotion: !!commonChars,
    // Keep the base pack's homophone ordering: preset-cap boosting must
    // not flatten a whole group to one tied score (wu bi -> 舞弊 first).
    preserveBaseWordOrder: true,
    scoreOverrides: loadScoreOverrides(),
    englishBoost: loadEnglishBoost(),
  });
  console.log(`Demoted rare single chars: ${built.stats.demotedRareSingleChars}`);
  console.log(`Base-order preserved adjustments: ${built.stats.orderPreservedAdjusted}`);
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
