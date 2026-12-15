# Testing the pipeline without a model key

The question "does upload → read → score → report work?" is a question about *this* platform. It
should not be answerable only on a host that has a valid provider key, and a vendor outage should
not look like a broken product. These three pieces separate the two.

| Piece | What it is |
| --- | --- |
| `tools/grade-standin.cjs` | A local server that speaks the provider's request shape and answers with a grading result in the shape the platform's own normaliser validates. |
| `NOMREH_GRADE_STANDIN` | The environment variable that points the grading route at it: `NOMREH_GRADE_STANDIN=http://127.0.0.1:4870`. |
| `tools/pipeline-test.cjs` | Sign in, upload a sheet, grade it, poll the job, print what came back. |

## Run it

```sh
node tools/grade-standin.cjs &                    # terminal 1

NOMREH_GRADE_STANDIN=http://127.0.0.1:4870 \
NOMREH_DATA_DIR=/tmp/nomreh-test npm run build    # the variable is read by the built server

NOMREH_GRADE_STANDIN=http://127.0.0.1:4870 \
NOMREH_DATA_DIR=/tmp/nomreh-test PORT=3163 \
  node .next/standalone/server.js &               # terminal 2

node tools/pipeline-test.cjs \
  --base http://127.0.0.1:3163 \
  --sheet path/to/sheet.jpg                      # terminal 3
```

`--sheet` accepts a jpg, png or pdf. The script signs in as the sample teacher, uploads the sheet
through the product's own `/api/files`, starts a grading job through `/api/grade`, waits for the job
and prints the normalised result: score per question, confidence, flags, and whether the second
review ran.

## The importer, and the text layer (`tools/import-standin.cjs`, `tools/text-layer-test.cjs`)

Grading and *importing* are different calls and deserve different stand-ins. A grading result is a
judgement — there is no correct score to compute, so `grade-standin` answers with a plausible fixed
one and says so. Import is the opposite: when the platform sends a digital PDF's own text layer, the
correct answer **is** the text that arrived, so `tools/import-standin.cjs` genuinely converts the
document into the question list it describes. That makes the end-to-end run measure something — the
questions in the draft must be the questions in the file.

```sh
node tools/import-standin.cjs &                   # 127.0.0.1:4871

# Point a throwaway data directory at it. The provider's host is a database column, not an env var.
NOMREH_DATA_DIR=/tmp/nomreh-e2e NOMREH_SECRET_KEY=e2e-key \
  SEED_PROVIDER=kaya SEED_EGRESS_HOST=http://127.0.0.1:4871 npx tsx tools/seed-provider.ts

NOMREH_DATA_DIR=/tmp/nomreh-e2e NOMREH_SECRET_KEY=e2e-key PORT=3199 \
  node .next/standalone/server.js &

node tools/text-layer-test.cjs --base http://127.0.0.1:3199 --sheet exam.pdf
```

`text-layer-test.cjs` signs in as the sample teacher, uploads the PDF through `/api/files`, creates
its own draft exam through `/api/workspace` (a shared exam id would trip the 90-second "already read"
guard, which is correct behaviour and not what is being tested), starts the import, polls the job and
prints the steps, the questions and the warnings.

Measured on the operator's own paper (7 pages, digital): `pages: prose=[1,2,3,4] formula=[5,6,7]`,
then `reading: 4 page(s) as text, 3 page(s) as image, 22 image part(s) attached` — 16 questions in
the draft, and the four prose pages cost zero image tokens. The same run on a three-page image-only
PDF takes the vision path with all three pages (`letterShare` near zero → no text layer), and a file
that only claims to be a PDF is refused as `pdf-unreadable`, with the real reason in
`$NOMREH_DATA_DIR/import-log.txt`.

## What this proves, and what it does not

It proves that the parts after the model work: file storage, page preparation, the prompt, the
normaliser, the quality gate, the rubric arithmetic, the flag rules, the job polling, and the
review screen. It ran on a 7-page PDF and three photographs, including a page of handwriting.

It does **not** prove that any model reads handwriting well. The stand-in returns fixed, plausible
marks. A green run here means "the platform is wired correctly", not "the score is right" — that
still needs a real key and a real sheet.

## Safety

The route accepts the stand-in only as a plain-HTTP address on `127.0.0.1`, `localhost` or `::1`.
Anything else is refused, and the refusal is logged at start-up:

```
grade stand-in: http://127.0.0.1:4870
grade stand-in ignored: https://somewhere.example is not a plain-HTTP address on this machine
```

So a value that arrives through a misconfigured `.env` cannot turn the production grading path into
a detour. Unset the variable and the product behaves exactly as before.

## The teacher-side answer to "what did I get?"

The same run, opened in the review screen: the model's per-question marks, the rubric criteria per
question, the flagged sheet, and the second-pass verification all appear in the product's own
layout. Nothing in that screen knows where the result came from — which is the point.

