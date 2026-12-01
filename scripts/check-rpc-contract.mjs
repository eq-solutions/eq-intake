#!/usr/bin/env node
/**
 * Fails when the code calls a database function that is not live where it is
 * needed, according to the snapshot in scripts/rpc-contract.json.
 *
 *   node scripts/check-rpc-contract.mjs                  check (CI)
 *   node scripts/check-rpc-contract.mjs --sql            print the read-only query to run on each project
 *   node scripts/check-rpc-contract.mjs --apply f.json   update the snapshot from query results
 *                                                        f.json: { "ehow": ["eq_queue_list", ...], ... }
 *
 * This never connects to a database. It is only as fresh as the snapshot: a
 * function dropped live goes unnoticed until the snapshot is refreshed.
 * It checks function names only, not arguments, grants or tables.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOT = join(ROOT, "scripts", "rpc-contract.json");
const SOURCE_ROOTS = ["eq-platform/packages", "edge-functions", "supabase/functions", "scripts"];
const SKIP_DIRS = new Set(["node_modules", "dist", "test", "tests", ".generated"]);
const SKIP_FILES = /(\.test\.|\.d\.ts$|^mock-|^check-rpc-contract)/;
const STALE_AFTER_DAYS = 14;

/** Function names called in one source file, plus calls whose name is not a literal. */
export function scanSource(text) {
  // Whole-line comments only. Stripping inline comments needs a real parser.
  const code = text
    .split("\n")
    .map((line) => (/^\s*(\/\/|\/\*|\*)/.test(line) ? "" : line))
    .join("\n");
  const names = [...code.matchAll(/\brpc\b\)?\s*\(\s*(['"`])([A-Za-z0-9_]+)\1/g)].map((m) => m[2]);
  // `.rpc(someVariable` — the check cannot know which function that is.
  const dynamic = [...code.matchAll(/\.rpc\b\)?\s*\(\s*(?![\s'"])([^,)]+)/g)].map((m) => m[1].trim());
  return { names, dynamic };
}

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* sourceFiles(path);
    } else if (/\.(ts|tsx|mjs|js)$/.test(entry.name) && !SKIP_FILES.test(entry.name)) {
      yield path;
    }
  }
}

export function scanRepo(root = ROOT) {
  const calls = new Map(); // name -> Set of files
  const dynamic = new Map(); // file -> count
  for (const sourceRoot of SOURCE_ROOTS) {
    for (const path of sourceFiles(join(root, sourceRoot))) {
      const file = relative(root, path).replaceAll("\\", "/");
      const found = scanSource(readFileSync(path, "utf8"));
      for (const name of found.names) {
        if (!calls.has(name)) calls.set(name, new Set());
        calls.get(name).add(file);
      }
      if (found.dynamic.length) dynamic.set(file, found.dynamic.length);
    }
  }
  return { calls, dynamic };
}

/** Pure comparison of what the code calls against the snapshot. */
export function compare({ calls, dynamic }, snapshot) {
  const problems = [];
  const gaps = [];
  for (const [name, files] of calls) {
    const entry = snapshot.functions[name];
    const where = [...files].join(", ");
    if (!entry) {
      problems.push(`${name}: called in ${where} but not in the snapshot. Check it live, then add it.`);
      continue;
    }
    const required = entry.requiredOn ?? snapshot.defaultRequiredOn;
    const missing = required.filter((p) => !entry.liveOn.includes(p));
    if (missing.length && !entry.knownGap) {
      problems.push(`${name}: not live on ${missing.join(", ")} (called in ${where}).`);
    } else if (!missing.length && entry.knownGap) {
      problems.push(`${name}: now live everywhere it is required. Remove its knownGap.`);
    } else if (missing.length) {
      // A known gap covers only the projects it was recorded against.
      const unexpected = missing.filter((p) => !entry.knownGap.missingOn.includes(p));
      if (unexpected.length) {
        problems.push(`${name}: newly missing on ${unexpected.join(", ")} (called in ${where}).`);
      } else {
        gaps.push(`${name}: missing on ${missing.join(", ")} — ${entry.knownGap.why}`);
      }
    }
  }
  for (const name of Object.keys(snapshot.functions)) {
    if (!calls.has(name)) problems.push(`${name}: in the snapshot but no longer called. Remove it.`);
  }
  for (const [file, count] of dynamic) {
    const allowed = snapshot.dynamicCallsAllowed[file] ?? 0;
    if (count > allowed) {
      problems.push(`${file}: ${count} rpc call(s) with a non-literal name (${allowed} allowed). Use a literal name.`);
    }
  }
  return { problems, gaps };
}

function query(names) {
  return `select distinct p.proname from pg_proc p
where p.proname = any(array[${names.map((n) => `'${n}'`).join(",")}])
order by 1;`;
}

function main(argv) {
  const snapshot = JSON.parse(readFileSync(SNAPSHOT, "utf8"));
  const scan = scanRepo();
  const names = [...scan.calls.keys()].sort();

  if (argv[0] === "--sql") {
    for (const [plane, ref] of Object.entries(snapshot.projects)) console.log(`-- ${plane}: ${ref}`);
    console.log(query(names));
    return 0;
  }

  if (argv[0] === "--apply") {
    const results = JSON.parse(readFileSync(argv[1], "utf8"));
    const missingPlanes = Object.keys(snapshot.projects).filter((p) => !Array.isArray(results[p]));
    if (missingPlanes.length) {
      console.error(`Results needed for every project. Missing: ${missingPlanes.join(", ")}`);
      return 1;
    }
    const functions = {};
    for (const name of names) {
      const liveOn = Object.keys(snapshot.projects).filter((p) => results[p].includes(name));
      functions[name] = { ...snapshot.functions[name], liveOn };
    }
    const next = { ...snapshot, checkedAt: new Date().toISOString().slice(0, 10), functions };
    writeFileSync(SNAPSHOT, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`Snapshot updated for ${names.length} functions. Run the check, then review the diff.`);
    return 0;
  }

  const { problems, gaps } = compare(scan, snapshot);
  const age = Math.floor((Date.now() - Date.parse(snapshot.checkedAt)) / 86_400_000);
  console.log(`${names.length} database functions called. Snapshot checked live ${snapshot.checkedAt}.`);
  if (age > STALE_AFTER_DAYS) console.log(`::warning::RPC snapshot is ${age} days old. Refresh it (--sql, --apply).`);
  if (gaps.length) console.log(`\nKnown gaps (${gaps.length}):\n- ${gaps.join("\n- ")}`);
  if (problems.length) {
    console.error(`\nFAILED (${problems.length}):\n- ${problems.join("\n- ")}`);
    return 1;
  }
  console.log("\nOK: no new gaps.");
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
