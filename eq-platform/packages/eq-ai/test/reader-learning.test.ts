import { describe, expect, it } from "vitest";
import { type Doc, type Field, type Read, buildRecipe, norm, runExperiment, toCsv } from "../../../scripts/reader-learning/experiment";

const fields: Field[] = [{ name: "po" }, { name: "supplier" }];
const mk = (n: number): Doc[] =>
  Array.from({ length: n }, (_, i) => ({ id: `d${i + 1}`, truth: { po: `PO${i + 1}`, supplier: "Acme Pty Ltd" } }));

// A fake reader that always misreads supplier as "Acme" unless the hint carries the correction.
const learner: Read = async (doc, hint) => ({
  po: doc.truth.po,
  supplier: hint.includes('correct value was "Acme Pty Ltd"') ? "Acme Pty Ltd" : "Acme",
});
const nonLearner: Read = async (doc) => ({ po: doc.truth.po, supplier: "Acme" });
const perfect: Read = async (doc) => ({ ...doc.truth });

describe("reader learning experiment", () => {
  it("norm ignores case, spacing and empties", () => {
    expect(norm("  Acme  PTY ")).toBe("acme pty");
    expect(norm(null)).toBe("");
  });

  it("passes when corrections cut the mistakes by half or more", async () => {
    const r = await runExperiment(mk(10), fields, "purchase order", learner);
    expect(r.testDocs).toHaveLength(7);
    expect(r.totalA).toBe(7);
    expect(r.totalB).toBe(0);
    expect(r.verdict).toBe("pass");
    expect(r.recipe).toContain("supplier");
  });

  it("fails when the recipe changes nothing", async () => {
    const r = await runExperiment(mk(10), fields, "purchase order", nonLearner);
    expect(r.totalA).toBe(7);
    expect(r.totalB).toBe(7);
    expect(r.verdict).toBe("fail");
  });

  it("is inconclusive when the plain read is already perfect", async () => {
    const r = await runExperiment(mk(10), fields, "purchase order", perfect);
    expect(r.verdict).toBe("inconclusive");
  });

  it("never scores the teaching documents", async () => {
    const r = await runExperiment(mk(10), fields, "purchase order", learner);
    expect(r.runA.map((s) => s.id)).not.toContain("d1");
    expect(r.teachDocs).toEqual(["d1", "d2", "d3"]);
  });

  it("needs enough documents", async () => {
    await expect(runExperiment(mk(3), fields, "x", perfect)).rejects.toThrow(/at least 4/);
  });

  it("recipe lists fields and quotes each mistake", () => {
    const text = buildRecipe("po", fields, [{ field: "supplier", readAs: "acme", shouldBe: "Acme Pty Ltd" }]);
    expect(text).toContain("- po");
    expect(text).toContain('was read as "acme"');
  });

  it("writes a csv with quoting", () => {
    const csv = toCsv([{ run: "A", doc: "d1", field: "supplier", read: 'a,"b"', truth: "x", ok: false }]);
    expect(csv).toContain('"a,""b"""');
    expect(csv.split("\n")[1]).toContain("NO");
  });
});
