# Document reader that learns from corrections: first version

Status: proposal, 2026-12-02. Nothing here is built.

## What it does

1. You drop in a PDF or photo.
2. AI suggests what type of document it is and which fields it found.
3. You tick, rename, fix or add fields.
4. It saves that as a **recipe** for that document type, for your company only.
5. The next document of that type is read with the recipe, and you fix less.

"Learning" means the recipe keeps your field list and past corrections and shows
them to the AI as examples. No model is trained. Deleting a recipe undoes it.

## Step 1: prove it learns, before building any screen

A script in this repo, run on one document type.

- **Input:** 10 real documents of one type, kept outside the repo, never committed.
  Send them to the AI only once Royce has agreed to that for this type.
- **Run A:** read all 10 with no recipe.
- **Run B:** correct documents 1 to 3, build the recipe, read documents 4 to 10.
- **Measure:** wrong or missing fields per document on 4 to 10, Run B against Run A.
- **Pass:** at least half as many fixes. **Fail:** stop here.
- **Output:** a spreadsheet of the values read, plus the two scores.
- **No database writes, no schema change, no deploy.**

## Step 2: only if step 1 passes

A screen in EQ Intake (in Shell): drop, review, correct, save recipe, export to
a spreadsheet.

| Piece | Where | Note |
|---|---|---|
| Review screen | eq-intake module, mounted by eq-shell | |
| Reading | eq-shell background function, as certificate import does | The browser relay limits requests to 512 KB and about 22 seconds, too small for scans |
| Recipe store | New per-company table | eq-shell tenant migration; never added from this repo |
| Spending limit | Per company, per day | Required before real use |
| Access | `intake.import` permission | Same gate as Intake today |

## Step 3: later, one decision at a time

Saving into records that already exist (assets, sites and so on), with your
approval on each document. A new kind of record needs its own build.

## What can be reused

| Have | State |
|---|---|
| AI read into a given list of fields (`AIProvider.extract`, `parsePhoto`) | In code. PDF path looks broken, see below |
| Certificate import: upload, background read, check, results | In Shell code. Not tested for this plan |
| Remembered spreadsheet column layouts | Live on SKS; 0 saved layouts on 2026-12-02 |
| Free-form fields, corrections as examples, recipes | Not found |

## Fix first

`eq-ai/src/anthropic.ts` `extract()` sends every file as an `image` block,
including `application/pdf`. The AI service expects PDFs as a `document` block,
so PDF reads through this path should be refused. Shell's vendored copy has the
same code, and certificate import calls it with PDFs. This comes from reading the
code; no request was sent to confirm it.

## Limits

- Reads most documents; handwriting and poor scans will need more fixes.
- Long PDFs may need splitting: one read returns at most 8192 tokens.
- Recipes are never shared between companies.

## Document type for the first test: supplier quotes

Chosen by Royce, 2026-12-02 (replacing supplier invoices the same day).

**eq-shell already reads supplier quotes.** Do not build a second reader.

| Found 2026-12-02 | Where |
|---|---|
| Reader (model call, PDF sent as a document) | `netlify/functions/_shared/supplier-quote-read-model.ts` |
| Line corrections | `netlify/functions/_shared/supplier-quote-edit.ts` |
| Scoring against known answers, run by hand | `scripts/supplier-quote-eval.ts` |
| Saved on SKS | 86 quotes, 222 lines, 15 suppliers (5 with 3 or more quotes) |
| Checked or corrected by a person | 1 line |
| Use of past corrections in later reads | Not found in the quote reader |

So the missing part is learning, and there are almost no corrections to learn
from yet. Proposed change to step 1:

1. Pick 10 saved quotes from suppliers with 3 or more.
2. Royce corrects what the reader got wrong. These are the right answers.
3. A script in **eq-shell** re-reads the later quotes with and without the earlier
   corrections for that supplier as examples, using the existing reader and scorer.
4. Same pass mark: at least half as many fixes.

Agreed by Royce 2026-12-02. The script is in
[eq-shell#3683](https://github.com/eq-solutions/eq-shell/pull/3683)
(`pnpm supplier-quote:learning`). Shell has no screen for editing quote lines,
so corrections are made in a spreadsheet the script writes. It only reads the
database, and nothing is sent to the AI service without `--send-to-ai`. It has
been run against invented data only.

## Result, header fields only (run 2026-12-03)

`eq-platform/scripts/reader-learning/run.ts` on 10 real supplier quotes, five
header fields each (quote number, supplier, date, total ex GST, person it is
addressed to). Quotes, answers and results are kept outside the repo.

| | Without corrections | With corrections |
|---|---|---|
| Wrong fields on quotes 4 to 10 (of 35) | 3 | 3 |

**Fail** against the pass mark (1.5 or fewer), so the learning recipe is not
being built for header fields.

- The three misses: an amount written without `.00` (same value), a shortened
  supplier name, and a phone number read along with a person's name.
- Quotes 1 to 3 produced one correction, about how a supplier's name is written.
  It applied to none of the three misses.
- Small sample. The right answers were typed up by Claude and not checked line by
  line by a person.
- One 9-page quote timed out three times at 120 seconds. The test used its first
  3 pages.
- **Not tested:** quote lines. The eq-shell script above (`pnpm
  supplier-quote:learning`) is the test for those.
