/** What an item hides when it is worn, read the way the engine reads it: shared by hides-replaces and hides-coverage. */
import type { NormalizedItem } from "../types.js";

const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);

/**
 * A version's hides and replaces as written, own category included. Its overrideHides / overrideReplaces, when they
 * list anything, stand in for the item's lists. `mainFile` picks the version; without one, or with no version of that
 * name, they are the item's own lists.
 */
export function listsOf(item: NormalizedItem, mainFile?: string): { hides: string[]; replaces: string[] } {
  const version = mainFile === undefined ? undefined : item.representations?.find((representation) => representation.mainFile === mainFile);
  const overrideHides = list(version?.overrideHides);
  const overrideReplaces = list(version?.overrideReplaces);
  return { hides: overrideHides.length ? overrideHides : list(item.hides), replaces: overrideReplaces.length ? overrideReplaces : list(item.replaces) };
}

/**
 * Whether the engine hides the base hands by default: under an upper body, or an item that hides the upper body,
 * unless removesDefaultHiding lists hands (unity-explorer Wearable.GetHidingList).
 */
export function hidesHandsByDefault(item: NormalizedItem, hidden: string[]): boolean {
  const upperBody = item.category === "upper_body" || hidden.includes("upper_body");
  return upperBody && !list(item.removesDefaultHiding).includes("hands");
}

/**
 * The slots and body parts a body shape's version hides: its lists (see listsOf), replaces (deprecated by ADR-239)
 * counted as hidden, the hands the engine hides by default under an upper body, and never the item's own category.
 * The engine adds hides of its own on top (the base body under a skin), which are not part of this list.
 */
export function hiddenBy(item: NormalizedItem, mainFile?: string): string[] {
  const { hides, replaces } = listsOf(item, mainFile);
  const hidden = new Set([...hides, ...replaces]);
  if (item.category) hidden.delete(item.category);
  if (hidesHandsByDefault(item, [...hidden])) hidden.add("hands");
  return [...hidden];
}

/** Slot names as creators read them in the Builder: "top_head" is "top head". */
export const slotLabel = (slot: string): string => slot.replaceAll("_", " ");

/** "a", "a and b", "a, b and c". */
export function listed(names: string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
