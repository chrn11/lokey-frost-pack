#!/usr/bin/env node
/**
 * Merge Sogou 网络流行新词 (.scel) into the built .lokeypack using Lokey
 * Pack Studio's own repacker core (docs/repacker-core.js) — the same code
 * studio.lokeyink.com runs in the browser, here under Node in Actions.
 * Balanced preset, matching the studio default.
 *
 * Usage: node scripts/merge_studio_sogou.mjs <pack> <scel> <stats.json>
 * Fail-soft: an invalid/missing scel leaves the pack untouched (skipped=true).
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const Repacker = require(path.join(repoRoot, "docs", "repacker-core.js"));

const [packPath, scelPath, statsPath] = process.argv.slice(2);

function writeStats(obj) {
  if (statsPath) fs.writeFileSync(statsPath, JSON.stringify(obj) + "\n", "utf-8");
}

async function main() {
  const scelBuf = fs.existsSync(scelPath) ? fs.readFileSync(scelPath) : null;
  const isScel =
    scelBuf &&
    scelBuf.byteLength > 10000 &&
    scelBuf[0] === 0x40 &&
    scelBuf[1] === 0x15 &&
    scelBuf[5] === 0x43 &&
    scelBuf[6] === 0x53;
  if (!isScel) {
    console.log("::warning::Sogou scel download invalid; skipping studio merge");
    writeStats({ skipped: true });
    return;
  }

  const raw = fs.readFileSync(packPath);
  const base = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  const info = Repacker.inspectBasePack(base);
  const scel = new Uint8Array(scelBuf.buffer, scelBuf.byteOffset, scelBuf.byteLength);
  const parsed = Repacker.parseScelBuffer(scel, "sogou-hot.scel", info.sylToId);
  console.log(
    `Studio parse: ${parsed.metaTitle || "scel"} cn=${parsed.cnCount} ` +
      `skipped=${parsed.skippedCount}`
  );

  const built = await Repacker.repackLokeypack(base, [parsed], { preset: "balanced" });
  const tmpPath = packPath + ".tmp";
  fs.writeFileSync(tmpPath, built.bytes);
  fs.renameSync(tmpPath, packPath);
  fs.writeFileSync(
    packPath + ".sha256",
    `${built.sha256}  ${path.basename(packPath)}\n`,
    "utf-8"
  );
  writeStats({ skipped: false, sha256: built.sha256, ...built.stats });
  console.log(
    `Studio merge done: finalWords=${built.stats.finalWords} ` +
      `(+${built.stats.addedNewWords} new, ${built.stats.updatedExistingWords} boosted) ` +
      `bytes=${built.stats.byteLength} sha256=${built.sha256}`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
