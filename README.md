<div align="center">
  <br>
  <h1>lokey-frost-pack (Merged Edition)</h1>
  <p><strong>面向 <a href="https://lokeyink.com/">Lokey</a> 不联网 iOS 中文输入法的自动化多源融合词库包：白霜（官方底座）+ 雾凇 + 万象 + 搜狗热词</strong></p>
  <p>语料尺度归一化 · 单/双字多源槽位校准 · GSEG 语法背书四字搭配 · 全拼/简拼防劫持 · 深尾瘦身与联想净化 · 每周自动构建校验</p>
  <p>
    <a href="https://github.com/chrn11/lokey-frost-pack/releases/tag/latest"><strong>📦 下载最新词库包 (latest)</strong></a> ·
    <a href="https://github.com/chrn11/lokey-frost-pack/releases/download/latest/rime-frost.lokeypack"><strong>⬇️ 词库包直链</strong></a> ·
    <a href="https://github.com/chrn11/lokey-frost-pack/releases/download/latest/rime-frost.lokeypack.sha256"><strong>🔒 SHA-256 校验直链</strong></a> ·
    <a href="https://github.com/chrn11/lokey-frost-pack/actions/workflows/build-rime-ice-merged.yml"><strong>⚙️ 构建状态</strong></a> ·
    <a href="https://lokeyink.com/"><strong>🌐 Lokey 官网</strong></a>
  </p>
  <p>
    <a href="https://github.com/chrn11/lokey-frost-pack/actions/workflows/build-rime-ice-merged.yml"><img alt="Build & Verify" src="https://github.com/chrn11/lokey-frost-pack/actions/workflows/build-rime-ice-merged.yml/badge.svg"></a>
    <a href="https://github.com/chrn11/lokey-frost-pack/releases/tag/latest"><img alt="Latest Release" src="https://img.shields.io/badge/Release-latest-0EA5E9?style=flat-square"></a>
    <a href="https://lokeyink.com/"><img alt="Lokey Offline" src="https://img.shields.io/badge/Lokey-Offline%20%C2%B7%20Shuangpin%20%2F%20Pinyin-1D232A?style=flat-square"></a>
  </p>
</div>

---

## 简介

