/** S-04 Representations — an item renders only on the body shapes it ships a model for, and every listed file must exist. */
import { BodyShape } from "@dcl/schemas";
import { finding, type CheckDefinition, type CheckMeta, type Finding } from "../../../types.js";
import { UPLOADING } from "../../docs.js";

const meta: CheckMeta = { name: "representations", group: "files", rule: "S-04", docs: `${UPLOADING}#adding-another-representation` };

export const representations: CheckDefinition = {
  ...meta,
  title: "Representations",
  describe: "≥1 body-shape representation; mainFile and listed contents exist",
  explanation: "The item must include a model for the body shapes it supports, and every listed file must be present in the upload.",
  fix: "Use the canonical BaseMale/BaseFemale URNs and make sure every body shape you support has its model file inside the package, and that every file listed in the manifest actually exists — re-export the item from the Builder.",
  details:
    "Set-compares both directions: every file a representation lists must exist in the upload, and its mainFile must be among them. At least one representation is required, and each body shape must be the canonical BaseMale or BaseFemale URN.",
  measure: (ctx) => {
    const reps = ctx.item.representations ?? [];
    if (reps.length === 0) return undefined;
    const shapes = new Set(reps.flatMap((r) => r.bodyShapes.map((s) => (s === BodyShape.FEMALE ? "female" : s === BodyShape.MALE ? "male" : `unknown: ${s}`))));
    return `${shapes.size} body shape${shapes.size > 1 ? "s" : ""} (${[...shapes].join(", ")})`;
  },
  appliesTo: (ctx) => {
    if (ctx.inputKind === "glb" || ctx.inputKind === "png-set") return "bare inputs carry no representations metadata";
    if (ctx.metadataMode === "none") return "no metadata (representations live in the item metadata)";
    return true;
  },
  run: (ctx) => {
    const findings: Finding[] = [];
    const reps = ctx.item.representations ?? [];
    if (reps.length === 0) {
      findings.push(finding(meta, "error", "The item has no model for any body shape. Add a model for at least one of the two avatar body shapes (BaseMale, BaseFemale)."));
      return findings;
    }
    reps.forEach((rep, index) => {
      const where = rep.bodyShapes.join(", ") || `representation ${index + 1}`;
      // the message names the body shape as creators know it (BaseMale), `where` keeps the full id
      const version = rep.bodyShapes.map((shape) => String(shape).split(":").pop()).join(", ") || `model ${index + 1}`;
      if (rep.bodyShapes.length === 0) {
        findings.push(finding(meta, "error", `Model ${index + 1} of the item isn't assigned to a body shape. In the Builder, choose which body shape wears it, or both.`, { where: `representation ${index + 1}` }));
      }
      for (const shape of rep.bodyShapes) {
        if (!BodyShape.validate(shape)) {
          findings.push(finding(meta, "error", `"${shape}" isn't one of the body shapes Decentraland avatars have today. Assign the model to BaseMale, BaseFemale or both.`, { where, measured: String(shape), limit: `${BodyShape.MALE} or ${BodyShape.FEMALE}` }));
        }
      }
      if (!rep.contents.includes(rep.mainFile)) {
        findings.push(finding(meta, "error", `The "${version}" version uses "${rep.mainFile}" as its model, but that file isn't in its list of files. Upload the model for that body shape again.`, { where }));
      }
      if (!ctx.files.has(rep.mainFile)) {
        findings.push(finding(meta, "error", `The "${version}" version uses "${rep.mainFile}" as its model, but that file isn't in the item. Upload the model for that body shape again.`, { where }));
      }
      for (const content of rep.contents) {
        if (content !== rep.mainFile && !ctx.files.has(content)) {
          findings.push(finding(meta, "error", `The "${version}" version lists "${content}", but that file isn't in the item. Upload the item again with all its files.`, { where }));
        }
      }
    });
    return findings;
  }
};