One honest flag remains on a run with a stand-in: the vocabulary pass names words it does not know
(`«دانش‌آموز»`, `«آزمایشی»` — the stand-in's own wording), because the 100k-word lexicon does not
contain them. That flag is the product working as intended, not a failure of the test.

## Any model, any window

A big model grades a sheet in one call. A small one cannot, and the failure looks like a bad model
instead of a request that was too big: an 8k window refuses a seven-page PDF, and a 2k output budget
truncates the answer at question five — or the gateway refuses six images in one request and the run
dies with a 400 that says nothing about size.

The grading path now plans its calls (`lib/server/context-budget.ts`). There is no PDF page-count ceiling or whole-job wall-clock cutoff: pages are kept in order and grouped to the provider's per-request file/byte limits. Each model call has a 10-minute default timeout; the complete outbound job is planned against the server-wide 120-call/20-minute safety window and is refused before sending if it cannot fit.

| Setting | What it means | Default |
| --- | --- | --- |
| `NOMREH_CALL_INPUT_TOKENS` | context window to plan against; pages are grouped to fit it | the vendor's window |
| `NOMREH_CALL_OUTPUT_TOKENS` | answer budget per call; questions are grouped to fit it | `NOMREH_MAX_OUTPUT_TOKENS`, else 32768 |
| `NOMREH_MAX_PAGES_PER_CALL` | images per request; overrides the vendor table | the vendor's limit |
| `NOMREH_CALL_INTERVAL_MS` | pause between calls, for a rate-limited free tier | 0 |
| `NOMREH_IMAGE_TOKENS` | what one page image costs | 1200 |
| `NOMREH_QUESTION_TOKENS` | what one graded question costs in the answer | 260 |
| `NOMREH_MAX_CALLS` | refuse before sending if the complete job exceeds the shared outbound safety window | 120 |

`NOMREH_CALL_INPUT_TOKENS` defaults to a **vendor window table** (`vendorContextWindow`), not to zero:
zero used to mean "one call", which quietly made the default the one shape a small model cannot
serve. A vendor whose window is unknown is assumed to be 16k.

### The five failures a small model has, and the answer to each

| What goes wrong | What the path does |
| --- | --- |
| the pages do not fit the window | groups the pages; each group is a separate call |
| the answer does not fit the output budget | groups the questions; each answer is short enough to finish |
| the answer is still cut | keeps the questions that arrived whole, then asks only for the missing ones, one budget-sized group at a time |
| the provider accepts fewer images than the window allows | `NOMREH_MAX_PAGES_PER_CALL` / the vendor table splits the pages anyway |
| one provider call is slow | it may run for up to 10 minutes; polling continues without an overall job deadline |

Nothing unanswered is ever presented as a score. Every question a call did not reach stays `0` with a
critical flag that says it was not corrected and must be re-sent or checked by hand.

The second (audit) pass follows the same plan, so a model that needed splitting on the first pass is
not asked for everything on the second.

### Measured, end to end, on the operator's own 7-page PDF

All runs are the real route, the real normaliser, the real job polling; only the last hop is the
stand-in. The exam in runs 2–5 is a 9-question one built from the seeded workspace.

```
no limits                              → 1 call,  6 questions, 12.5/20
NOMREH_CALL_INPUT_TOKENS=6000          → 3 page-groups, 15/20, verified
NOMREH_CALL_OUTPUT_TOKENS=1000         → 2 question-groups, 12.5/20, verified
9 questions, output=1040, interval=300 → 3 question-groups, 8.5/12, all nine answered
9 questions, answer cut after 5        → 5 kept, 4 asked again, 7.5/12, no missing question
9 questions, 7 s per call, budget 20 s → 2 calls, question 9 named as not corrected
```

### The bug the last line found

The first attempt at the slow-model run returned **eight "the model gave no valid result for question
N"** flags — one per question of the two groups that were never reached, plus duplicates. Two
mistakes, both in this repository, not in any vendor:

1. **A call was normalised against the whole exam.** The normaliser's job includes flagging a
   question that is missing from an answer. In a split run every call is missing every question it
   was not asked, so a correct answer produced a critical flag per unasked question. Fixed by
   normalising each call against **its own question scope** and restoring the sheet's real total
   after the merge (`passScore` is zeroed per call for the same reason, and checked once at the end).
2. **The audit's answer was merged wholesale.** `mergeVerifiedResult` returns its own `questions`
   array, containing only what that audit was shown; joining those arrays dropped every later
   group's questions. Fixed by starting from the whole first pass, deduplicating by question id, and
   laying each audit answer over it — a blank audit answer never replaces a real one.

Both are pinned by tests (`tests/grading-truncation.test.ts`, `tests/context-budget.test.ts`). The
stand-in's `STANDIN_DELAY_MS` can still exercise slow polling, but there is no whole-job deadline that
trims later page groups. The server keeps working until every planned call finishes or a provider
call fails; that failure is reported on the job, and no partial grade is returned as complete.

The cut-answer run has its own switch, so the recovery path can be tested without a vendor:

```sh
STANDIN_TRUNCATE_AFTER=5 node tools/grade-standin.cjs   # reply with 5 questions, cut mid-JSON
STANDIN_DELAY_MS=3000    node tools/grade-standin.cjs   # take 3 s per call, like a real vision model
```

Known limit: the question **import** path (reading an exam paper into a draft) splits by pages but
not by question count, so a very small output budget can truncate a long exam there. That draft is
then shown for the teacher's confirmation before anything is graded, which is where a truncated read
becomes visible rather than silently wrong. Use `NOMREH_MAX_OUTPUT_TOKENS` to match the model, or
import the exam in two halves.
