#!/usr/bin/env bash
# Unified no-compile merged .lokeypack builder & verifier.
# Used by GitHub Actions (CI dry-run and weekly publish) and local runs.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK_DIR="${WORK_DIR:-/tmp/lokey-merged-work}"
OUT_PACK="${OUT_PACK:-${REPO_ROOT}/dist/rime-frost.lokeypack}"
META_OUT="${META_OUT:-${WORK_DIR}/build_meta.json}"
STATS_OUT="${STATS_OUT:-${WORK_DIR}/studio_stats.json}"
CHECK_UNCHANGED=""
RUN_UNIT_TESTS="1"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --work-dir)
      WORK_DIR="$2"; shift 2 ;;
    --out-pack)
      OUT_PACK="$2"; shift 2 ;;
    --meta-out)
      META_OUT="$2"; shift 2 ;;
    --stats-out)
      STATS_OUT="$2"; shift 2 ;;
    --check-unchanged)
      CHECK_UNCHANGED="$2"; shift 2 ;;
    --skip-unit-tests)
      RUN_UNIT_TESTS="0"; shift ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2 ;;
  esac
done

mkdir -p "${WORK_DIR}" "$(dirname "${OUT_PACK}")" "$(dirname "${META_OUT}")"

CURL_OPTS=(-fsSL --retry 3 --retry-delay 2 --max-time 90)

# 1. Resolve lightweight upstream fingerprints first so unchanged scheduled runs
#    can exit early without downloading the 84MB base pack or cloning dicts.
echo "==> [1/6] Resolving upstream metadata & input fingerprint..."
curl "${CURL_OPTS[@]}" \
  "https://packs.lokeyink.com/latest/rime-frost.lokeypack.sha256" \
  -o "${WORK_DIR}/base.lokeypack.sha256"
BASE_SHA="$(awk '{print $1}' "${WORK_DIR}/base.lokeypack.sha256")"
if [[ ! "${BASE_SHA}" =~ ^[0-9a-f]{64}$ ]]; then
  echo "ERROR: Invalid official base SHA-256: '${BASE_SHA}'" >&2
  exit 1
fi

ICE_SHA="$(git ls-remote https://github.com/iDvel/rime-ice.git HEAD | awk '{print $1}')"
WANXIANG_SHA="$(git ls-remote https://github.com/amzxyz/rime-wanxiang.git refs/heads/wanxiang | awk '{print $1}')"
if [[ ! "${ICE_SHA}" =~ ^[0-9a-f]{40}$ || ! "${WANXIANG_SHA}" =~ ^[0-9a-f]{40}$ ]]; then
  echo "ERROR: Failed to resolve upstream git SHAs (ice='${ICE_SHA}', wanxiang='${WANXIANG_SHA}')" >&2
  exit 1
fi

# Fetch Sogou hot words (optional: tolerate outage, reject non-.scel responses)
SOGOU_FILE="${WORK_DIR}/sogou-hot.scel"
SOGOU_INCLUDED="false"
SOGOU_SHA="none"
rm -f "${SOGOU_FILE}"
if curl "${CURL_OPTS[@]}" -A "Mozilla/5.0" \
  "https://pinyin.sogou.com/d/dict/download_cell.php?id=4&name=%E7%BD%91%E7%BB%9C%E6%B5%81%E8%A1%8C%E6%96%B0%E8%AF%8D%E3%80%90%E5%AE%98%E6%96%B9%E6%8E%A8%E8%8D%90%E3%80%91&f=detail" \
  -o "${SOGOU_FILE}"; then
  SOGOU_SIZE="$(stat -c%s "${SOGOU_FILE}" 2>/dev/null || echo 0)"
  SOGOU_MAGIC="$(od -An -tx1 -N2 "${SOGOU_FILE}" 2>/dev/null | tr -d ' \n' || true)"
  if [[ "${SOGOU_SIZE}" -gt 10000 && "${SOGOU_MAGIC}" == "4015" ]]; then
    SOGOU_INCLUDED="true"
    SOGOU_SHA="$(sha256sum "${SOGOU_FILE}" | awk '{print $1}')"
    echo "    Sogou hot words OK (${SOGOU_SIZE} bytes, magic=0x${SOGOU_MAGIC})"
  else
    echo "::warning::Sogou download invalid (size=${SOGOU_SIZE}, magic=${SOGOU_MAGIC:-none}); building without hot words"
    rm -f "${SOGOU_FILE}"
  fi
else
  echo "::warning::Sogou scel download failed; building without hot words"
  rm -f "${SOGOU_FILE}"
fi

# Never publish a degraded pack without Sogou hot words: a transient
# download failure would otherwise change the fingerprint (sogou=none)
# and overwrite the good release. Fail the build instead so the previous
# release stays live; ALLOW_NO_SOGOU=1 overrides for local experiments.
if [[ "${SOGOU_INCLUDED}" != "true" && "${ALLOW_NO_SOGOU:-}" != "1" ]]; then
  echo "ERROR: Sogou hot-words download failed/invalid; refusing to build a degraded pack (set ALLOW_NO_SOGOU=1 to override locally)." >&2
  exit 1
