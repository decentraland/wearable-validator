/**
 * Reads every creator-docs page the checks link to and writes test/docs-anchors.json: the heading ids each page
 * has today. A test holds every check's `docs` link to that list, so a link to a section that does not exist fails
 * without the suite going online. Run `npm run gen:docs-anchors` after the docs change, or when a check links to a
 * new section; a page that does not answer, or a link whose section is gone, fails here.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { registry } from "./src/registry.js";

const OUT = join(import.meta.dirname, "test", "docs-anchors.json");

/** The ids of a rendered page's headings, the only ones a link should point to. */
export function headingIds(html: string): string[] {
  return [...new Set([...html.matchAll(/<h[1-6]\b[^>]*\bid="([^"]+)"/g)].map((match) => match[1]))].sort();
}

/** Every page the checks link to, without its section. */
export function linkedPages(): string[] {
  return [...new Set(registry.map((check) => check.docs.split("#")[0]))].sort();
}

if (process.argv[1]?.endsWith("generate-docs-anchors.ts")) {
  const anchors: Record<string, string[]> = {};
  for (const page of linkedPages()) {
    const response = await fetch(page, { headers: { "user-agent": "wearable-validator docs-anchors" } });
    if (!response.ok) throw new Error(`${page} answered ${response.status}. Fix the link in src/checks/docs.ts.`);
    anchors[page] = headingIds(await response.text());
  }
  const missing = registry.filter((check) => check.docs.includes("#") && !anchors[check.docs.split("#")[0]].includes(check.docs.split("#")[1]));
  if (missing.length) throw new Error(`These sections are not on their page: ${missing.map((check) => `${check.name} → ${check.docs}`).join(", ")}`);
  await writeFile(OUT, JSON.stringify(anchors, null, 2) + "\n");
  console.log(`wrote the headings of ${Object.keys(anchors).length} pages`);
}
