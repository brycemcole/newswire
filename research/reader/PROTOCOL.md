# Would the reader accept this page if its article were gone?

Study design set before running the paired extraction experiment. The target is the Newswire crawler at revision b518b3a6. It admits the body of an eligible HTML story at 400 JavaScript string units. The block ranker may choose at least one block even when every candidate has weak support.

## Question

Can an additional decision learned on *unannotated bodies* reduce acceptance of pages missing their article while retaining at least 99% of high-quality, currently accepted intact articles? The extractor, including its earlier supervised training, stays fixed. This is a research instrument. It must not determine which stories the app publishes.

## Design

- Use WCXB development articles as candidate positives. Deduplicate their decoded HTML against WCXB evaluation articles, Scrapinghub and AndyTheFactory. Keep related sites in the same partition and reserve a subset of development publishers to choose a threshold.
- Make training negatives by erasing visible text that the model picked. Score the residual HTML again. Never feed a reference, publisher identity, URL, file ID, split, or an erasure indicator to the classifier. Keep tags, metadata and scripts in place and preserve the main heading. A page with a high-confidence extraction after erasure is a useful hard case.
- Use independent reference text to make evaluation negatives. Erase text matching the annotated article, preserving the page shell. Require strong overlap before removal and very little article evidence after. Count exclusions. Keep the original, unmodified file as the matched control.
- Evaluate on nonoverlapping WCXB evaluation articles, Scrapinghub and AndyTheFactory articles. Report corpus-level denominators, including failure and missingness. Also examine naturally occurring non-article pages, and where possible genuine incomplete HTML. Do not interpret synthetic acceptance as a live error rate.
- Compare the existing length gate with more stringent length, strongest block probability, expected word F1 and a small transparent classifier trained on the artificial pairs. Include a comparison against a single-pass alternative using the same features where practical. Choose thresholds on calibration originals only. Separate new ideas after examining held-out outcomes.

## Endpoints

Primary benefit is the fraction of currently admitted negative bodies stopped. Primary cost is the fraction of currently admitted intact articles with word multiset F1 of at least 0.8 lost. Also report all intact losses. Use paired comparisons and 95% bootstrap intervals resampling publisher groups together. Report operating points even if the 99% target fails. Fewer accepted bad bodies alone cannot justify deployment. Preserve the split, implementation and model identities. Do not tune to recover a missed endpoint on the evaluation set.

## Locked decisions after development, before evaluation

The fit partition contains many long articles. The primary classifier (`paired`) excludes volume. It ranks each original above its own erased version by regularized conditional logistic regression on the eight features listed in `policies.json`. Only pairs accepted on both sides contribute. Each policy stops a page below its third-lowest score on the 207 of 208 calibration pages admitted by the crawler, with ties retained. This empirical cutoff is not a coverage guarantee.

For the secondary `briefGuard` analysis, replace each calibration score by the worse of the original and a shortened copy if the first 100 inferred words still extract accurately (F1 at least .80, at least 400 characters, initial body at least 180 words). This uses no evaluation page. Other secondary comparisons include unpaired learning, adding volume, and separate confidence and text/structure features.

Both interventions require at least 80 reference words, at least 80% distinct five-word phrase coverage before deletion and at most 2% afterward, excluding the primary heading. A text leaf is blanked when at least half its words are covered by matching phrases. Require at least one leaf removed. The primary intact cost denominator includes every admitted good original, whether eligible for erasure or not. Bootstrap publisher groups 10,000 times with replacement. Report absolute risk differences. The primary comparison is paired versus the existing crawler rule.
