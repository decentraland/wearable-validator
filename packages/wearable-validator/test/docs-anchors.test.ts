import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { registry } from "../src/registry.js";
import { headingIds, linkedPages } from "../generate-docs-anchors.js";
import anchors from "./docs-anchors.json" with { type: "json" };

const known: Record<string, string[]> = anchors;

describe("docs anchors", () => {
  it("every check links to a page and a section that exist (run npm run gen:docs-anchors after the docs change)", () => {
    for (const check of registry) {
      const [page, section] = check.docs.split("#");
      assert.ok(known[page], `${check.name} links to ${page}, which is not in test/docs-anchors.json`);
      if (section !== undefined) assert.ok(known[page].includes(section), `${check.name} links to #${section}, which ${page} does not have`);
    }
  });

  it("the committed list covers exactly the pages the checks link to", () => {
    assert.deepEqual(Object.keys(known).sort(), linkedPages());
  });

  it("reads heading ids only, once each", () => {
    const html = '<div id="toc"><h2 class="x" id="hands">Hands</h2><h3 id="handwear">Handwear</h3><h2 id="hands">again</h2><p id="note"></p></div>';
    assert.deepEqual(headingIds(html), ["hands", "handwear"]);
  });
});
