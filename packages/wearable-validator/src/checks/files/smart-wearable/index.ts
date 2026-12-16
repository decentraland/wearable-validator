/** S-11 Smart wearable — a scene bundle runs code on every wearer's client, so it must be complete, permission-scoped and within the video cap. */
import { RequiredPermission } from "@dcl/schemas";
import { mb } from "../../../logic/bytes.js";
import { isSmartWearable, readScene, resolveMain, sceneFiles } from "../../../logic/smart-wearable.js";
import { finding, type CheckDefinition, type CheckMeta, type Finding } from "../../../types.js";
import { SMART } from "../../docs.js";

const meta: CheckMeta = { name: "smart-wearable", group: "files", rule: "S-11", docs: SMART };

const PERMISSION_VALUES: Set<string> = new Set(Object.values(RequiredPermission));

export const smartWearable: CheckDefinition = {
  ...meta,
  title: "Smart wearable",
  describe: "scene bundle complete, permissions allowlisted, video within limits, no stray empty files",
  explanation: "Smart wearables must include a complete scene bundle, request only allowed permissions, and keep the preview video under 250 MB.",
  fix: "Include the complete scene bundle (scene.json + code), request only allowed permissions, and keep the preview video under 250 MB.",
  details: "Checks each scene bundle is complete (every scene.json, at the root or in a body shape's folder, with its main script beside it), requested permissions are in the allowed set, video files stay under the cap (by size — never decoded), and reports stray zero-byte files.",
  measure: (ctx) => (ctx.emptyFiles.length > 0 ? `${ctx.emptyFiles.length} empty files` : undefined),
  appliesTo: (ctx) =>
    isSmartWearable(ctx) || ctx.emptyFiles.length > 0 ? true : "not a smart wearable (no scene.json, game.js bundle, or requiredPermissions) and no empty files",
  run: (ctx) => {
    const findings: Finding[] = [];
    for (const path of ctx.emptyFiles) {
      findings.push(
        finding(meta, "error", `"${path}" is an empty file. Empty files make publishing fail, so it was skipped in this review. Remove it from the zip.`, { where: path })
      );
    }
    if (!isSmartWearable(ctx)) return findings;

    const scenes = sceneFiles(ctx);
    if (scenes.length === 0) findings.push(finding(meta, "error", "This looks like a smart wearable, but it has no scene.json, the file that describes its scene. Run \"npm run pack\" in the project folder and upload the smart-wearable.zip it creates."));
    const scenePermissions: string[] = [];
    for (const scenePath of scenes) {
      const scene = readScene(ctx, scenePath);
      if (!scene) {
        findings.push(finding(meta, "error", `"${scenePath}" can't be read as a scene description. Fix it in the project, run "npm run pack" in its folder and upload the smart-wearable.zip it creates.`, { where: scenePath }));
        continue;
      }
      const { main, requiredPermissions } = scene;
      const mainPath = typeof main === "string" && main !== "" ? resolveMain(scenePath, main) : undefined;
      if (typeof main !== "string" || main === "") {
        findings.push(finding(meta, "error", `"${scenePath}" doesn't say which script to run: its "main" field is missing or empty. Set "main" to the compiled script of the project (for example bin/index.js), run "npm run pack" in the project folder and upload the smart-wearable.zip it creates.`, { where: scenePath }));
      } else if (!mainPath || !ctx.files.has(mainPath)) {
        findings.push(finding(meta, "error", `"${scenePath}" runs the script "${main}", but that file isn't in the item. Run "npm run pack" in the project folder, which compiles the script, and upload the smart-wearable.zip it creates.`, { where: mainPath ?? main }));
      }
      if (Array.isArray(requiredPermissions)) scenePermissions.push(...requiredPermissions.filter((p): p is string => typeof p === "string"));
    }

    const permissions = new Set([...(ctx.item.requiredPermissions ?? []), ...scenePermissions]);
    for (const permission of permissions) {
      if (!PERMISSION_VALUES.has(permission)) {
        findings.push(
          finding(meta, "warning", `The smart wearable asks for the permission "${permission}", which isn't one of the standard ones (${[...PERMISSION_VALUES].join(", ")}). A curator will review why it needs it.`, {
            where: "requiredPermissions",
            data: { permission }
          })
        );
      }
    }

    const videoLimit = ctx.manifest.fileSize.smartWearableVideoBytes;
    for (const [path, bytes] of ctx.files) {
      if (path.endsWith(".mp4") && bytes.length > videoLimit) {
        findings.push(
          finding(meta, "error", `The video "${path}" is ${mb(bytes.length)} MB and the maximum is ${mb(videoLimit)} MB. Compress it or make it shorter.`, {
            where: path,
            measured: bytes.length,
            limit: videoLimit
          })
        );
      }
    }
    return findings;
  }
};
