/**
 * Step 1 of docs/document-reader-first-version.md: does the reader make fewer
 * mistakes once it has seen corrections? Pure logic, no network, no files.
 * The AI call is passed in as `read`, so tests use a fake and the CLI (run.ts)
 * uses the real provider.
 *
 * "Recipe" = the field list plus the corrections made on the first documents,
 * written out as text and given to the AI as the document-type hint.
 * Nothing is trained.
 */

export interface Field {
  name: string;
  description?: string;
}

export interface Doc {
  /** File name, for the report only. */
  id: string;
  /** The correct values, written by a person. */
  truth: Record<string, string>;
}

export type Read = (doc: Doc, hint: string) => Promise<Record<string, unknown>>;

export interface Correction {
  field: string;
  readAs: string;
  shouldBe: string;
}

export interface DocScore {
  id: string;
  wrongFields: string[];
  count: number;
}

export interface ExperimentResult {
  /** Documents used to build the recipe (corrected by hand). */
  teachDocs: string[];
  /** Documents scored. */
  testDocs: string[];
  runA: DocScore[];
  runB: DocScore[];
  totalA: number;
  totalB: number;
  recipe: string;
  verdict: "pass" | "fail" | "inconclusive";
  verdictReason: string;
  /** Values read, for the spreadsheet output. */
  rows: { run: "A" | "B"; doc: string; field: string; read: string; truth: string; ok: boolean }[];
}

export const TEACH_COUNT = 3;
export const PASS_RATIO = 0.5;

/** Compare ignoring case, spacing and empties. */
export function norm(v: unknown): string {
  if (v === null || v === undefined) return "";
  return String(v).trim().toLowerCase().replace(/\s+/g, " ");
}

export function scoreDoc(doc: Doc, fields: Field[], got: Record<string, unknown>): DocScore {
  const wrongFields = fields.filter((f) => norm(got[f.name]) !== norm(doc.truth[f.name])).map((f) => f.name);
  return { id: doc.id, wrongFields, count: wrongFields.length };
}

export function corrections(doc: Doc, fields: Field[], got: Record<string, unknown>): Correction[] {
  return fields
    .filter((f) => norm(got[f.name]) !== norm(doc.truth[f.name]))
    .map((f) => ({ field: f.name, readAs: norm(got[f.name]) || "(blank)", shouldBe: doc.truth[f.name] ?? "" }));
}

export function baseHint(docType: string): string {
  return `Document type: ${docType}.`;
}

/** The recipe text: field list, then every correction made on the teaching documents. */
export function buildRecipe(docType: string, fields: Field[], learned: Correction[]): string {
  const list = fields.map((f) => `- ${f.name}${f.description ? `: ${f.description}` : ""}`).join("\n");
  const fixes = learned.length
    ? `\nMistakes made on earlier documents of this type. Do not repeat them:\n${learned
        .map((c) => `- ${c.field}: was read as "${c.readAs}", correct value was "${c.shouldBe}"`)
        .join("\n")}`
    : "";
  return `${baseHint(docType)}\nRead exactly these fields:\n${list}${fixes}`;
}

export function targetSchema(fields: Field[]): Record<string, unknown> {
  return {
    type: "object",
    properties: Object.fromEntries(fields.map((f) => [f.name, { type: "string", description: f.description ?? f.name }])),
  };
}

export async function runExperiment(docs: Doc[], fields: Field[], docType: string, read: Read): Promise<ExperimentResult> {
  if (docs.length < TEACH_COUNT + 1) throw new Error(`Need at least ${TEACH_COUNT + 1} documents, got ${docs.length}.`);
  const teach = docs.slice(0, TEACH_COUNT);
  const test = docs.slice(TEACH_COUNT);
  const rows: ExperimentResult["rows"] = [];

  // Run A: everything read with no recipe. The first documents' readings also show what needs correcting.
  const plain = baseHint(docType);
  const readA = new Map<string, Record<string, unknown>>();
  for (const d of docs) readA.set(d.id, await read(d, plain));

  const learned = teach.flatMap((d) => corrections(d, fields, readA.get(d.id) ?? {}));
  const recipe = buildRecipe(docType, fields, learned);

  // Run B: only the test documents, read with the recipe.
  const readB = new Map<string, Record<string, unknown>>();
  for (const d of test) readB.set(d.id, await read(d, recipe));

  const collect = (run: "A" | "B", d: Doc, got: Record<string, unknown>) => {
    for (const f of fields) {
      const ok = norm(got[f.name]) === norm(d.truth[f.name]);
      rows.push({ run, doc: d.id, field: f.name, read: norm(got[f.name]), truth: norm(d.truth[f.name]), ok });
    }
  };
  const runA = test.map((d) => {
    collect("A", d, readA.get(d.id) ?? {});
    return scoreDoc(d, fields, readA.get(d.id) ?? {});
  });
  const runB = test.map((d) => {
    collect("B", d, readB.get(d.id) ?? {});
    return scoreDoc(d, fields, readB.get(d.id) ?? {});
  });
  const totalA = runA.reduce((n, s) => n + s.count, 0);
  const totalB = runB.reduce((n, s) => n + s.count, 0);

  let verdict: ExperimentResult["verdict"];
  let verdictReason: string;
  if (totalA === 0) {
    verdict = "inconclusive";
    verdictReason = "The plain read made no mistakes on the test documents, so there is nothing to improve. Use harder documents.";
  } else if (totalB <= totalA * PASS_RATIO) {
    verdict = "pass";
    verdictReason = `Fixes fell from ${totalA} to ${totalB} (needed ${totalA * PASS_RATIO} or fewer).`;
  } else {
    verdict = "fail";
    verdictReason = `Fixes went from ${totalA} to ${totalB}; needed ${totalA * PASS_RATIO} or fewer. Stop here.`;
  }
  return { teachDocs: teach.map((d) => d.id), testDocs: test.map((d) => d.id), runA, runB, totalA, totalB, recipe, verdict, verdictReason, rows };
}

/** Spreadsheet text for the values read. */
export function toCsv(rows: ExperimentResult["rows"]): string {
  const esc = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return [["run", "document", "field", "read", "correct", "ok"], ...rows.map((r) => [r.run, r.doc, r.field, r.read, r.truth, r.ok ? "yes" : "NO"])]
    .map((r) => r.map(esc).join(","))
    .join("\n");
}
