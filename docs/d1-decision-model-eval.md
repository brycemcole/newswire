# Local Decision Model Evaluation & Fine-Tuning (`LiquidAI/d1-omni-600M`)

Evaluated small open-source System One decision models to replace paid hosted TypeSafe Jev (`jev-1.14.0`) calls across Newswire's headline classification, market-impact, and format gates, then fine-tuned the winner on historical pre-switch Newswire data via Colab (`Tesla T4`, `1.41` compute units) and deployed it locally on the Mini (`127.0.0.1:8088`, text-only CPU).

## 1. Zero-shot model benchmark (462 real Newswire items)

Stratified sample from pre-switch Mini verdicts (`headlines-verdicts.json` joined to `raw-headlines.json`, plus `impact-verdicts.json`) using exact production schemas:

- `topic`: `212` items (`106` on-topic across all 13 active topics + `106` off-topic)
- `market`: `150` items (`50` lower / `50` higher / `50` none)
- `format`: `100` items (`50` news / `50` feature)

Accuracy ran on Apple M3 Max MPS (CPU fallback for `kev-0.8b`); CPU latency and RSS ran in a separate 10-item `float32` CPU probe per model (`bfloat16` hung on Apple Silicon PyTorch CPU).

| Model | Mean Acc | Mean Macro-F1 | Topic Acc (Bin F1) | Market Acc (ECE) | Format Acc | CPU p50 (Topic / Mkt / Fmt) | CPU RSS | Disk | Outcome |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`LiquidAI/d1-omni-600M`** | **0.5483** | **0.5442** | **0.5283** (**0.7490**) | 0.5267 (**0.0440**) | 0.5900 | **271** / 191 / 154 ms | 1,559 MB | 2.2 GB | **Selected** |
| `laya-typed-decisions` | 0.4776 | 0.4794 | 0.3160 (0.6709) | 0.5267 (0.5033) | 0.5900 | 777 / 820 / 274 ms | 1,544 MB | 807 MB | Dropped |
| `opendecider-nano` | 0.4347 | 0.4125 | 0.0708 (0.6667) | **0.5733** (0.0708) | **0.6600** | 1,042 / 261 / 204 ms | 1,478 MB | 759 MB | Dropped |
| `laya-english` | 0.4253 | 0.4102 | 0.2925 (0.6913) | 0.3533 (0.2735) | 0.6300 | 533 / 234 / 487 ms | 1,594 MB | 807 MB | Dropped |
| `gliclass-modern-base-v3` | 0.3224* | — | 0.0472* | 0.4200* | 0.5000* | 280 / **101** / **72** ms | **950 MB** | **581 MB** | Dropped |
| `kev-0.8b` | timeout | — | timeout | — | — | >8 s/item CPU (~1–2 s MPS) | — | 1.7 GB | Dropped |

\*`gliclass` returned `key.description` strings so the raw JSON in `scripts/d1/results/benchmark-summary.json` scored `0.0`; the table reports values after splitting on the first `.` (it still collapsed to `market-analysis` 212/212, zero `lower` predictions, and `news` 98/100).