fi

# Hash local build inputs (repacker, merger, script, and data files)
LOCAL_SHA="$(
  cd "${REPO_ROOT}" && sha256sum \
    docs/repacker-core.js \
    scripts/merge_studio_pack.mjs \
    scripts/extract_gseg_collocations.py \
    scripts/build_merged_pack.sh \
    data/custom-words.dict.yaml \
    data/custom-assoc.tsv \
    data/score-overrides.tsv \
    data/english-boost.tsv \
    data/conversational-bigrams.tsv \
    data/conversational-assoc-v2.tsv \
  | sha256sum | awk '{print $1}'
)"

FINGERPRINT="$(
  printf 'base=%s\nice=%s\nwanxiang=%s\nsogou=%s\nlocal=%s\n' \
    "${BASE_SHA}" "${ICE_SHA}" "${WANXIANG_SHA}" "${SOGOU_SHA}" "${LOCAL_SHA}" \
  | sha256sum | awk '{print $1}'
)"
echo "    Fingerprint: ${FINGERPRINT}"

if [[ -n "${CHECK_UNCHANGED}" && "${CHECK_UNCHANGED}" == "${FINGERPRINT}" ]]; then
  echo "==> Upstream and local build inputs unchanged; skipping rebuild."
  python3 - "${META_OUT}" "${FINGERPRINT}" "${BASE_SHA}" "${ICE_SHA}" "${WANXIANG_SHA}" "${SOGOU_INCLUDED}" <<'PY'
import json, sys
out, fp, base_sha, ice_sha, wx_sha, sogou = sys.argv[1:7]
with open(out, "w", encoding="utf-8") as f:
    json.dump({
        "changed": False,
        "fingerprint": fp,
        "base_sha": base_sha,
        "ice_sha": ice_sha,
        "wanxiang_sha": wx_sha,
        "sogou_included": sogou == "true",
    }, f, indent=2)
PY
  exit 0
fi

# 2. Download & verify official base pack
echo "==> [2/6] Downloading & verifying official base pack..."
curl "${CURL_OPTS[@]}" \
  "https://packs.lokeyink.com/latest/rime-frost.lokeypack" \
  -o "${WORK_DIR}/base.lokeypack"
(
  cd "${WORK_DIR}"
  sed 's/rime-frost\.lokeypack/base.lokeypack/' base.lokeypack.sha256 | sha256sum -c -
)

if [[ "${RUN_UNIT_TESTS}" == "1" ]]; then
  echo "==> [3/6] Running Pack Studio repacker unit & round-trip tests..."
  node "${REPO_ROOT}/scripts/test_web_repacker.mjs" "${WORK_DIR}/base.lokeypack"
else
  echo "==> [3/6] Skipping repacker unit tests (--skip-unit-tests)."
fi

# 3. Clone latest rime-ice & sparse rime-wanxiang dicts
echo "==> [4/6] Cloning rime-ice & rime-wanxiang dicts..."
rm -rf "${WORK_DIR}/rime-ice" "${WORK_DIR}/rime-wanxiang"
git clone --depth 1 https://github.com/iDvel/rime-ice.git "${WORK_DIR}/rime-ice"
ICE_SHA="$(git -C "${WORK_DIR}/rime-ice" rev-parse HEAD)"
ICE_DATE="$(git -C "${WORK_DIR}/rime-ice" log -1 --format=%cs)"

git clone --depth 1 --filter=blob:none --sparse -b wanxiang \
  https://github.com/amzxyz/rime-wanxiang.git "${WORK_DIR}/rime-wanxiang"
git -C "${WORK_DIR}/rime-wanxiang" sparse-checkout set dicts
WANXIANG_SHA="$(git -C "${WORK_DIR}/rime-wanxiang" rev-parse HEAD)"
WANXIANG_DATE="$(git -C "${WORK_DIR}/rime-wanxiang" log -1 --format=%cs)"

# Filter Wanxiang jichu entries with numeric weight >= 1000 (ignore comment/non-numeric rows)
awk -F'\t' 'body && $0 !~ /^#/ && NF>=3 && ($3+0)>=1000 {print} /^\.\.\.$/ {body=1}' \
  "${WORK_DIR}/rime-wanxiang/dicts/jichu.dict.yaml" > "${WORK_DIR}/wanxiang-jichu-hi.dict.yaml"
echo "    Filtered Wanxiang jichu >= 1000: $(wc -l < "${WORK_DIR}/wanxiang-jichu-hi.dict.yaml") lines"

