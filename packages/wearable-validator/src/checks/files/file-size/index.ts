/** S-05 File size — every byte is downloaded by every avatar nearby, so the whole item has a per-category ceiling (ADR-246). */
import { mb, uniqueBytesTotal } from "../../../logic/bytes.js";
import { fileSizeLimit } from "../../../manifest/index.js";
import { modelFileCandidates } from "../../../logic/model-files.js";
import { finding, type CheckDefinition, type CheckMeta, type Finding } from "../../../types.js";
import { WEARABLES } from "../../docs.js";

const meta: CheckMeta = { name: "file-size", group: "files", rule: "S-05", docs: `${WEARABLES}#building-3d-models-for-wearables` };

export const fileSize: CheckDefinition = {
  ...meta,
  title: "File size",
  describe: "total size within the category limit (thumbnail + rarity image included)",
  explanation: "The full item — model, thumbnail and rarity image included — must stay under 3 MB (9 MB for skins) so it loads fast in-world.",
  fix: "Shrink textures first (biggest win): halve them (1024×1024 → 512×512) and re-bake. Then remove unused geometry and merge duplicated meshes. The thumbnail and rarity image count toward the limit too.",
  details:
    "Sums the actual file bytes — model, thumbnail and rarity image included (ADR-246), each identical file once, as the catalyst counts a deployment by unique content hash — against the per-category ceiling. There is no separate rule for the model alone: fileSize.modelHeadroomBytes and fileSize.emoteModelHeadroomBytes are both 0, so only the total counts. A non-zero headroom would hold the model that far under the ceiling.",
  measure: (ctx) => `${mb(uniqueBytesTotal(ctx.files.values()))} MB total`,
  categoryDependent: true,
  run: (ctx) => {
    const findings: Finding[] = [];
    const { fileSize: sizes } = ctx.manifest;
    const limit = fileSizeLimit(ctx.itemType, ctx.category);
    const label = ctx.itemType === "emote" ? "an emote" : ctx.category === "skin" ? "a skin" : "a wearable";

    // the Builder keeps a copy per body shape (male/x.glb, female/x.glb): the catalyst stores and counts one
    const total = uniqueBytesTotal(ctx.files.values());
    if (total > limit) {
      findings.push(
        finding(
          meta,
          "error",
          `The item is ${mb(total)} MB and the limit for ${label} is ${mb(limit)} MB. The thumbnail and the rarity image count too. Make the textures smaller or remove geometry.`,
          { measured: total, limit, data: { includesThumbnailAndRarityImage: true } }
        )
      );
    }

    // no per-model rule while the headroom is 0: the total above, thumbnail included, is the whole limit (curators' decision)
    const headroom = ctx.itemType === "emote" ? sizes.emoteModelHeadroomBytes : sizes.modelHeadroomBytes;
    if (headroom <= 0) return findings;
    const modelLimit = limit - headroom;
    for (const path of modelFileCandidates(ctx)) {
      const bytes = ctx.files.get(path);
      if (bytes && bytes.length > modelLimit) {
        findings.push(
          finding(
            meta,
            "error",
            `The model "${path}" is ${mb(bytes.length)} MB. It has to stay under ${mb(modelLimit)} MB to leave room for the thumbnail and the rarity image. Make the textures smaller or remove geometry.`,
            { where: path, measured: bytes.length, limit: modelLimit }
          )
        );
      }
    }
    return findings;
  }
};
