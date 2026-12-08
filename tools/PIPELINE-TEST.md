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
truncates the answer at question five.

The grading path now plans its calls (`lib/server/context-budget.ts`):

| Setting | What it means |
| --- | --- |
| `NOMREH_CALL_INPUT_TOKENS` | the context window to plan against; pages are grouped to fit it |
| `NOMREH_CALL_OUTPUT_TOKENS` | the answer budget; questions are grouped to fit it |
| `NOMREH_IMAGE_TOKENS` | what one page image costs (default 1200) |
| `NOMREH_QUESTION_TOKENS` | what one graded question costs in the answer (default 260) |
| `NOMREH_MAX_CALLS` | refuse, with the count, rather than buy more calls than this (default 12) |

With none of them set, it is exactly one call — the behaviour the product always had. With both set,
the plan is the product of the two groupings, the answers are normalised separately and then merged,
and the merge follows evidence rather than order: a call that never saw a page returns a blank
transcript for its questions, and that blank never overrides the call that did see it. Two equally
confident answers with different marks are reported as a flag, never silently resolved.

The second (audit) pass follows the same plan, so a model that needed splitting on the first pass is
not asked for everything on the second.

Verified end to end with the stand-in, on the operator's own 7-page PDF:

```
no limits            → 1 call,  6 questions, 12.5/20
NOMREH_CALL_INPUT_TOKENS=6000  → 3 page-groups, 15/20, verified
NOMREH_CALL_OUTPUT_TOKENS=1000 → 2 question-groups, 12.5/20, verified
```

Known limit: the question **import** path (reading an exam paper into a draft) splits by pages but
not by question count, so a very small output budget can truncate a long exam there. That draft is
then shown for the teacher's confirmation before anything is graded, which is where a truncated read
becomes visible rather than silently wrong. Use `NOMREH_MAX_OUTPUT_TOKENS` to match the model, or
import the exam in two halves.
