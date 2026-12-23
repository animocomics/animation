# Round 17 — the key, the run, and one hard blocker

**The operator's TokenRouter key works, but it can only call ONE model:**
`deepseek/deepseek-v4.1-flash-1017-free`, a text model. Measured from GitHub's runners:

    GET /v1/models  → 1 model
    POST /v1/chat/completions with an image, per model:
      gemini-2.5-flash            → 403 Forbidden (request id …)
      google/gemini-2.5-flash     → 403
      qwen/qwen3-vl-plus          → 403
      openai/gpt-4o-mini          → 403
      moonshotai/kimi-k3.1-pro    → 403

A 403 from the vendor (not a 404 "no such model") means the account is not entitled to those
models. No amount of code can read a photograph through a text-only model, so the operator has to
either top up / buy access on tokenrouter, or use a free vision key elsewhere.

**What does work, and is now proven end to end:** the free model does the language half. With the
ceiling raised to 6000 tokens (it spent 1500 on thinking and returned nothing before), it produced
real corrections on all three pages, e.g. «اسیب»→«آسیب» (0.98), «میتوان»→«می‌توان» (0.95),
«بایتها»→«بایت‌ها» (0.9), «سخنهای»→«سخن‌های» (0.95), «اندران»→«اندر این» (0.95, citing the
Rudaki line). Latest report: `.reads/report/report.md` (also on the `reading-report` branch).

Pipeline notes: `/v1/models` reflects *entitlement*, not the public catalogue — 161 models exist on
the site, one is callable. The bench must therefore probe, not assume, and must state the blocker
rather than fail silently; it now does both.

---

# Round 16 — what is done, and exactly where to continue

## The pipeline now works on the three real photos (measured, not claimed)

`prepareProviderFiles` → `splitLargeImages` → `detectLineBoxes` → `planLineParts` (the code the
grader actually calls) produces:

| page | line boxes | parts | px per line |
|---|---|---|---|
| `0fbceb1c5fee45358cf3f8228ab54129.jpg` (550×734, تفکر و سواد رسانه‌ای) | 13 | 4 | 130 |
| `233405_300.jpg` (540×720, computer exam) | 14 | 4 | 85 |
| `357025_274.jpg` (888×771, handwriting essay) | 9 | 3 | 200 |

Crops are in `.reads/parts/` and are readable by eye. Reproduce with:

    node tools/reading-bench/plumbing-test.cjs .reads/*.jpg

Four defects were found and fixed this round; each was invisible in code review and only showed up
when the real files were put through the real functions:

1. **`detectLineBoxes` returned 0 lines on all three photos** — it binarised at a fixed luminance of
   150. Ported `inkMaskFromLocalMean` (integral-image local mean) into `lib/server/line-parts.ts`.
2. **`ruleRows` deleted the handwriting** — the fraction test alone marked every dense row as a table
   rule (a synthetic handwriting page then yielded 0 lines, which the test suite caught). A rule is
   now a *thin* row (≤3 px) that is wide, measured across the paper span only.
3. **`planLineParts` packed a whole page into one image** — it stopped only at the pixel budget, and a
   0.4 MP photo fits. The "line mode" was sending the original photo back. Now it targets ~4 lines
   per part, at least 2 parts, and `MAX_LINE_PARTS` still bounds the total.
4. **A part reached one line *up* into the previous group** and the pixels it swallowed were
   overwritten by the part above with no trace in the line count. Overlap is now downward only.

`npx tsc --noEmit` clean; `npm test` 308/308.

## Hand readings of the crops (for the comparison table the user asked for)

These are what my own eyes read in `.reads/parts/*.jpg`. Uncertain words are marked `؟`. **None of
this has been through a model**, because no API key exists in the sandbox — do not present it as a
model result.

### `0fbceb1c5fee45358cf3f8228ab54129.jpg` — «امتحان نهایی درس دوم» (تفکر و سواد رسانه‌ای)
- س۱: «خرده‌فرهنگ‌ها را به همراه یک نمونه بنویسید.» / «۲ـ کارکرد رسانه‌ها را در … بنویسید.»
- س۲: «۵ـ شکل مقابل را در نظر بگیرید و مثل شکل قبل … گام موجود در … نتیجه‌گیری کنید.»؟ (متن به‌شدت خط‌خورده است)
- س۳: «الف) پاسخ‌های زیر را …»
- س۴: «مؤلفه‌های رسانه‌ای و انواع …»
- س۵: «سواد رسانه / سال خرد و بزرگ / …» (ستون‌های جدول)
- س۶: «درآمد / «آسیب» / فراغت؟» … جدول پنج‌ستونی
- سطر جواب: «بی‌سوادی رسانه‌ای، مصرف بی‌قید و شرط، …»؟

### `233405_300.jpg` — کامپیوتر (میکروکنترلر)
- «۴ـ میکروکنترلر ۸۰۵۱ حداکثر چقدر حافظه خارجی را می‌تواند آدرس‌دهی کند؟»
- «پاسخ: ۶۴ کیلوبایت»؟ ثم «بالاترین حافظه در آدرس‌دهی داده‌ای …»
- نمودار: «RAM و ROM فوق» → «انتقال به‌طور مستقیم» → «۸۰۵۱»
- «الف) اگر یکی از جای‌ها میکروکنترلر ۸۰۵۱ …»

### `357025_274.jpg` — انشای دست‌نویس
- «ایران همیشه در یاد من سخن‌های رودکی می‌ماند»
- «هیچ شادی نیست اندران جهان / بهتر از دیدار روی دوستان»
- «خیلی خوشحال شدم از بازگشت»
- «به وطن خودم یعنی ایران زمین»
- «و امیدوارم که خداوند یار …»؛ «دیگر به کسی …»

## What is wired for TokenRouter (uncommitted work is now committed)

- Provider id + label + base URL (`https://api.tokenrouter.com/v1`) + traits + model discovery +
  `RECOMMENDED_MODELS.tokenrouter`; `components/api-connection.tsx` entry added (tsc clean).
- Model discovery for TokenRouter deliberately **keeps text-only models** for text-only tools;
  grading itself still requires a vision-capable model.
- `TEXT_ONLY_BY_DESIGN` + `isTextOnlyByDesign()` in `lib/server/vision-capability.ts`.
- The grading route no longer makes an image-blind vocabulary-review call. A local lexicon miss
  stays verbatim, gets a question-level review flag, and is checked against the source image by the
  teacher; no `NOMREH_REVIEW_MODEL` / `NOMREH_REVIEW_PROVIDER` setting is needed.

## Next steps, in order

1. **A live run needs the user's key.** No key in the sandbox. When it arrives, put it in the panel
   (TokenRouter) and select a vision model; unknown-word review is local and does not need a second key/model.
2. **Second page of the essay** (`357025_274-3` shows the poem continuing) — the poem's second line
   is misread by me as «سخن‌های» in `357025_274-1`; the crop boundary sits inside a word.
3. **`0fbceb…` is the weakest page**: the teacher's cross-outs cross the questions, and my reading of
   questions 2–4 is guesswork. A dedicated mode for strikethrough (detect long straight ink runs at
   a shallow angle and mask them) is the honest next experiment, not a bigger model.
4. **Nothing in the app writes `.reads/handoff.md`'s findings into the UI yet.** If the user wants
   the per-mode comparison table as a deliverable file, generate it from
   `tools/reading-bench/` rather than by hand.
