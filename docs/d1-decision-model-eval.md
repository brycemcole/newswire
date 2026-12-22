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