Why `d1-omni-600M` won zero-shot:
- Strongest 16-way `topic` performance and `0.044` market ECE with balanced predictions (`none: 92`, `lower: 39`, `higher: 19`).
- 16K context (`max_length: 16384`) for `options-flow` and 5-story `duplicate` checks (unlike Laya's 512-token English limit).
- Unused `vision` (`359.5 MiB`) and `audio` (`428.0 MiB`) towers drop cleanly for text-only inference (`encoder` `1,352.2 MiB` + `head` `100.1 MiB`).
- License note: `LiquidAI/d1-omni-600M` uses **LFM Open License v1.0** (not Apache 2.0).

## 2. Fine-tuning dataset (strictly pre-switch, zero eval leakage)

All rows were filtered to strictly before `2026-12-22T04:04:45Z` (before switching away from TypeSafe Jev), excluding `fallback` stories, and deduplicated by both key and normalized title against all 462 held-out `bench_data.json` items (`LEAKS: 0`).

- **Train**: `25,448` rows (`topic`: `9,741`, `market`: `5,467`, `format`: `2,628`, `priority`: `2,264`, `channel`: `2,095`, `significance`: `1,852`, `size`: `1,393`, `duplicate`: `4`, `detail`: `4`)
- **Sources**: `stories` (`13,160`), `pulse_impacts` (`6,226`), `recovery_oct19` (`2,841`, weighted `0.7–0.75×` for `off-topic`/`feature`), `impact-verdicts` (`2,586`), and pure `jev-1.14.0` soft-label `jev-logs` (`635`, KL loss weighted `2.5×`)
- **Calibration split**: `2,208` separate rows (`cal.jsonl`) used strictly for epoch selection and post-hoc temperature scaling
- **Held-out eval**: `462` items (`bench_data.json`), never seen during training, calibration, or epoch selection

## 3. Colab fine-tuning results (`d1-omni-600M-newswire-ft-v1`)

Trained text-only (`encoder` + `head`) on a Colab **Tesla T4** (`15.6 GB`, `fp16` + `GradScaler`, `lr=2e-5`, cosine decay, effective batch `32`, token-budget `3,800`, label smoothing `0.03` on hard labels, KL divergence on `jev-1.14.0` soft labels). Cost: **`1.41` compute units** (~50 min total across 2 epochs). Exported checkpoint: `d1_ft_text_bf16.safetensors` (`726.2 MiB`, weights not committed to git).

| Metric (462 held-out items) | Zero-shot | Epoch 1 (cal) | Epoch 2 (cal) | Delta vs Zero-shot |
| --- | ---: | ---: | ---: | ---: |
| **Mean accuracy** | `0.5428` | `0.7934` | **`0.8153`** | **+27.3 pts** |
| **Mean macro-F1** | `0.5385` | `0.8176` | **`0.8362`** | **+29.8 pts** |
| `topic` acc (16-way) | `0.5283` | `0.6934` | **`0.7358`** | **+20.8 pts** |
| `topic` macro-F1 | `0.5472` | `0.7636` | **`0.7944`** | **+24.7 pts** |
| `topic` on-topic binary F1 | `0.7490` | `0.7940` | **`0.8078`** | **+5.9 pts** |
| `topic` `pass@0.7` acc (cov) | `0.7250` (`18.9%`) | `0.7543` (`82.6%`) | **`0.8167`** (**`84.9%`**) | **+9.2 pts acc, 4.5× cov** |
| `market` acc (3-way) | `0.5200` | `0.8267` | **`0.8400`** | **+32.0 pts** |
| `market` ECE | `0.0418` | `0.0479` | `0.0470` | ~flat |
| `market` `pass@0.7` acc (cov) | `0.7647` (`11.3%`) | `0.8899` (`72.7%`) | **`0.9068`** (**`78.7%`**) | **+14.2 pts acc, 6.9× cov** |
| `market` pred dist (`none / lower / higher`) | `91 / 39 / 20` | `68 / 41 / 41` | **`70 / 40 / 40`** | balanced |
| `format` acc (2-way) | `0.5800` | `0.8600` | **`0.8700`** | **+29.0 pts** |
| `format` ECE | `0.1130` | `0.0689` | **`0.0284`** | **-0.085** |
| `format` `pass@0.7` acc (cov) | `0.7143` (`35.0%`) | `0.8778` (`90.0%`) | **`0.9000`** (**`90.0%`**) | **+18.6 pts acc, 2.6× cov** |
| Separate `cal.jsonl` acc (`2,208` rows) | — | `0.8524` | **`0.8750`** | — |

Fitted temperatures (`scripts/d1/results/temperatures.json`): `choice:2 = 1.15`, `choice:3-5 = 1.05`, `choice:6-10 = 0.90`, `choice:11+ = 0.95`.

## 4. Mini CPU deployment

Host: `bryces-mini-2` (Apple M2 8-core `aarch64+16k`, Fedora Asahi Linux 44, `7.4 GiB` total RAM).

Mini CPU tuning (vision/audio stripped, single warm prompt):

| Precision | Threads | `topic` | `market` | Initial RSS (Peak) |
| --- | ---: | ---: | ---: | ---: |
| **`float32`** | **4** | **`932 ms`** | **`340 ms`** | **`792 MB` (`789 MB`)** |
| `float32` | 8 | `1,410 ms` | `646 ms` | `792 MB` (`789 MB`) |
| `bfloat16` | 4 | `1,677 ms` | `559 ms` | `1,533 MB` (`2,995 MB`) |
| `bfloat16` | 8 | `2,006 ms` | `765 ms` | `1,533 MB` (`2,995 MB`) |

Serving `scripts/d1/server.py` on `127.0.0.1:8088` via `newswire-d1.service` (bearer token auth, offline HF cache, `OMP_NUM_THREADS=4`, `TORCH_NUM_THREADS=4`, `float32` weights upcast from `bf16` checkpoint at startup, falling back to Mini's local `gpt-6-luna` on restart/failure).

Live post-deploy check on Mini (`LiquidAI/d1-omni-600M-newswire-ft-v1`, `ft: true`):
- All 5 static schemas, dynamic `duplicate`, and dict-state (`research-check`) returned HTTP 200 (`market`: `375 ms`, `channel,size`: `565 ms`, `format,priority,significance`: `916 ms`, cold-start `topic`: `3,025 ms`)
- `MemoryCurrent`: `1.77 GiB` (`MemoryPeak`: `2.38 GiB`, `2.6 GiB` available on Mini)
- `d1-cooldown.json`: `{"until": 0}`; `/health`: `requests: 13`, `errors: 0`

## 5. Artifacts & follow-ups

- `scripts/d1/server.py` — local `/v1/systemone` HTTP server supporting optional `D1_FT_WEIGHTS` and `D1_FT_TEMPS`
- `scripts/d1/build_dataset.py` — builds leak-free `train.jsonl` / `cal.jsonl` from Mini exports
- `scripts/d1/train_d1.py` — Colab GPU fine-tuning + temperature calibration script
- `scripts/d1/newswire-d1.service.example` — systemd user service template
- `scripts/d1/results/` — `benchmark-summary.json`, `finetune-metrics.json`, `temperatures.json` (no raw headlines, credentials, or model weights)

Next improvements:
- Only `4` `duplicate` soft-label rows and `4` `major-breaking` rows were present in pre-switch logs; continue collecting `jev-logs` or add targeted pairs for a v2 pass focused on `topic` (`73.6% -> 85%+`) and `duplicate`.
- Consider swapping Mini's venv `torch` to the CPU-only wheel to reclaim CUDA wheel disk space (~3 GB).

## 6. Low-latency 2-tier upgrade (multi-task `BAAI/bge-base-en-v1.5` ONNX + `d1-ft-v1`)

Under live production traffic on Mini (`2026-12-22.jsonl`), standalone `d1-ft-v1` PyTorch `fp32` took `723 ms` (`market`), `1,202 ms` (`impact-detail`), `1,824 ms` (`topic`), `5,287 ms` (`detail`, 3–4 serial passes), and `852 ms` (`duplicate`) p50 — triggering `66` `10 s` timeouts and `459` `d1-cooldown` spills onto `gpt-6-luna` (`566` total fallbacks). Live call breakdown showed **`96.4%` (`4,108 / 4,260`)** of calls are fixed schemas (`topic`, `market`, `channel+size`, `format+priority+significance`).

### Dataset & training

Rebuilt the full pre-switch multi-task corpus with **strict story-disjoint splits** (`0` train/cal normalized-title overlap, `0` leaks against `bench_data.json`):

- **Train**: `100,857` task rows (`33,534` unique titles) — `topic: 25,233`, `format: 21,866`, `priority: 21,516`, `significance: 12,355`, `market: 10,417`, `channel: 4,735`, `size: 4,735`
- **Cal**: `8,818` task rows (`2,916` unique titles) used for epoch selection and per-task temperature scaling
- **Colab T4 cost**: `1.48` compute units total across all 4 student runs (`197.11` remaining)

### Candidate comparison (Mini M2 CPU + held-out 462-item eval)

| Model | Variant | Size | Topic p50 | Market p50 | Format p50 | Topic Acc (Bin F1) | Market Acc (ECE) | Format Acc | Mean Acc / F1 | Outcome |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `jev-1.14.0` (live ref) | API (paid) | — | 425 ms | 310 ms | 108 ms* | — | — | — | — | Replaced ($0 spend) |
| `d1-ft-v1` (live prev) | PyTorch `fp32` | 2.9 GB | 1,824 ms | 723 ms | 5,287 ms* | 0.7358 (0.8078) | 0.8400 (0.0470) | **0.8700** | 0.8153 / **0.8362** | Moved to Tier 2 |
| `d1-ft-v1` | ORT `int8` | 583 MB | 458 ms | 110 ms | 70 ms | 0.7075 (0.8032) | 0.6867 | 0.8400 | 0.7447 / 0.7575 | Dropped (market collapse) |
| `distilbert-base` (66M) | `int8` (`t=2`) | 138 MB | **11.3 ms** | **9.6 ms** | **11.6 ms** | 0.7170 (0.8154) | 0.8267 | 0.8200 | 0.7879 / 0.8030 | Dropped |
| `modernbert-base` (149M) | `fp32` | 597 MB | — | — | — | 0.7311 | 0.7667 | 0.8300 | 0.7759 / 0.7872 | Dropped (`int8` collapsed to `0.2778`) |
| `bge-base` v1 (110M) | `fp32` (`t=4`) | 436 MB | 54.9 ms | 28.2 ms | 33.0 ms | 0.7500 (0.8171) | 0.8133 | 0.8200 | 0.7944 / 0.8087 | Superseded by `int8` |
| **`bge-base` v1 (110M)** | **`int8` (`t=4`)** | **181 MB** | **13.3 ms** | 12.5 ms | 13.5 ms | **0.7594 (0.8268)** | 0.7533 | 0.8200 | 0.7776 / 0.7897 | **Tier 1a (`topic, channel, size`)** |
| **`bge-base` v2 (110M)** | **`fp32` (`t=4`)** | **436 MB** | 52.0 ms | **48.5 ms** | **60.4 ms** | 0.7217 | **0.8467 (0.0453)** | **0.8500** | **0.8061 / 0.8167** | **Tier 1b (`market, format, priority, significance`)** |
| `bge-base` v2 (110M) | `int8` (`t=4`) | 181 MB | 17.3 ms | 17.5 ms | 16.0 ms | 0.7217 | 0.7800 | 0.8500 | 0.7839 / 0.8032 | Dropped (market -6.7 pts) |
| `bge v1+v2` 50/50 ens | `fp32` (`t=4`) | 872 MB | 96.3 ms | 91.3 ms | 118.9 ms | 0.7406 | 0.8267 | 0.8300 | 0.7991 / 0.8145 | Dropped |

\*Live production latency for `detail` (`format,priority,significance`); multi-task encoders return all 7 tasks in one forward pass.

Why task-routed `v1 int8` + `v2 fp32` was chosen (verified on story-disjoint `cal.jsonl`):
- `bge-base` v1 (`lr=3e-5`, mild sqrt weights capped at `3.5`) beat v2 on every real-world `cal` task (`topic`: `0.9015 / 0.9005`, `channel`: `0.9203 / 0.9116`, `size`: `0.7850 / 0.5249`).
- `bge-base` v2 (`lr=2e-5`, `dropout=0.15`, `weight_decay=0.02`, balanced weights on skewed `format` `19:1` and `market` `3.8:1`) beat `d1-ft-v1` on `market` (`0.8467`, `ece=0.0453`, `pass@0.7=0.8926` @ `80.7%` cov) and raised `format` to `0.8500` (`pass@0.7=0.8646` @ `96.0%` cov).
- Combined Tier 1 held-out accuracy: **`0.8187` mean acc** (beats `d1-ft-v1` **`0.8153`**), `0.8305` macro-F1, `0.8268` topic binF1 (vs `0.8078`).

### Deployed Mini architecture & verification

- **Tier 1a** (`bge-base-int8`, `181 MB`): `topic`, `channel`, `size` (exact criteria-key-set check required)
- **Tier 1b** (`bge-base-v2-fp32`, `436 MB`): `market`, `format`, `priority`, `significance` (exact criteria-key-set check required)
- **Tier 2** (`LiquidAI/d1-omni-600M-newswire-ft-v1` PyTorch `fp32`): `relevance`, `duplicate`, `options-flow`, `alert-review`, `research-check`, dict-state, or any changed schema (separate lock from Tier 1)
- Emergency fallback stays local `gpt-6-luna` ($0 Jev spend), with `d1TimeoutMs` bumped from `10 s` to `20 s` in Mini's `jev.mjs` so rare Tier 2 bursts do not trip cooldown.

Warm HTTP smoke test on Mini (`127.0.0.1:8088`):
- `topic`: `33.3 ms` (`25.0 ms` server) | `bge-base-int8`
- `market`: `23.4 ms` (`21.9 ms` server) | `bge-base-v2-fp32`
- `impact-detail` (`channel,size`): `11.2 ms` (`9.8 ms` server) | `bge-base-int8`
- `detail` (`format,priority,significance`): `41.0 ms` (`40.0 ms` server) | `bge-base-v2-fp32`
- `detail` mixed (`relevance,format,priority,significance`): `1,125.8 ms` | `bge-base-v2-fp32+d1-ft-v1`
- `duplicate`: `325.1 ms` | `d1-ft-v1`
- `dict-state`: `481.3 ms` | `d1-ft-v1`
- First live production `jev-logs` `topic` call: **`14 ms`** end-to-end (`bge-base-int8`, `0` errors, `0` fallbacks).
- Settled memory: `MemoryCurrent=2.04 GiB` (`MemoryPeak=2.86 GiB`, `2.5 GiB` available on Mini).

Additional scripts in `scripts/d1/`: `build_full_multitask_data.py`, `train_multitask.py`, `train_bge_v2.py`, and `results/tier1-benchmark.json`.

## 7. Zero-PyTorch ONNX-only upgrade (`duplicate` + `relevance` + `d1_ft_int8.onnx`)

Over the first ~1.5 hours of live 2-tier traffic (`276` calls, `0` errors, `0` fallbacks), every Tier 1 route beat paid `jev-1.14.0` (`impact-detail`: `20 ms`, `topic`: `35 ms`, `market`: `46 ms`, `detail`: `51 ms` p50), while the two routes still falling through to PyTorch `d1-ft-v1` remained slower than Jev (`duplicate`: `768 ms` p50 vs `241 ms`; mixed `detail` with `relevance`: `1,021 ms` p50 vs `108 ms`).

### Fast `duplicate` (`bge-small-en-v1.5` `int8`, `69.5 MB`)

Evaluated against all `52` pre-switch `jev-1.14.0` `duplicate` calls (`new: 41`, `same_0: 10`, `same_1: 1`):

| Scorer | Size | Mini p50 (p95) | AUC | vs `jev-1.14.0` |
| --- | ---: | ---: | ---: | ---: |
| `d1-ft-v1` PyTorch `fp32` | 2.9 GB | 575.7 ms (1,323.4) | — | 44/52 (84.6%) |
| `d1_ft_int8.onnx` | 556 MB | 121.3 ms (200.8) | — | 41/52 (78.8%) |
| `stsb-distilroberta-base` | 328 MB | — | 0.7698 | 43/52 (82.7% LOO) |
| `ms-marco-MiniLM-L-6-v2` | 91 MB | — | 0.8314 | 44/52 (84.6% LOO) |
| `quora-distilroberta-base` | 328 MB | — | 0.8431 | 47/52 (90.4% LOO) |
| `BAAI/bge-base-en-v1.5` | 438 MB | — | 0.9575 | 46/52 (88.5% LOO) |
| **`bge-small-en-v1.5` `int8`** | **69.5 MB** | **16.9 ms (61.6)** | **0.9692** | **48/52 (92.3% LOO; `47/52 = 90.4%` OOS threshold fit on `local`)** |

Deployed at `DUP_THRESHOLD=0.75`, `DUP_SCALE=18.0` (`new: 41, same_0: 9, same_1: 2` — matching `jev-1.14.0`'s class balance at **14.3×** lower latency).

### Fast `relevance` (`bge-small-rel` `fp32`, `133.1 MB`)

Distilled on `2,000` `d1-ft-v1`-labeled stories (`financial: 1,049 / incidental: 951`) in 5 epochs on a Colab T4 (`0.03` compute units, `197.08` remaining), strictly holding out all `50` live-logged `relevance` rows:

- `bge-small-rel` **`fp32`** (`133.1 MB`): **`94.0%`** val agreement with `d1-ft-v1` teacher, `AUC=0.8939`, **`42/50` (`84.0%`)** on the borderline logged set (`d1`: `27/33`, `typesafe`: `2/3`) — matching `d1_ft_int8.onnx` (`42/49 = 85.7%` at `150 ms`) while cutting mixed `detail` latency from **`1,021 ms` → `61.9 ms`**.
- `bge-small-rel` `int8` (`69.5 MB`): `AUC=0.8800`, `40/50` (`80.0%`) — dropped.

### Final ONNX-only Mini server (zero PyTorch / transformers)

Swapped fallback Tier 2 to `d1_ft_int8.onnx` (`556 MB`) via `prompt.py` + `tokenizers`, eliminating `torch` and `transformers` from the serving process entirely.

| Route | Now (warm HTTP) | Prev 2-tier p50 | Paid `jev-1.14.0` p50 | vs Jev |
| --- | ---: | ---: | ---: | ---: |
| `impact-detail` (`channel,size`) | **`11.1 ms`** | `20 ms` | `216 ms` | **19.5× faster** |
| `duplicate` | **`21.7 ms`** | `768 ms` | `241 ms` | **11.1× faster** |
| `market` | **`24.2 ms`** | `46 ms` | `310 ms` | **12.8× faster** |
| `topic` | **`28.7 ms`** | `35 ms` | `425 ms` | **14.8× faster** |
| `detail` (`format,priority,significance`) | **`43.6 ms`** | `51 ms` | `108 ms` | **2.5× faster** |
| `detail` mixed (`+relevance`) | **`61.9 ms`** | `1,021 ms` | `108 ms` | **1.7× faster** |
| `dict-state` / rare fallback (`d1_ft_int8.onnx`) | **`150.9 ms`** | `481 ms` | — | **3.2× faster** |

Startup & memory improvements:
- Cold boot: **`1.85 s`** (down from `11.76 s`, **6.4× faster**)
- Service memory: `MemoryCurrent=1.74 GiB` (`MemoryPeak=1.86 GiB`, down from `2.86 GiB`), **`MemorySwapCurrent=0`** (down from `1.77 GB` swap; system swap dropped `4.0 GiB → 2.4 GiB`).
- First live post-deploy `jev-logs` calls: `topic` **`37 ms`**, `market` **`26 ms`**, `0` errors, `0` fallbacks.

Added `scripts/d1/train_rel_colab.py` and `scripts/d1/results/onnx-lean-benchmark.json`.
