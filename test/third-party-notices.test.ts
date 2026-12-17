import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// A bump of a bundled package must not fail CI: the notices name no versions, so the file changes
// only when a package, a license text or a copyright line (for example a new year) changes.
const notices = readFileSync(new URL("../THIRD-PARTY-NOTICES.md", import.meta.url), "utf8");
const headings = notices.split(/\r?\n/).filter((l) => l.startsWith("## "));
const sections = notices.split(/^## /m).slice(1);

describe("THIRD-PARTY-NOTICES.md", () => {
  it("has no version in a heading, so a version bump does not change the file", () => {
    expect(headings.length).toBeGreaterThan(0);
    for (const h of headings) expect(h).not.toMatch(/\sv?\d+\.\d+\.\d+\S*$/);
  });

  it("has no version in the first line of an inlined notice", () => {
    expect(notices).not.toMatch(/^[^\n]+ v\d+\.\d+\.\d+$/m);
  });

  it("lists a package that two versions bring only one time", () => {
    expect(new Set(sections).size).toBe(sections.length);
  });

  it("has a section for the packages that the bundle needs", () => {
    expect(headings).toContain("## zod");
    expect(headings).toContain("## chart.js");
  });
});
