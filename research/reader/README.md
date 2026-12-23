# When a reader finds a story on a page that lost its article

The crawler accepts an eligible HTML body at 400 UTF-16 units. After removing article text from 765 public pages, **532 still cleared that cutoff**. A small ranking model flagged 430 of those 532 (80.8%, publisher bootstrap interval 77.0–84.5%) and flagged **0 of 736** good intact extracts. It flagged five other intact extracts, including one scoring 0.782 against its reference. Use this as a review signal. A real archive check below was much less favorable.

Run `node inspect.mjs saved.html other.html.gz` from this directory with Node 22. It prints one JSON record per input, in order, without article text. A negative margin means the evidence fell below the learned threshold. A positive margin cannot establish completeness. No live crawler, publication, storage or app behavior changes here.

## Where the signal comes from

The [crawler](../../scripts/crawler/crawler.mjs) checks length after the [extractor](../../scripts/crawler/article/model.mjs) picks blocks. On a page with comments but no article, the best remaining blocks can still look convincing. We used the extractor to generate its own difficult examples. For each development article blank its selected prose in the HTML, keep the surrounding page, and extract again. Fit a linear model to rank the original above that specific residual when both pass the length cutoff. This takes two passes during preparation and one at inference. The eight inputs summarize block confidence, disagreement between two predictors, prose and link proportions, and coverage of headline and description words in prose.

[Protocol](PROTOCOL.md) and [frozen parameters](policies.json) precede evaluation in the branch history. The additional model needs no manually labeled bodies for fitting. Article-type labels select development pages and the underlying Newswire extractor already uses supervised learning. Chromium's [DOM Distiller](https://github.com/chromium/dom-distiller) and Mozilla's [readerability heuristic](https://github.com/mozilla/readability) already address article detection. The experiment here asks whether removing the reader's own picks can teach it when to doubt another extraction on the same page.

## Results

The evaluation uses **reference** words to erase the body. Each row below measures an additional filter on the same currently accepted extracts. A good original scores at least 0.80 multiset word F1 with Newswire tokenization. Counts are pages.

| Filter | Flagged after erasure / 532 | Flagged good originals / 736 |
|---|---:|---:|
| Higher length cutoff | 234 | 17 |
| Peak block probability | 285 | 2 |
| Expected word F1 | 250 | 11 |
| Support beyond strongest paragraph | 430 | 7 |
| Confidence features alone | 331 | 3 |
| Text and structure alone | 362 | 5 |
| **Paired ranking** | **430** | **0** |
| Same features, ordinary logistic regression | 450 | 2 |
| Paired with volume | 473 | 9 |
| Shortened calibration safeguard | 321 | 0 |
| Mozilla isProbablyReaderable | 121 | 9 |
| Webxtract bodyConfidence | 395 | 9 |

The last two comparisons are exploratory. Mozilla uses defaults on LinkeDOM. Webxtract uses the same calibration rule as the other continuous scores. These are comparisons of flags applied to Newswire outputs, not rankings of full extraction systems. Ordinary logistic regression caught more failures at a cost of two good extracts. All seven good originals lost by the paragraph-support rule were under 1,500 characters. The paired classifier kept all 54 good short texts.

| Corpus | Articles | Eligible erasures | Still passed | Paired flags | Good originals flagged |
|---|---:|---:|---:|---:|---:|
| WCXB | 178 | 176 | 122 | 98 | 0 / 172 |
| Scrapinghub | 181 | 177 | 104 | 94 | 0 / 178 |
| AndyTheFactory | 424 | 412 | 306 | 238 | 0 / 386 |

All 765 eligible originals passed. Of the 18 exclusions, eight had short or missing references, seven insufficient initial overlap, three too much remaining text. Restricting to zero remaining five-word matches outside H1 gave 343 flags in 403 accepted residuals. Erasure leaves scripts, metadata and headings, may damage natural text boundaries and cannot simulate every failure. The bootstrap resamples 346 publisher groups with admitted residuals, conditional on the fitted policy. With zero observed losses, the empirical bootstrap degenerates. Even under independent groups, 0 of 439 groups affected allows about 0.68% at a one-sided 95% upper bound. This is a group-level calculation. It does not guarantee a future loss rate.

### Transfer to unchanged HTML

A separate local archive comparison used 9,061 deduplicated pages outside the detector development publishers. Of 8,998 with at least 80 reference words, 93 had at most 2% reference phrase coverage. Of these, 52 cleared the original gate and the model flagged **24** (20/26 with WordPress references, 4/26 with structured-data references). It flagged 36 of 8,708 admitted originals scoring at least .80. These are noisy reference comparisons, not adjudicated errors. Publisher concentration, earlier extractor training and metadata mismatches limit interpretation. The private archive is excluded from the public reproduction. The next useful evidence is blinded review of disagreements, especially structured-data pages.

## Reproduction

Use a separate working directory for data. WCXB by Murrough Foley is [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Interventions modify copies in memory. [Known split overlap](https://github.com/Murrough-Foley/web-content-extraction-benchmark/issues/3) is excluded by decompressed content fingerprint. Development excludes evaluation publishers, including related subdomains grouped with the bundled public suffix list. This leaves 438 fitting pages (312 eligible hard pairs) and 208 calibration pages (207 admitted). No HTML or reference text is redistributed.

From this directory, with Python 3.12 and Node 22, set up the study as follows.

```sh
work=$(mktemp -d)
python3.12 -m venv "$work/venv"
. "$work/venv/bin/activate"
python -m pip install -r requirements.txt
npm ci --ignore-scripts --no-audit --no-fund
git clone https://github.com/Murrough-Foley/web-content-extraction-benchmark "$work/wcxb"
git -C "$work/wcxb" checkout c039d5ee9f5a3a984a0e167e63aacd04e76e78a9
git clone https://github.com/scrapinghub/article-extraction-benchmark "$work/shub"
git -C "$work/shub" checkout 4a3bc979f76c0df73cb95fe272e2fc1b96f9f010
git clone https://github.com/AndyTheFactory/article-extraction-dataset "$work/atf"
git -C "$work/atf" checkout cf3e2959ffc4fde13e0714d2b6d50c2bd220ed3b
python corpus.py "$work" "$work/pages.jsonl"
node measure.mjs "$work/pages.jsonl" fit,calibrate > "$work/train.jsonl"
python fit.py "$work/train.jsonl" > "$work/refit.json"
node measure.mjs "$work/pages.jsonl" eval,other > "$work/evaluation.jsonl"
python report.py "$work/evaluation.jsonl" > "$work/report.json"
node compare.mjs "$work/pages.jsonl" > "$work/compare.jsonl"
python secondary.py "$work"
```

The report defaults to the frozen coefficients. Supply the refit JSON as its second argument to use newly fitted coefficients. Extractor base revision was `b518b3a6`. The corpus manifest contains full reference texts and local paths. Keep it outside the repository.
