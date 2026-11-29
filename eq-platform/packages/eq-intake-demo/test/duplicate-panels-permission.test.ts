import { describe, it, expect } from "vitest";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SiteAdvisoryPanel } from "../src/module/DuplicateMergePanel.js";
import { ContactAdvisoryPanel } from "../src/module/ContactDuplicateMergePanel.js";

// The test runner may compile the components' JSX to React.createElement.
(globalThis as { React?: typeof React }).React = React;

const noop = () => {};
const item = (id: string, verdict: string | null) => ({
  id, verdict, outcome: "match", candidate_name: id, matched_name: "Existing", matched_active: true,
});

function render(panel: unknown, canEditCanonical: boolean): string {
  const items = [item("waiting", null), item("answered", "same")];
  return renderToStaticMarkup(createElement(panel as React.FC<Record<string, unknown>>, {
    summary: { total: 2, recent_count: 0, recent_days: 7, pending: 1, decided: 1, matches: 2, ambiguous: 0, items },
    canEditCanonical,
    saving: {}, errors: {}, aiSuggest: {}, aiBusy: {}, aiErr: {},
    mergePreviews: {}, mergePreviewBusy: {}, mergeBusy: {}, mergeErrors: {}, merged: {},
    onAdjudicate: noop, onAskAi: noop, onPreviewMerge: noop, onCancelPreviewMerge: noop, onConfirmMerge: noop,
  }));
}

describe.each([["site", SiteAdvisoryPanel], ["contact", ContactAdvisoryPanel]])("%s duplicate answers", (_name, panel) => {
  it("shows the answer buttons to someone who can edit records", () => {
    const html = render(panel, true);
    for (const label of ["Different", "Unsure", "Ask Claude", "Change answer"]) expect(html).toContain(label);
    expect(html).not.toContain("Ask a manager or supervisor");
  });

  it("is read-only for everyone else", () => {
    const html = render(panel, false);
    for (const label of ["Different", "Unsure", "Ask Claude", "Change answer"]) expect(html).not.toContain(label);
    expect(html.match(/Ask a manager or supervisor to answer this/g)).toHaveLength(1);
    expect(html).toContain("Preview merge");
  });
});