# Extract GSEG-confirmed 4-char collocations from all pinyin-bearing lexicon sources
# that would otherwise be filtered out or floored at flat weight:
#   wanxiang jichu: weight 400..999 (the part dropped by the >=1000 filter), gseg>=180
#   rime-ice ext:   flat weight (otherwise floored at -3550), gseg>=220
#   rime-ice others: flat weight (otherwise floored at -3500), gseg>=180
# (tencent.dict.yaml is pinyin-less web corpus and intentionally stays --assoc-only.)
WX="${WORK_DIR}/rime-wanxiang/dicts"
ICE="${WORK_DIR}/rime-ice/cn_dicts"
python3 "${REPO_ROOT}/scripts/extract_gseg_collocations.py" \
  --base-pack "${WORK_DIR}/base.lokeypack" \
  --source "${WX}/jichu.dict.yaml:400:999:180" \
  --source "${ICE}/ext.dict.yaml:::220" \
  --source "${ICE}/others.dict.yaml:::180" \
  --out "${WORK_DIR}/gseg4-collocations.dict.yaml"
GSEG4_COUNT="$(awk 'body && NF {c++} /^\.\.\.$/ {body=1} END {print c+0}' "${WORK_DIR}/gseg4-collocations.dict.yaml")"

# Recompute fingerprint with actual checked-out SHAs in case upstream advanced mid-run
FINGERPRINT="$(
  printf 'base=%s\nice=%s\nwanxiang=%s\nsogou=%s\nlocal=%s\n' \
    "${BASE_SHA}" "${ICE_SHA}" "${WANXIANG_SHA}" "${SOGOU_SHA}" "${LOCAL_SHA}" \
  | sha256sum | awk '{print $1}'
)"

# 4. Run Studio repack
echo "==> [5/6] Running Studio repack (no compile)..."
INPUTS=(
  "${WORK_DIR}/rime-ice/cn_dicts/base.dict.yaml"
  "${WORK_DIR}/rime-ice/cn_dicts/ext.dict.yaml"
  "${WORK_DIR}/rime-ice/cn_dicts/others.dict.yaml"
  "${WORK_DIR}/rime-wanxiang/dicts/diming.dict.yaml"
  "${WORK_DIR}/rime-wanxiang/dicts/mingren.dict.yaml"
  "${WORK_DIR}/rime-wanxiang/dicts/yiren.dict.yaml"
  "${WORK_DIR}/rime-wanxiang/dicts/duoyin.dict.yaml"
  "${WORK_DIR}/wanxiang-jichu-hi.dict.yaml"
  "${WORK_DIR}/gseg4-collocations.dict.yaml"
  "${REPO_ROOT}/data/custom-words.dict.yaml"
)
if [[ "${SOGOU_INCLUDED}" == "true" ]]; then
  INPUTS+=("${SOGOU_FILE}")
fi

node --max-old-space-size=4096 "${REPO_ROOT}/scripts/merge_studio_pack.mjs" \
  --assoc-only "${WORK_DIR}/rime-wanxiang/dicts/jichu.dict.yaml:500" \
  --assoc-only "${WORK_DIR}/rime-ice/cn_dicts/tencent.dict.yaml:350" \
  --common-chars "${WORK_DIR}/rime-ice/cn_dicts/8105.dict.yaml" \
  --wanxiang-zi "${WORK_DIR}/rime-wanxiang/dicts/zi.dict.yaml" \
  "${WORK_DIR}/base.lokeypack" \
  "${OUT_PACK}" \
  "${STATS_OUT}" \
  "${INPUTS[@]}"

# 5. Run structural + merged-pack regression verification
echo "==> [6/6] Running binary integrity & permanent regression verification..."
python3 "${REPO_ROOT}/scripts/verify_lokeypack.py" \
  --require-gram \
  "${OUT_PACK}" \
  --sha256-file "${OUT_PACK}.sha256"

python3 "${REPO_ROOT}/scripts/verify_merged_pack.py" \
  "${OUT_PACK}" \
  --stats "${STATS_OUT}" \
  --common-chars "${WORK_DIR}/rime-ice/cn_dicts/8105.dict.yaml" \
  --data-dir "${REPO_ROOT}/data"

python3 - "${META_OUT}" "${STATS_OUT}" "${FINGERPRINT}" "${BASE_SHA}" "${ICE_SHA}" "${ICE_DATE}" "${WANXIANG_SHA}" "${WANXIANG_DATE}" "${SOGOU_INCLUDED}" "${GSEG4_COUNT}" <<'PY'
import json, sys
out, stats_path, fp, base_sha, ice_sha, ice_date, wx_sha, wx_date, sogou, gseg4 = sys.argv[1:11]
stats = json.load(open(stats_path, encoding="utf-8"))
with open(out, "w", encoding="utf-8") as f:
    json.dump({
        "changed": True,
        "fingerprint": fp,
        "base_sha": base_sha,
        "ice_sha": ice_sha,
        "ice_date": ice_date,
        "wanxiang_sha": wx_sha,
        "wanxiang_date": wx_date,
        "sogou_included": sogou == "true",
        "gseg4_count": int(gseg4),
        "stats": stats,
    }, f, indent=2, ensure_ascii=False)
PY

echo "BUILD & VERIFY COMPLETE: ${OUT_PACK}"