本仓库基于官方 [`Kianuni/lokey-frost-pack`](https://github.com/Kianuni/lokey-frost-pack) 维护，面向 **[Lokey](https://lokeyink.com/)**（纯离线 iOS 输入法，支持全拼、双拼、九宫格与英文混输），通过增强版免编译合包引擎（[`docs/repacker-core.js`](./docs/repacker-core.js)）与自动化构建流水线（[`scripts/build_merged_pack.sh`](./scripts/build_merged_pack.sh)），每周自动融合多套现代中文词库并执行结构与排序回归校验，发布至固定 [`latest`](https://github.com/chrn11/lokey-frost-pack/releases/tag/latest) Release。

> **注**：当前具体词条数、文件体积与 SHA-256 校验值均随上游词库自动更新，请以 [`latest` Release 说明](https://github.com/chrn11/lokey-frost-pack/releases/tag/latest) 为准。

---

## 词源构成与核心系统优化

| 模块 | 词源 / 机制 | 作用 |
|---|---|---|
| **官方底座** | [`packs.lokeyink.com/latest/rime-frost.lokeypack`](https://packs.lokeyink.com/latest/rime-frost.lokeypack) | 提供白霜主词典、基础排序骨架与完整 GSEG 离线整句语法模型 |
| **雾凇词库** | [`iDvel/rime-ice`](https://github.com/iDvel/rime-ice)（`base` / `ext` / `others` / `8105` / `tencent`） | 按 `NORM_Z` 语料尺度归一化补全现代日常词；`8105` 用于生僻单字降权与联想过滤；`tencent` 仅作联想增强 |
| **万象词库** | [`amzxyz/rime-wanxiang`](https://github.com/amzxyz/rime-wanxiang)（`diming` / `mingren` / `yiren` / `duoyin` / `jichu` / `zi`） | 保留相对权重补全地名/名人/艺人/多音与基础高频词（`>=1000`）；`zi` 与 `jichu` 参与单/双字校准与联想增强 |
| **搜狗热词** | 搜狗网络流行新词（`.scel`） | 补齐最新流行语与品牌词（固定分值 + 防劫持护栏，补缺不抢常用词首位；下载失败则中断构建避免发布降级包） |
| **GSEG 四字搭配** | [`scripts/extract_gseg_collocations.py`](./scripts/extract_gseg_collocations.py) | 跨万象 `jichu (400..999)` 与雾凇 `ext/others` 挖掘经底座 GSEG 语法背书的四字自然搭配（如 `一件美事`、`吃下午茶`），阶梯提档解决整句 2+2 错切，且简拼与联想彻底解耦 |
| **单/双字多源校准** | `singleCharFusion` + `twoCharFusion` | 在保持底座原有分值槽位的前提下，融合现代语料校准单字与双字倒挂（带多音字与专名分母保护，简拼同步） |
| **全拼/简拼防劫持** | `guardBaseTopWords` + `baseTopGuardLongThreshold` + `guardBaseJianpinTop` | 保护 2 字及 3+ 字底座首位与跨音节高频简拼首位不被外部新词或冷门专名反超 |
| **深尾词瘦身** | `dropMinLen` / `dropMaxWeight` | 系统性剪枝外部词库中极低权重（`weight <= 10`）3+ 字村镇/百科残片与 `ext` 5–8 字平权整句，显著缩小包体积并消除模糊匹配噪声 |
| **联想表净化** | `assocWeightScale` / `skipAssoc` / `8105` 过滤 | 外部联想权重与 `NORM_Z` 对齐、隔离 GSEG4 人为提档分、阻断低权村镇与非 8105 生僻字进联想，保留底座日常口语联想手感 |
| **低权可见与混输** | `demotedVisibility` + [`data/score-overrides.tsv`](./data/score-overrides.tsv) + [`data/english-boost.tsv`](./data/english-boost.tsv) | 将底座 `-3637` 过度降权词统一恢复到良性同音词之后的低权可见区间（锁定 `妓女` 满足官方校验）；同步英文混输规范大小写与常用虚词微调 |

---

## 下载与 iOS 导入

1. 从 **[latest Release](https://github.com/chrn11/lokey-frost-pack/releases/tag/latest)** 下载 `rime-frost.lokeypack`（可选同时下载 `rime-frost.lokeypack.sha256` 校验完整性）：
   ```bash
   shasum -a 256 -c rime-frost.lokeypack.sha256
   # 预期输出: rime-frost.lokeypack: OK
   ```
2. 将 `rime-frost.lokeypack` 保存至 iPhone「文件」App（或通过 AirDrop 发送至手机）。
3. 打开 **Lokey → 词库数据 → 导入外部 `.lokeypack` 词库包**，选中该文件完成校验并挂载。
4. 如需回退，可在「词库数据」页随时一键切回内置基础词库。

---

## 本地构建与验证

依赖：`bash`、`curl`、`git`、`node`（20/22+）、`python3`（3.10+，零第三方 pip 依赖）。

```bash
# 完整构建 + 打包器单元测试 + 官方结构校验 + 合并包永久回归校验
bash scripts/build_merged_pack.sh \
  --work-dir /tmp/lokey-merged-work \
  --out-pack dist/rime-frost.lokeypack \
  --meta-out /tmp/build_meta.json \
  --stats-out /tmp/merge_stats.json
```

自动化流水线位于 [`.github/workflows/build-rime-ice-merged.yml`](./.github/workflows/build-rime-ice-merged.yml)：
- `push` / `pull_request`：自动执行干跑构建与全套单元/回归校验（不覆盖发布）。
- `schedule`（每周一北京时间 `04:17`）：通过输入指纹比对，检测到上游或本仓变更时自动构建校验并更新 `latest` Release。
- `workflow_dispatch`：支持 `publish=false` 手动干跑，以及 `force_publish=true` 强制覆盖发布。

---

## 致谢与许可证

- **上游项目与词库**：[`Kianuni/lokey-frost-pack`](https://github.com/Kianuni/lokey-frost-pack)、[`gaboolic/rime-frost`](https://github.com/gaboolic/rime-frost)、[`iDvel/rime-ice`](https://github.com/iDvel/rime-ice)、[`amzxyz/rime-wanxiang`](https://github.com/amzxyz/rime-wanxiang)。
- **开源许可**：本仓库源码遵循 [`LICENSE`](./LICENSE)，第三方词典与语料归属声明见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) 与 [`LICENSES/`](./LICENSES/)。
