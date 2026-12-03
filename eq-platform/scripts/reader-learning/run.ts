/**
 * Step 1 of docs/document-reader-first-version.md. Run from eq-platform/:
 *
 *   pnpm tsx scripts/reader-learning/run.ts --dir <docs> --out <results> --type "<document type>" --confirm-send
 *
 * <docs> holds 10 documents of ONE type, kept OUTSIDE this repo, plus:
 *   fields.json          [{ "name": "po_number", "description": "optional" }, ...]
 *   01-anything.pdf      the document (.pdf .jpg .jpeg .png)
 *   01-anything.truth.json   { "po_number": "12345", ... }   the correct values, by hand
 * Documents are used in file-name order: the first 3 teach, the rest are scored.
 *
 * Sends the documents to the Anthropic API. Without --confirm-send it only
 * prints what it would do. Needs ANTHROPIC_API_KEY. Writes no database, deploys nothing.
 * Refuses a --dir or --out inside a git repo, so real documents cannot be committed.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { AnthropicProvider } from "../../packages/eq-ai/src/index.js";
import { type Doc, type Field, type Read, runExperiment, targetSchema, toCsv } from "./experiment.js";

const MEDIA: Record<string, string> = { ".pdf": "application/pdf", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png" };

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

function insideGitRepo(path: string): boolean {
  let dir = resolve(path);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return true;
    const up = dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
}

const TRIES = 2;

/** The error and everything underneath it, so "unknown" says what actually happened. */
function why(e: unknown): string {
  const parts: string[] = [];
  for (let x = e; x instanceof Error; x = x.cause) parts.push(x.message.slice(0, 300));
  return parts.join(" <- ") || String(e);
}

async function main(): Promise<number> {
  const dir = arg("dir");
  const out = arg("out");
  const docType = arg("type");
  if (!dir || !out || !docType) {
    console.error('Usage: --dir <docs> --out <results> --type "<document type>" [--confirm-send]');
    return 2;
  }
  for (const p of [dir, out]) {
    if (insideGitRepo(p)) {
      console.error(`Refusing: ${p} is inside a git repo. Keep real documents and results outside it.`);
      return 2;
    }
  }
  const fields: Field[] = JSON.parse(readFileSync(join(dir, "fields.json"), "utf8"));
  const files = readdirSync(dir)
    .filter((f) => MEDIA[extname(f).toLowerCase()])
    .sort();
  const docs: Doc[] = files.map((f) => {
    const truthFile = join(dir, f.replace(/\.[^.]+$/, ".truth.json"));
    if (!existsSync(truthFile)) throw new Error(`Missing ${truthFile}`);
    return { id: f, truth: JSON.parse(readFileSync(truthFile, "utf8")) };
  });

  console.log(`${docs.length} documents, ${fields.length} fields. First 3 teach, the rest are scored.`);
  if (process.argv.includes("--confirm-send") === false) {
    console.log("Dry run. Nothing sent. Add --confirm-send once Royce has agreed these documents may go to the AI.");
    return 0;
  }

  const provider = new AnthropicProvider({ timeoutMs: 120_000 }); // real PDFs can take longer than the 30s default
  const schema = targetSchema(fields);
  const read: Read = async (doc, hint) => {
    const bytes = readFileSync(join(dir, doc.id));
    const t0 = Date.now();
    const pass = hint.includes("Mistakes made") ? "with recipe" : "plain";
    // Saved reads let a rerun carry on where the last one stopped. A changed file or hint reads again.
    const saved = join(out, "reads", `${createHash("sha256").update(bytes).update(hint).digest("hex")}.json`);
    if (existsSync(saved)) {
      console.log(`  kept ${doc.id} (${pass}) from an earlier run`);
      return JSON.parse(readFileSync(saved, "utf8"));
    }
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await provider.extract({
          targetSchema: schema,
          documentTypeHint: hint,
          fileBase64: bytes.toString("base64"),
          mediaType: MEDIA[extname(doc.id).toLowerCase()]!,
        });
        console.log(`  read ${doc.id} (${pass}) in ${Math.round((Date.now() - t0) / 1000)}s`);
        mkdirSync(dirname(saved), { recursive: true });
        writeFileSync(saved, JSON.stringify(res.extracted));
        return res.extracted;
      } catch (e) {
        console.log(`  FAILED ${doc.id} (${pass}) try ${attempt}, ${Math.round((Date.now() - t0) / 1000)}s: ${why(e)}`);
        if (attempt === TRIES) throw e;
      }
    }
  };

  const result = await runExperiment(docs, fields, docType, read);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "values-read.csv"), toCsv(result.rows));
  const { rows: _rows, ...scores } = result;
  writeFileSync(join(out, "scores.json"), JSON.stringify(scores, null, 2));
  console.log(`Run A fixes: ${result.totalA}. Run B fixes: ${result.totalB}. ${result.verdict.toUpperCase()}: ${result.verdictReason}`);
  console.log(`Wrote ${join(out, "values-read.csv")} and ${join(out, "scores.json")}.`);
  return result.verdict === "fail" ? 1 : 0;
}

main().then((c) => process.exit(c), (e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(2);
});
