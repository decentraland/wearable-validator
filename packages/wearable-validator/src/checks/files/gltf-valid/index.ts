/** S-02 glTF validity — a corrupt or truncated GLB never loads, so the container is verified byte by byte. */
import { isGlb } from "../../../logic/gltf.js";
import { isFacial } from "../../../logic/facial.js";
import { modelFileCandidates } from "../../../logic/model-files.js";
import { finding, type CheckDefinition, type CheckMeta, type Finding } from "../../../types.js";
import { WEARABLES } from "../../docs.js";

const meta: CheckMeta = { name: "gltf-valid", group: "files", rule: "S-02", docs: `${WEARABLES}#building-3d-models-for-wearables` };

const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_CHUNK_JSON = 0x4e4f534a; // "JSON"

// TODO(S-02): full glTF spec conformance via @dcl/gltf-validator-ts (severity policy in
// manifest.gltf) — this covers GLB container integrity + loader parse errors only.
function glbContainerFindings(path: string, bytes: Uint8Array): Finding[] {
  const out: Finding[] = [];
  const err = (message: string) => out.push(finding(meta, "error", message, { where: path }));
  if (bytes.length < 20) {
    err(`"${path}" is incomplete (${bytes.length} bytes), so it can't be loaded. The export or the upload was probably interrupted. Export the model again as glTF Binary (.glb) and upload it again.`);
    return out;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC) {
    err(`"${path}" isn't a valid GLB file, so it can't be loaded. Export the model again as glTF Binary (.glb). In Blender: File → Export → glTF 2.0, Format: glTF Binary.`);
    return out;
  }
  const version = view.getUint32(4, true);
  if (version !== 2) {
    err(`"${path}" was exported as glTF ${version}, and Decentraland only loads glTF 2.0. Export it again with a current version of your 3D tool.`);
  }
  const declaredLength = view.getUint32(8, true);
  if (declaredLength !== bytes.length) {
    err(`"${path}" is damaged: it should be ${declaredLength} bytes long, but the file is ${bytes.length} bytes. The export or the upload was probably interrupted. Export the model again.`);
  }
  let offset = 12;
  let first = true;
  while (offset + 8 <= bytes.length) {
    const chunkLength = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    if (offset + 8 + chunkLength > bytes.length) {
      err(`"${path}" is damaged: part of its data is missing at the end of the file. Export the model again.`);
      return out;
    }
    if (first) {
      if (chunkType !== GLB_CHUNK_JSON) {
        err(`"${path}" is damaged: its contents aren't in the order a GLB file needs. Export the model again as glTF Binary (.glb).`);
        return out;
      }
      try {
        JSON.parse(new TextDecoder().decode(bytes.subarray(offset + 8, offset + 8 + chunkLength)));
      } catch {
        err(`"${path}" is damaged: the description of the model inside the file can't be read. Export the model again.`);
      }
      first = false;
    }
    offset += 8 + chunkLength;
  }
  return out;
}

export const gltfValid: CheckDefinition = {
  ...meta,
  title: "glTF validity",
  describe: "GLB container is well-formed and the model parses",
  explanation: "The 3D file must be valid and readable. Corrupt or incomplete exports can't be loaded by the engine.",
  fix: "Re-export the model from Blender — the file is corrupt or was cut off mid-export. If it keeps failing, re-import the .glb into a fresh Blender scene to find what breaks.",
  details: "Verifies the GLB container byte by byte — magic, version 2, declared length, chunk layout — and surfaces model-parser failures as findings.",
  measure: (ctx) => (ctx.models.length > 0 ? `${ctx.models.length} GLB${ctx.models.length > 1 ? "s" : ""} parsed` : undefined),
  appliesTo: (ctx) => (isFacial(ctx) ? "facial-feature wearables carry no GLB model" : true),
  run: (ctx) => {
    const findings: Finding[] = [];
    for (const path of modelFileCandidates(ctx)) {
      const bytes = ctx.files.get(path);
      if (bytes && isGlb(bytes)) findings.push(...glbContainerFindings(path, bytes));
    }
    if (ctx.parseError) {
      findings.push(finding(meta, "error", `${ctx.parseErrorFile ? `"${ctx.parseErrorFile}"` : "The model"} can't be opened, so the rest of it couldn't be checked. Export it again as glTF Binary (.glb).`, { data: { detail: ctx.parseError } }));
    }
    return findings;
  }
};
