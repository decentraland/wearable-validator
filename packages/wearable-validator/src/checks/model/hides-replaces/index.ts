/**
 * M-12 Hides/replaces — the lists say what disappears when the item is worn. An item cannot hide itself, and a skin has
 * to hide the accessory slots the engine leaves visible on top of it (curators send skins back for it).
 */
import { hiddenBy, listed, listsOf, slotLabel } from "../../../logic/hides.js";
import { wearableGeometryOnly } from "../../../logic/wearable-only.js";
import { finding, type CheckContext, type CheckDefinition, type CheckMeta, type Finding } from "../../../types.js";
import { UPLOADING } from "../../docs.js";

const meta: CheckMeta = { name: "hides-replaces", group: "model", rule: "M-12", docs: `${UPLOADING}#overrides` };

/** One entry when every version gives the same answer, one per file otherwise; entries with nothing to say are dropped. */
function perVersion<T extends unknown[]>(ctx: CheckContext, of: (mainFile?: string) => T): { where?: string; values: T }[] {
  const files = [...new Set((ctx.item.representations ?? []).map((representation) => representation.mainFile))];
  const perFile = files.map((file) => ({ where: file, values: of(file) }));
  const same = perFile.every((entry) => entry.values.join() === perFile[0].values.join());
  const entries = perFile.length && !same ? perFile : [{ values: perFile[0]?.values ?? of() }];
  return entries.filter((entry) => entry.values.length > 0);
}

/** The slots a skin leaves visible, per version: one entry when every version hides the same, one per file otherwise. */
function skinGaps(ctx: CheckContext): { where?: string; missing: string[] }[] {
  const { skinMustHide } = ctx.manifest.hides;
  return perVersion(ctx, (mainFile) => {
    const hidden = hiddenBy(ctx.item, mainFile);
    return skinMustHide.filter((slot) => !hidden.includes(slot));
  }).map(({ where, values }) => ({ where, missing: values }));
}

export const hidesReplaces: CheckDefinition = {
  ...meta,
  title: "Hides/replaces",
  describe: "hides/replaces don't name the item's own category, and a skin hides every accessory slot.",
  explanation: "The hides list (Overrides in the Builder) says which slots and body parts disappear when the item is worn. An item cannot hide its own category, so that entry does nothing. A skin replaces the whole avatar: the engine hides the body, hair, facial hair, clothes, shoes and hand accessories under it, but a mask, eyewear, earring, tiara, top-head item, hat or helmet the player also wears is still drawn on top unless the skin hides those slots. Curators ask skins to hide all of them.",
  fix: "In the Builder, open the item, go to Overrides and edit the two lists, hidden body parts and hidden wearable categories. Remove the item's own category. For a skin, select mask, eyewear, earring, tiara, top head, hat and helmet (and every other option offered), then save and publish again.",
  details: "Reads each body shape's hides and replaces (its overrideHides / overrideReplaces when they list anything, otherwise the item's). The item's own category in either list warns. For a skin, each body shape's list (its overrideHides when it has any, otherwise hides, plus replaces) must contain every slot in hides.skinMustHide; the missing ones are named in a warning. Head, hands, hair, facial hair, upper body, lower body, feet and hand accessories are not required: the engine hides them under every skin.",
  categoryDependent: true,
  appliesTo: (ctx) => {
    const base = wearableGeometryOnly(ctx);
    if (base !== true) return base;
    if (ctx.metadataMode === "none") return "no metadata — hides/replaces come from the item manifest";
    return true;
  },
  measure: (ctx) => {
    const { hides, replaces } = listsOf(ctx.item, ctx.models[0]?.mainFile);
    return `hides ${hides.length} · replaces ${replaces.length}`;
  },
  run: (ctx) => {
    const findings: Finding[] = [];
    const category = ctx.category!;
    const selfIn = (key: "hides" | "replaces") => perVersion(ctx, (mainFile) => {
      const lists = listsOf(ctx.item, mainFile);
      return lists[key].includes(category) ? lists[key] : [];
    });
    for (const { where, values: hides } of selfIn("hides")) {
      findings.push(
        finding(meta, "warning",
          `${where ? `"${where}": ` : ""}the item is set to hide its own category, "${category}". An item can't hide itself, so this does nothing. In the Builder, under Overrides, unselect "${slotLabel(category)}" and save, and check that the item only hides what it covers.`,
          { where, measured: category, data: { category, hides } })
      );
    }
    for (const { where, values: replaces } of selfIn("replaces")) {
      findings.push(
        finding(meta, "warning",
          `${where ? `"${where}": ` : ""}the item is set to replace its own category, "${category}". An item can't replace itself, so this does nothing. In the Builder, under Overrides, unselect "${slotLabel(category)}" and save.`,
          { where, measured: category, data: { category, replaces } })
      );
    }
    if (category === "skin") {
      const required = ctx.manifest.hides.skinMustHide;
      for (const { where, missing } of skinGaps(ctx)) {
        const names = listed(missing.map(slotLabel));
        findings.push(
          finding(meta, "warning",
            `${where ? `"${where}": this` : "This"} skin does not hide ${names} (${missing.length} of the ${required.length} accessory slots a skin must hide). The engine hides the body and clothes under a skin, but not these slots, so ${missing.length === 1 ? "an item worn there" : "items worn there"} would be drawn on top of the skin. In the Builder, under Overrides, select ${names}.`,
            { where, measured: `${required.length - missing.length} of ${required.length} hidden`, limit: `all ${required.length}`, data: { category, missing } })
        );
      }
    }
    return findings;
  }
};
