/** S-01 File format — the engine loads self-contained models (GLB, or glTF with everything embedded); facial features are PNG sets, so anything else never renders. */
import { isGlb, readSelfContainedGltf } from "../../../logic/gltf.js";
import { decodePngSafe, imageDimensions, isPngBytes, isPowerOfTwo } from "../../../logic/images.js";
import { isFacial } from "../../../logic/facial.js";
import { manifest } from "../../../manifest/index.js";
import { modelFileCandidates } from "../../../logic/model-files.js";
import { finding, type CheckContext, type CheckDefinition, type CheckMeta, type Finding, type Severity } from "../../../types.js";
import { WEARABLES } from "../../docs.js";

const meta: CheckMeta = { name: "file-format", group: "files", rule: "S-01", docs: `${WEARABLES}#building-3d-models-for-wearables` };

function facialPngFindings(ctx: CheckContext, path: string): Finding[] {
  const out: Finding[] = [];
  const f = (severity: Severity, message: string, extra?: Partial<Finding>) => out.push(finding(meta, severity, message, { where: path, ...extra }));
  const bytes = ctx.files.get(path);
  if (!bytes) return out; // representations (S-04) reports missing files
  if (!path.endsWith(".png") || !isPngBytes(bytes)) {
    f("error", `"${path}" has to be a PNG. Eyes, eyebrows and mouth are made only of PNG images, without a 3D model.`);
    return out;
  }
  const max = ctx.manifest.textures.facialMaxSize;
  // the header decides before any pixel is decoded: an oversized texture is never inflated
  const header = imageDimensions(bytes);
  if (header && (header.width > max || header.height > max)) {
    f("error", `"${path}" is ${header.width}×${header.height}, and images for eyes, eyebrows and mouth can be at most ${max}×${max}. Resize it.`, {
      measured: `${header.width}×${header.height}`,
      limit: `${max}×${max}`
    });
    return out;
  }
  const img = decodePngSafe(bytes);
  if (!img) {
    f("error", `"${path}" can't be opened as a PNG. Export it again as a standard PNG.`);
    return out;
  }
  if (img.width !== img.height) {
    f("error", `"${path}" is ${img.width}×${img.height}, and images for eyes, eyebrows and mouth have to be square. Export it with the same width and height.`, { measured: `${img.width}×${img.height}` });
  } else if (!isPowerOfTwo(img.width)) {
    // texture-size gives this warning for textures inside a model, but it does not run on a PNG set (no model to read)
    f("warning", `"${path}" is ${img.width}×${img.height}. Sizes that are a power of two per side, such as 256, 512 or 1024 pixels, load faster and use less memory. Resize it to one of them.`, {
      measured: `${img.width}×${img.height}`
    });
  }
  if (img.width > max || img.height > max) {
    f("error", `"${path}" is ${img.width}×${img.height}, and images for eyes, eyebrows and mouth can be at most ${max}×${max}. Resize it.`, {
      measured: `${img.width}×${img.height}`,
      limit: `${max}×${max}`
    });
  }
  if (img.channels !== 4 && img.channels !== 2) {
    f("error", `"${path}" has a solid background. Eyes, eyebrows and mouth need a transparent background to be drawn on the face. Export it as a PNG with transparency.`);
  }
  return out;
}

export const fileFormat: CheckDefinition = {
  ...meta,
  title: "File format",
  describe: ".glb (or a self-contained .gltf) for models; facial features are square PNG sets with alpha",
  explanation:
    "Wearables must be exported as a single .glb file (a .gltf works too when everything is embedded in it). Eyebrows, eyes and mouth items are PNG images with a transparent background instead of a 3D model.",
  fix: "In Blender: File → Export → glTF 2.0, format 'glTF Binary (.glb)'. For eyebrows/eyes/mouth, export a square PNG with a transparent background instead.",
  details:
    `Reads the model files' magic bytes — a real GLB starts with the 'glTF' header; a .gltf must embed every buffer and image (data: URIs), since a file it names elsewhere cannot be loaded from the item. Facial-feature categories route to the PNG path instead (square, ≤${manifest.textures.facialMaxSize}×${manifest.textures.facialMaxSize}, alpha channel; a size that is not a power of two warns, since texture-size does not run without a model) and skip every mesh rule.`,
  measure: (ctx) => {
    const models = [...ctx.files.keys()].filter((p) => p.endsWith(".glb") || p.endsWith(".gltf"));
    return models.length > 0 ? `${models.length} model file${models.length > 1 ? "s" : ""}` : undefined;
  },
  run: (ctx) => {
    const findings: Finding[] = [];
    if (isFacial(ctx)) {
      const paths = new Set<string>();
      const reps = ctx.item.representations ?? [];
      if (reps.length > 0) {
        for (const rep of reps) {
          paths.add(rep.mainFile);
          for (const content of rep.contents) if (content.endsWith(".png")) paths.add(content);
        }
      } else {
        for (const path of ctx.files.keys()) if (path.endsWith(".png")) paths.add(path);
      }
      // The thumbnail and rarity image have their own rules (S-06 / S-05).
      paths.delete(ctx.item.thumbnailPath ?? "thumbnail.png");
      paths.delete(ctx.item.rarityImagePath ?? "image.png");
      for (const path of [...paths].sort()) findings.push(...facialPngFindings(ctx, path));
      return findings;
    }

    const candidates = modelFileCandidates(ctx);
    if (candidates.length === 0) {
      findings.push(finding(meta, "error", "No model file found — the item needs a .glb model (glTF 2.0 binary)."));
      return findings;
    }
    for (const path of candidates) {
      const bytes = ctx.files.get(path);
      if (path.endsWith(".gltf")) {
        // published items use .gltf with everything embedded; one that names other files cannot be loaded from the item
        try {
          if (bytes) readSelfContainedGltf(bytes);
        } catch (error) {
          findings.push(finding(meta, "error", `"${path}" cannot be used: ${error instanceof Error ? error.message : "it is not a valid glTF"}.`, { where: path }));
        }
        continue;
      }
      if (!path.endsWith(".glb")) {
        findings.push(finding(meta, "error", `Model file "${path}" must be a .glb (glTF 2.0 binary).`, { where: path }));
        continue;
      }
      if (bytes && !isGlb(bytes)) {
        findings.push(
          finding(meta, "error", `"${path}" has the .glb extension, but it isn't a GLB file. Renaming a file doesn't convert it: export the model again as glTF Binary (.glb).`, { where: path })
        );
      }
    }
    return findings;
  }
};
