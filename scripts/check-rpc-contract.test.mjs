// node --test scripts/check-rpc-contract.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { compare, scanSource } from "./check-rpc-contract.mjs";

const scan = (names, dynamic = []) => ({
  calls: new Map(names.map((n) => [n, new Set(["a.ts"])])),
  dynamic: new Map(dynamic),
});
const snapshot = (functions) => ({ defaultRequiredOn: ["one", "two"], dynamicCallsAllowed: {}, functions });
const problems = (s, snap) => compare(s, snap).problems;

test("finds literal calls across the shapes used in this repo", () => {
  const { names } = scanSource(`
    await sb.rpc("eq_a");
    await (client as unknown as X).rpc('eq_b', {});
    await adminClient.rpc(
      'eq_c',
      {})
    rpc("eq_d")
    // supabase.rpc('eq_commented')
     * supabase.rpc('eq_docblock')
  `);
  assert.deepEqual(names, ["eq_a", "eq_b", "eq_c", "eq_d"]);
});

test("reports a call whose name is not a literal", () => {
  assert.deepEqual(scanSource("sb.rpc(name, params)").dynamic, ["name"]);
  assert.deepEqual(scanSource('sb.rpc("eq_a", params)').dynamic, []);
});

test("passes when every call is live where required", () => {
  assert.deepEqual(problems(scan(["eq_a"]), snapshot({ eq_a: { liveOn: ["one", "two"] } })), []);
});

test("fails on a call the snapshot has never seen", () => {
  assert.match(problems(scan(["eq_new"]), snapshot({}))[0], /eq_new.*not in the snapshot/);
});

test("fails on a call missing from one project", () => {
  assert.match(problems(scan(["eq_a"]), snapshot({ eq_a: { liveOn: ["one"] } }))[0], /not live on two/);
});

test("respects requiredOn", () => {
  const snap = snapshot({ eq_a: { requiredOn: ["one"], liveOn: ["one"] } });
  assert.deepEqual(problems(scan(["eq_a"]), snap), []);
});

test("a known gap passes but does not cover a further project", () => {
  const entry = { liveOn: ["one"], knownGap: { missingOn: ["two"], why: "reason" } };
  assert.deepEqual(problems(scan(["eq_a"]), snapshot({ eq_a: entry })), []);
  const worse = snapshot({ eq_a: { ...entry, liveOn: [] } });
  assert.match(problems(scan(["eq_a"]), worse)[0], /newly missing on one/);
});

test("fails on a known gap that has been closed", () => {
  const snap = snapshot({ eq_a: { liveOn: ["one", "two"], knownGap: { missingOn: ["two"], why: "r" } } });
  assert.match(problems(scan(["eq_a"]), snap)[0], /Remove its knownGap/);
});

test("fails on a snapshot entry nothing calls", () => {
  assert.match(problems(scan([]), snapshot({ eq_old: { liveOn: [] } }))[0], /no longer called/);
});

test("fails on a new non-literal call", () => {
  assert.match(problems(scan([], [["b.ts", 1]]), snapshot({}))[0], /non-literal/);
});
