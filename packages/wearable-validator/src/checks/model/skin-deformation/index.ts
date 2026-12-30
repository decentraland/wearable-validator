/**
 * M-17 Skin deformation — a mesh bound to the wrong skeleton, with its joints listed in another order than the avatar's,
 * with weights lost on one side, or with a part following the wrong bone collapses, stretches or spikes once the avatar
 * moves. Curators send these back; a still render hides them.
 *
 * It skins the mesh as the client does (unity-explorer, ComputeShaderSkinning.compute):
 * vertex = Σ weight × avatar bone[i] × the file's inverse bind matrix[i] × stored position, where i is the joint's
 * position in the file's joint list. Names play no part there, so a file that lists its joints in another order looks
 * right in Blender and in the Builder (both match by name) and breaks in-world.
 */
import type { Document } from "@gltf-transform/core";
import { listSome } from "../../../logic/format.js";
import { hasSkinnedPrimitive, poseDeltas, readSkinnedGeometryWithin, skinPositions, type SkinnedGeometry, type SkinWork } from "../../../logic/skinning.js";
import { wearableGeometryOnly } from "../../../logic/wearable-only.js";
import { manifest, type Manifest } from "../../../manifest/index.js";
import { finding, type CheckDefinition, type CheckExecution, type CheckMeta, type Finding } from "../../../types.js";
import { BLENDER_TOOLKIT, EXPLORER_BONE_ORDER_BUG, WEARABLES } from "../../docs.js";

const meta: CheckMeta = { name: "skin-deformation", group: "model", rule: "M-17", docs: `${WEARABLES}#skin-weighting` };

type Config = Manifest["skinDeformation"];

export interface PoseStretch {
  pose: string;
  label: string;
  local: boolean;
  /** Edges that grow by at least the local limit (and minRatio times their length). */
  localEdges: number;
  /** Edges that grow by at least the gross limit, as a share of all edges. */
  grossShare: number;
  maxGrowth: number;
  /** The bones the two ends of the most stretched edge follow, and its mesh. */
  bones: [string, string];
  node: string;
}

export interface SkinMeasurement {
  vertices: number;
  /** Among vertices on joints that are in place: those the avatar's bones pull further than the tolerance from where the mesh as a whole lands. */
  bind: { vertices: number; maxOffset: number; bone: string; node: string };
  /**
   * Rig bones the file lists at another position than the avatar has them (`joints`), the vertices weighted to them
   * that land further than the tolerance from where a tool matching bones by name draws them, and the misplaced joint
   * that carries the most weight.
   */
  order: { joints: number; vertices: number; maxOffset: number; slot: number; name: string; expected: string; node: string };
  /** Vertices with weight on a joint index the skin does not have. */
  invalidInfluences: number;
  /** Skinned meshes without joints or weights. */
  unweighted: string[];
  /** null when the binding is distorted: nothing else can be measured on a mesh that is already out of shape. */
  symmetry: { symmetric: boolean; pairs: number; differing: number; share: number; bone: string; mirrorBone: string } | null;
  stretch: PoseStretch[] | null;
  /** Share of all weight on the head bone and the bones under it. */
  headShare: number | null;
}

const round = (value: number, digits = 3): number => Number(value.toFixed(digits));
const percent = (share: number): string => `${round(share * 100, 1)}%`;

/**
 * A measured value next to the limit it was graded against, with as many digits as it takes not to read as the
 * limit: 0.0996 against 0.1 is 0.0996, never 0.1.
 */
function roundBeside(value: number, limit: number, digits = 3): number {
  for (let d = digits; d < 9; d++) if (value === limit || round(value, d) !== round(limit, d)) return round(value, d);
  return value;
}
const percentBeside = (share: number, limit: number): string => `${roundBeside(share * 100, limit * 100, 1)}%`;

/** The rig names its sides Left and Right; a mirrored bone is the same name with the side swapped. */
function mirrorBone(name: string): string {
  if (name.includes("Left")) return name.replace("Left", "Right");
  if (name.includes("Right")) return name.replace("Right", "Left");
  return name;
}

/** Per vertex, how much weight each rig bone carries (helper and spring bones count as the rig bone above them). */
function carrierWeights(geometry: SkinnedGeometry): Map<string, number>[] {
  const out: Map<string, number>[] = [];
  for (let v = 0; v < geometry.vertexCount; v++) {
    const byBone = new Map<string, number>();
    for (let c = 0; c < 4; c++) {
      const weight = geometry.weights[v * 4 + c];
      if (weight <= 0) continue;
      const joint = geometry.joints[geometry.influences[v * 4 + c]];
      const bone = joint.carrier ?? joint.name;
      byBone.set(bone, (byBone.get(bone) ?? 0) + weight);
    }
    out.push(byBone);
  }
  return out;
}

function dominant(weights: Map<string, number>): string {
  let best = "no bone";
  let most = 0;
  for (const [bone, weight] of weights) {
    if (weight > most) {
      most = weight;
      best = bone;
    }
  }
  return best;
}

const nodeOf = (geometry: SkinnedGeometry, vertex: number): string => geometry.parts.find((part) => vertex >= part.start && vertex < part.end)?.node ?? "mesh";

function distance(points: Float32Array, a: number, b: number): number {
  return Math.hypot(points[a * 3] - points[b * 3], points[a * 3 + 1] - points[b * 3 + 1], points[a * 3 + 2] - points[b * 3 + 2]);
}

/**
 * Where the mesh lands on the avatar in the bind pose, and which vertices do not land with it.
 *
 * The avatar's bone i moves the file's joint i. A rig bone the file lists at another position is misplaced: another
 * bone moves the vertices painted for it, and the helper joints under it with them. Joints with names the rig does not
 * have are not an order problem; skeleton (M-09) reports those. A vertex counts for the order when the avatar draws it
 * further than the tolerance from where a tool that matches bones by name (Blender, the Builder preview) draws it.
 *
 * Joints in place and bound to the avatar's pose all carry the same bind offset: the identity, or one scale and shift
 * when the whole armature was scaled or moved, which moves everything together and is not distortion. Among the
 * joints in place of a skin, the offset that carries the most weight (then the one most joints share) says where that
 * skin's meshes land; every vertex the order does not move is compared with where that offset alone would put it.
 */
function measurePlacement(geometry: SkinnedGeometry, bind: Float32Array, config: Config): Pick<SkinMeasurement, "bind" | "order"> & { moved: Uint8Array } {
  const { rig, bindPoseToleranceMeters: tolerance, offsetMatchMeters } = config;
  const rigNames = new Set(rig.map((bone) => bone.name));
  const outOfSlot = geometry.joints.map((joint) => joint.slot !== null && joint.name !== rig[joint.slot].name && rigNames.has(joint.name));
  const misplaced = geometry.joints.map((joint) => joint.carrierJoint !== null && outOfSlot[joint.carrierJoint]);
  // a helper's weight counts for the rig joint that carries it
  const totals = new Float64Array(geometry.joints.length);
  for (let i = 0; i < geometry.weights.length; i++) {
    const joint = geometry.joints[geometry.influences[i]];
    totals[joint.carrierJoint ?? geometry.influences[i]] += geometry.weights[i];
  }

  // each skin has its own bind frame (one may be stored at another scale, with inverse binds that make up for it), so each picks its own reference
  interface Group { weight: number; joints: number; joint: number }
  const groupsBySkin = new Map<number, Map<string, Group>>();
  const group = (onlyInPlace: boolean, skins: Set<number> | null): void => {
    geometry.joints.forEach((joint, index) => {
      const offset = joint.nameOffset ?? joint.bindOffset;
      if (!offset || joint.slot === null || (onlyInPlace && misplaced[index]) || (skins && !skins.has(joint.skin))) return;
      const groups = groupsBySkin.get(joint.skin) ?? new Map<string, Group>();
      groupsBySkin.set(joint.skin, groups);
      const key = offset.map((value) => Math.round(value / offsetMatchMeters)).join(",");
      const known = groups.get(key);
      if (known) {
        known.weight += totals[index];
        known.joints++;
      } else groups.set(key, { weight: totals[index], joints: 1, joint: index });
    });
  };
  group(true, null);
  // a skin with every rig bone out of place has no joint in place to go by: the offsets the file meant are the reference
  const without = new Set(geometry.joints.map((joint) => joint.skin).filter((skin) => !groupsBySkin.has(skin)));
  if (without.size > 0) group(false, without);
  const references = new Map<number, readonly number[]>();
  for (const [skin, groups] of groupsBySkin) {
    let main: Group | undefined;
    for (const candidate of groups.values()) {
      if (!main || candidate.weight > main.weight || (candidate.weight === main.weight && candidate.joints > main.joints)) main = candidate;
    }
    const joint = main && geometry.joints[main.joint];
    if (joint) references.set(skin, joint.nameOffset ?? joint.bindOffset!);
  }

  const bindOut = { vertices: 0, maxOffset: 0, bone: "", node: "" };
  const order = { joints: 0, vertices: 0, maxOffset: 0, slot: -1, name: "", expected: "", node: "" };
  const distinct = new Set<string>();
  let heaviest = -1;
  geometry.joints.forEach((joint, index) => {
    if (!outOfSlot[index]) return;
    // skins that repeat one joint list count each misplaced bone once
    distinct.add(`${joint.slot}:${joint.name}`);
    if (totals[index] > 0 && (heaviest < 0 || totals[index] > totals[heaviest])) heaviest = index;
  });
  order.joints = distinct.size;
  if (heaviest >= 0) {
    const joint = geometry.joints[heaviest];
    order.slot = joint.slot!;
    order.name = joint.name;
    order.expected = rig[joint.slot!].name;
  }

  const byName = heaviest >= 0 ? skinPositions(geometry, undefined, true) : bind;
  const { positions, influences, weights } = geometry;
  const moved = new Uint8Array(geometry.vertexCount);
  let worstBind = -1;
  let worstOrder = -1;
  for (let v = 0; v < geometry.vertexCount; v++) {
    // a vertex without weight is bone-weights' finding; one held by a joint nothing carries has no place on the avatar to compare
    if (!(weights[v * 4] > 0) || !geometry.joints[influences[v * 4]].bindOffset) continue;
    let onMisplaced = false;
    for (let c = 0; c < 4; c++) if (weights[v * 4 + c] > 0 && misplaced[influences[v * 4 + c]]) onMisplaced = true;
    if (onMisplaced) {
      const off = Math.hypot(bind[v * 3] - byName[v * 3], bind[v * 3 + 1] - byName[v * 3 + 1], bind[v * 3 + 2] - byName[v * 3 + 2]);
      if (off > tolerance) {
        moved[v] = 1;
        order.vertices++;
        if (off > order.maxOffset) {
          order.maxOffset = off;
          worstOrder = v;
        }
        continue;
      }
    }
    const m = references.get(geometry.joints[influences[v * 4]].skin);
    if (!m) continue;
    const x = positions[v * 3];
    const y = positions[v * 3 + 1];
    const z = positions[v * 3 + 2];
    const offset = Math.hypot(
      bind[v * 3] - (m[0] * x + m[4] * y + m[8] * z + m[12]),
      bind[v * 3 + 1] - (m[1] * x + m[5] * y + m[9] * z + m[13]),
      bind[v * 3 + 2] - (m[2] * x + m[6] * y + m[10] * z + m[14])
    );
    if (offset > tolerance) bindOut.vertices++;
    if (offset > bindOut.maxOffset) {
      bindOut.maxOffset = offset;
      worstBind = v;
    }
  }
  if (worstBind >= 0) {
    bindOut.bone = geometry.joints[influences[worstBind * 4]].name;
    bindOut.node = nodeOf(geometry, worstBind);
  }
  if (worstOrder >= 0) order.node = nodeOf(geometry, worstOrder);
  return { bind: bindOut, order, moved };
}

function measureSymmetry(bind: Float32Array, weights: Map<string, number>[], moved: Uint8Array, config: Config["symmetry"]): NonNullable<SkinMeasurement["symmetry"]> {
  const cell = config.mirrorToleranceMeters;
  const key = (x: number, y: number, z: number): string => `${x},${y},${z}`;
  const grid = new Map<string, number[]>();
  const count = weights.length;
  for (let v = 0; v < count; v++) {
    if (moved[v]) continue;
    const k = key(Math.round(bind[v * 3] / cell), Math.round(bind[v * 3 + 1] / cell), Math.round(bind[v * 3 + 2] / cell));
    const list = grid.get(k);
    // vertices stacked on one point are one candidate for a mirror: past the cap a cell takes no more, so the search stays linear
    if (!list) grid.set(k, [v]);
    else if (list.length < config.maxCellVertices) list.push(v);
  }
  let offCentre = 0;
  let pairs = 0;
  let differing = 0;
  const examples = new Map<string, number>();
  for (let v = 0; v < count; v++) {
    const x = bind[v * 3];
    const y = bind[v * 3 + 1];
    const z = bind[v * 3 + 2];
    // a vertex left out as moved takes no part; its mirror still counts as off-centre and finds no pair, which can
    // only lower the share of pairs (and with it a symmetry finding), never raise one
    if (moved[v] || Math.abs(x) < config.centreBandMeters) continue;
    offCentre++;
    let mirror = -1;
    let nearest = cell;
    const cx = Math.round(-x / cell);
    const cy = Math.round(y / cell);
    const cz = Math.round(z / cell);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      for (const u of grid.get(key(cx + dx, cy + dy, cz + dz)) ?? []) {
        const d = Math.hypot(bind[u * 3] + x, bind[u * 3 + 1] - y, bind[u * 3 + 2] - z);
        if (d < nearest) {
          nearest = d;
          mirror = u;
        }
      }
    }
    if (mirror < 0) continue;
    pairs++;
    const mirrored = new Map([...weights[mirror]].map(([bone, weight]) => [mirrorBone(bone), weight]));
    let difference = 0;
    for (const bone of new Set([...weights[v].keys(), ...mirrored.keys()])) difference += Math.abs((weights[v].get(bone) ?? 0) - (mirrored.get(bone) ?? 0));
    if (difference < config.minWeightDifference) continue;
    differing++;
    // left vertex's bone | right vertex's bone, so both halves of a pair count as the same example
    const example = x > 0 ? `${dominant(weights[v])}|${mirrorBone(dominant(mirrored))}` : `${mirrorBone(dominant(mirrored))}|${dominant(weights[v])}`;
    examples.set(example, (examples.get(example) ?? 0) + 1);
  }
  const symmetric = offCentre >= config.minVertices && pairs >= config.minMirroredShare * offCentre;
  const [bone, other] = ([...examples].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "|").split("|");
  return { symmetric, pairs, differing, share: pairs > 0 ? differing / pairs : 0, bone, mirrorBone: other };
}

/** Each edge once, as packed vertex pairs. */
function uniqueEdges(geometry: SkinnedGeometry, moved: Uint8Array): Uint32Array {
  const seen = new Set<number>();
  const { triangles, vertexCount } = geometry;
  const edges = new Uint32Array(triangles.length * 2);
  let end = 0;
  for (let t = 0; t < triangles.length; t += 3) {
    for (let side = 0; side < 3; side++) {
      const a = triangles[t + side];
      const b = triangles[t + ((side + 1) % 3)];
      if (a === b || moved[a] || moved[b]) continue;
      const id = a < b ? a * vertexCount + b : b * vertexCount + a;
      if (seen.has(id)) continue;
      seen.add(id);
      edges[end++] = Math.min(a, b);
      edges[end++] = Math.max(a, b);
    }
  }
  return edges.subarray(0, end);
}

function measureStretch(geometry: SkinnedGeometry, bind: Float32Array, weights: Map<string, number>[], moved: Uint8Array, config: Config): PoseStretch[] {
  const edges = uniqueEdges(geometry, moved);
  const edgeCount = edges.length / 2;
  const lengths = new Float64Array(edgeCount);
  for (let e = 0; e < edgeCount; e++) lengths[e] = distance(bind, edges[e * 2], edges[e * 2 + 1]);
  const { minRatio, localGrowthMeters, grossGrowthMeters } = config.stretch;
  return config.poses.map((pose) => {
    const posed = skinPositions(geometry, poseDeltas(config.rig, pose));
    let localEdges = 0;
    let grossEdges = 0;
    let maxGrowth = 0;
    let worst = -1;
    for (let e = 0; e < edgeCount; e++) {
      const length = distance(posed, edges[e * 2], edges[e * 2 + 1]);
      const growth = length - lengths[e];
      if (!(growth > 0) || length < minRatio * lengths[e]) continue;
      if (growth >= localGrowthMeters) localEdges++;
      if (growth >= grossGrowthMeters) grossEdges++;
      if (growth > maxGrowth) {
        maxGrowth = growth;
        worst = e;
      }
    }
    const [a, b] = worst >= 0 ? [edges[worst * 2], edges[worst * 2 + 1]] : [0, 0];
    return {
      pose: pose.name,
      label: pose.label,
      local: pose.local,
      localEdges,
      grossShare: edgeCount > 0 ? grossEdges / edgeCount : 0,
      maxGrowth,
      bones: worst >= 0 ? [dominant(weights[a]), dominant(weights[b])] : ["", ""],
      node: worst >= 0 ? nodeOf(geometry, a) : ""
    };
  });
}

/** A model with more skinned vertices, triangles or joints than the rule measures. */
export interface SkinOversize {
  oversize: SkinWork;
}

const measured = new WeakMap<Document, { config: Config; measurement: SkinMeasurement | SkinOversize | null }>();

/**
 * Everything the rule measures on one model; null when it has no skinned mesh, and only the counts when it has more
 * than the rule measures. Thresholds are applied by skinDeformationFindings. Measured once per document: `run`
 * and `measure` share the result.
 */
export function measureSkinDeformation(doc: Document, config: Config): SkinMeasurement | SkinOversize | null {
  const known = measured.get(doc);
  if (known && known.config === config) return known.measurement;
  const read = readSkinnedGeometryWithin(doc, config.rig, limitOf(config));
  let measurement: SkinMeasurement | SkinOversize | null = null;
  if (read) measurement = read.geometry ? measureGeometry(read.geometry, config) : { oversize: read.work };
  measured.set(doc, { config, measurement });
  return measurement;
}

/** Nothing else can be measured on a mesh that is already out of shape; a small part on misplaced joints leaves the rest measurable. */
function distorted(measurement: Pick<SkinMeasurement, "vertices" | "bind" | "order">, config: Config): boolean {
  return measurement.bind.vertices > 0 || measurement.order.vertices >= config.jointOrder.errorShare * measurement.vertices;
}

/** The measurement of a geometry already read. Exported with skinDeformationFindings for calibration runs, which break a clean geometry on purpose. */
export function measureGeometry(geometry: SkinnedGeometry, config: Config): SkinMeasurement {
  const bind = skinPositions(geometry);
  // the vertices joint order moves are its finding: the other measurements leave them out
  const { moved, ...placement } = measurePlacement(geometry, bind, config);
  const base = { vertices: geometry.vertexCount, ...placement, invalidInfluences: geometry.invalidInfluences, unweighted: geometry.unweighted };
  if (distorted(base, config) || geometry.vertexCount === 0) return { ...base, symmetry: null, stretch: null, headShare: null };
  const weights = carrierWeights(geometry);
  const headBones = new Set<string>();
  for (const bone of config.rig) if (bone.name === config.headFollow.bone || (bone.parent !== null && headBones.has(bone.parent))) headBones.add(bone.name);
  let head = 0;
  let total = 0;
  for (let v = 0; v < weights.length; v++) for (const [bone, weight] of moved[v] ? [] : weights[v]) {
    total += weight;
    if (headBones.has(bone)) head += weight;
  }
  return {
    ...base,
    symmetry: measureSymmetry(bind, weights, moved, config.symmetry),
    stretch: measureStretch(geometry, bind, weights, moved, config),
    headShare: total > 0 ? head / total : null
  };
}

/** The findings one model's measurements amount to under the manifest's limits. */
export function skinDeformationFindings(file: string, measurement: SkinMeasurement, config: Config, category: string | undefined): Finding[] {
  const findings: Finding[] = [];
  const { bind, order, symmetry, stretch, headShare } = measurement;
  if (measurement.unweighted.length > 0) {
    findings.push(
      finding(meta, "warning",
        `"${file}": ${listSome(measurement.unweighted.map((name) => `"${name}"`))} ${measurement.unweighted.length === 1 ? "isn't" : "aren't"} attached to any bone, so ${measurement.unweighted.length === 1 ? "it" : "they"} won't move with the avatar. Attach ${measurement.unweighted.length === 1 ? "it" : "them"} to the armature (in Blender: select the mesh, Shift-click the armature, then Ctrl+P → With Automatic Weights), or delete ${measurement.unweighted.length === 1 ? "it if it is" : "them if they are"} a leftover.`,
        { where: file, measured: measurement.unweighted.length, data: { signal: "unweighted", meshes: measurement.unweighted } })
    );
  }
  if (measurement.invalidInfluences > 0) {
    findings.push(
      finding(meta, "error",
        `"${file}" was exported incorrectly: ${measurement.invalidInfluences} of ${measurement.vertices} vertices follow bones that aren't in the file. Export the model again from the original file.`,
        { where: file, measured: measurement.invalidInfluences, limit: 0, data: { signal: "joint-index", vertices: measurement.invalidInfluences } })
    );
  }
  const tolerance = config.bindPoseToleranceMeters;
  if (order.vertices > 0) {
    const share = order.vertices / measurement.vertices;
    const { errorShare } = config.jointOrder;
    const severity = share >= errorShare ? "error" : "warning";
    // under the limit the finding only warns, so it must not say the item is blocked
    const blocked = severity === "error" ? " The item can't pass validation with the bones in this order until that bug is fixed." : "";
    findings.push(
      finding(meta, severity,
        `"${file}": the bones are in a different order than in the avatar. Decentraland's Unity Explorer currently has a bug with files like this (${EXPLORER_BONE_ORDER_BUG}): in-world, parts of the item follow the wrong bones, even if it looks right in Blender and in the Builder preview.${blocked} A likely cause is Blender 5.2, whose glTF exporter sorts the bones by name, so exporting again from 5.2 gives the same result. Rig the item on the official armature (Avatar_File.blend) and export it from a Blender version before 5.2, such as 4.5 LTS. (${order.vertices} of ${measurement.vertices} vertices, ${percentBeside(share, errorShare)}, up to ${round(order.maxOffset)} m off; worst on "${order.node}", where "${order.name}" takes the place of "${order.expected}".)`,
        { where: file, measured: roundBeside(share, errorShare), limit: errorShare, data: { signal: "joint-order", vertices: order.vertices, offsetMeters: round(order.maxOffset), joints: order.joints, position: order.slot, bone: order.name, expected: order.expected, mesh: order.node } })
    );
  }
  if (bind.vertices > 0) {
    findings.push(
      finding(meta, "error",
        `"${file}": the model's bones aren't where the avatar's bones are, so the avatar pulls the item out of shape in-world. Rig it on the official armature (Avatar_File.blend) without moving, scaling or rotating its bones and without applying its transforms (Ctrl+A), and export again. (${bind.vertices} of ${measurement.vertices} vertices, up to ${round(bind.maxOffset)} m, worst around "${bind.bone}" on "${bind.node}"; allowed ${tolerance} m.)`,
        { where: file, measured: round(bind.maxOffset), limit: tolerance, data: { signal: "bind-pose", vertices: bind.vertices, bone: bind.bone, mesh: bind.node } })
    );
  }
  if (distorted(measurement, config)) return findings;
  if (symmetry && symmetry.symmetric && symmetry.share >= config.symmetry.warnShare) {
    const severity = symmetry.share >= config.symmetry.errorShare ? "error" : "warning";
    const limit = severity === "error" ? config.symmetry.errorShare : config.symmetry.warnShare;
    findings.push(
      finding(meta, severity,
        `"${file}": the left and right sides are weighted differently, so one side will collapse or stretch when the avatar moves. Give both sides the same weights and export again. The quickest way in Blender is to attach the mesh again, which replaces the weights painted by hand: Alt+P → Clear and Keep Transformation, then Shift-click the armature and Ctrl+P → With Automatic Weights. Weights → Mirror doesn't work here, because it doesn't recognize the avatar's left and right bone names. (${symmetry.differing} of ${symmetry.pairs} mirrored vertices differ, ${percentBeside(symmetry.share, config.symmetry.errorShare)}; limit ${percent(limit)}. Left follows "${symmetry.bone}", right follows "${symmetry.mirrorBone}".)`,
        { where: file, measured: roundBeside(symmetry.share, config.symmetry.errorShare), limit, data: { signal: "symmetry", vertices: symmetry.differing, bone: symmetry.bone, mirrorBone: symmetry.mirrorBone } })
    );
  }
  // the arms, head and torso never stretch an approved mesh this much; the legs come close on gowns, so there it only warns
  const byShare = (a: PoseStretch, b: PoseStretch): number => b.grossShare - a.grossShare;
  const grossPoses = stretch?.filter((pose) => pose.grossShare >= config.stretch.grossEdgeShare) ?? [];
  const gross = grossPoses.filter((pose) => pose.local).sort(byShare)[0] ?? grossPoses.sort(byShare)[0];
  if (gross) {
    findings.push(
      finding(meta, gross.local ? "error" : "warning",
        `"${file}": ${gross.label}, a large part of the item stretches. Check that each part is attached to the right bone and smooth the weights. (${percentBeside(gross.grossShare, config.stretch.grossEdgeShare)} of the edges stretch ${config.stretch.grossGrowthMeters} m or more, up to ${round(gross.maxGrowth)} m; limit ${percent(config.stretch.grossEdgeShare)}. Worst on "${gross.node}", between "${gross.bones[0]}" and "${gross.bones[1]}".)`,
        { where: file, measured: roundBeside(gross.grossShare, config.stretch.grossEdgeShare), limit: config.stretch.grossEdgeShare, data: { signal: "stretch", pose: gross.pose, growthMeters: round(gross.maxGrowth), mesh: gross.node, bones: gross.bones } })
    );
  }
  if (!gross || !gross.local) {
    const local = stretch?.filter((pose) => pose.local && pose.localEdges >= config.stretch.localMinEdges).sort((a, b) => b.maxGrowth - a.maxGrowth)[0];
    if (local) {
      findings.push(
        finding(meta, "warning",
          `"${file}": ${local.label}, a small part of the item pulls away from the body as a spike. Attach it to the bone of the piece it hangs from, or smooth the weights. (${local.localEdges} edges stretch ${config.stretch.localGrowthMeters} m or more, up to ${round(local.maxGrowth)} m. Worst on "${local.node}", between "${local.bones[0]}" and "${local.bones[1]}".)`,
          { where: file, measured: local.localEdges, limit: config.stretch.localMinEdges, data: { signal: "spike", pose: local.pose, edges: local.localEdges, growthMeters: round(local.maxGrowth), mesh: local.node, bones: local.bones } })
      );
    }
  }
  const { bone, categories, minWeightShare } = config.headFollow;
  if (category && categories.includes(category) && headShare !== null && headShare < minWeightShare) {
    findings.push(
      finding(meta, "warning",
        `"${file}": this ${category} won't follow the head when it turns or nods: only ${percentBeside(headShare, minWeightShare)} of its weight is on the head bone (at least ${percent(minWeightShare)} expected). Attach it to "${bone}".`,
        { where: file, measured: roundBeside(headShare, minWeightShare), limit: minWeightShare, data: { signal: "head-follow", bone } })
    );
  }
  return findings;
}

/** Written from the manifest, so the text cannot drift from the limits the check applies. */
const DETAILS = ((config: Config): string => {
  const { stretch, symmetry, jointOrder, headFollow } = config;
  return [
    "Reads joints, weights and inverse bind matrices from the file and skins the mesh as the client does: each vertex is moved by the avatar's bone at the position its joint has in the file's joint list (bones are matched by position, not by name), through the file's inverse bind matrix for that position.",
    `It measures five things. Vertices weighted to joints the file lists at another position than the avatar's skeleton, which the avatar draws more than ${config.bindPoseToleranceMeters} m from where Blender does: under ${percent(jointOrder.errorShare)} of the mesh's vertices warns, ${percent(jointOrder.errorShare)} or more fails.`,
    `Vertices on joints that are in place but bound to bones standing elsewhere, which the avatar's bind pose moves away from the rest of the mesh: more than ${config.bindPoseToleranceMeters} m fails.`,
    `Mirrored vertex pairs with different weights on a mesh that is the same on both sides: ${percent(symmetry.warnShare)} warns, ${percent(symmetry.errorShare)} fails.`,
    `Edges that stretch in standard poses: ${stretch.localMinEdges} edges growing by ${stretch.localGrowthMeters} m or more with the arms, head or torso moved warn; ${percent(stretch.grossEdgeShare)} of all edges growing by ${stretch.grossGrowthMeters} m or more fails there, and warns with the legs moved, where skirts stretch by design.`,
    `For head items, the share of weight on the head bone: under ${percent(headFollow.minWeightShare)} warns.`,
    `A model with more than ${config.maxVertices.toLocaleString("en-US")} skinned vertices, ${config.maxTriangles.toLocaleString("en-US")} skinned triangles, ${config.maxJoints.toLocaleString("en-US")} joints or ${config.maxPrimitives.toLocaleString("en-US")} mesh primitives is not measured.`
  ].join(" ");
})(manifest.skinDeformation);

export const skinDeformation: CheckDefinition = {
  ...meta,
  title: "Skin deformation",
  describe: "A skinned mesh keeps its shape on the avatar: joints in the avatar's order, bound to the avatar's bind pose, weighted the same on both sides, and without parts that stretch or stay behind in standard poses.",
  explanation: "The avatar moves your mesh with its own bones. If the file lists its joints in another order than the avatar's skeleton, was bound to a different skeleton pose, lost its weights on one side, or has a part weighted to the wrong bone, it collapses, stretches or spikes as soon as the avatar moves, even when it looks right in Blender. The joint order matters because of a bug in Decentraland's Unity Explorer, which matches bones by their position in the file instead of by name. Blender 5.2 sorts the bones by name when it exports, so an item can run into this even when its rig is correct, and it can't pass with the bones in that order until the bug is fixed.",
  fix: `Rig on the official armature from the Blender toolkit (Avatar_File.blend, ${BLENDER_TOOLKIT}) without moving, scaling or re-orienting its bones, and don't apply the armature's transforms (Ctrl+A): the avatar's bones keep its 0.01 scale. If the bones are in the wrong order, export from a Blender version before 5.2, such as 4.5 LTS: Blender 5.2 sorts them by name on export, which Decentraland's Unity Explorer can't handle yet (${EXPLORER_BONE_ORDER_BUG}). Open a copy of your .blend there, because an older Blender can drop newer features. In Weight Paint, check that both sides are painted the same, that small hanging parts follow the bone of the piece they hang from, and that head items are weighted to ${manifest.skinDeformation.headFollow.bone}. Then pose the armature (arms down, arms up, head turned) and look for spikes.`,
  details: DETAILS,
  appliesTo: (ctx) => {
    const base = wearableGeometryOnly(ctx);
    if (base !== true) return base;
    if (ctx.models.length > 0 && !ctx.models.some((m) => hasSkinnedPrimitive(m.doc))) return "no skinned mesh — rigid accessory";
    return true;
  },
  measure: (ctx) => {
    const config = ctx.manifest.skinDeformation;
    let offset = 0;
    let growth = 0;
    let any = false;
    const oversize: string[] = [];
    for (const model of ctx.models) {
      const measurement = measureSkinDeformation(model.doc, config);
      if (!measurement) continue;
      if ("oversize" in measurement) {
        oversize.push(`"${model.mainFile}" not measured (${oversizeText(measurement.oversize, config)})`);
        continue;
      }
      if (measurement.vertices === 0) continue;
      any = true;
      if (measurement.bind.vertices > 0) offset = Math.max(offset, measurement.bind.maxOffset);
      if (measurement.order.vertices > 0) offset = Math.max(offset, measurement.order.maxOffset);
      for (const pose of measurement.stretch ?? []) if (pose.local) growth = Math.max(growth, pose.maxGrowth);
    }
    const text = !any ? (oversize.length > 0 ? "" : "not skinned") : offset > 0 ? `out of shape by ${round(offset)} m on the avatar` : `largest stretch ${round(growth)} m`;
    return [text, ...oversize].filter(Boolean).join("; ");
  },
  run: (ctx): Finding[] | CheckExecution => {
    const findings: Finding[] = [];
    const skipped: string[] = [];
    let uncategorised = false;
    const config = ctx.manifest.skinDeformation;
    for (const model of ctx.models) {
      const measurement = measureSkinDeformation(model.doc, config);
      if (!measurement) continue;
      if ("oversize" in measurement) {
        skipped.push(`"${model.mainFile}" has ${oversizeText(measurement.oversize, config)} — skin deformation is measured up to ${workText(limitOf(config))}. Reduce the mesh or remove unused bones (the triangle limit for the category is far below this) and validate again.`);
        continue;
      }
      findings.push(...skinDeformationFindings(model.mainFile, measurement, config, ctx.category));
      if (!ctx.category && measurement.headShare !== null) uncategorised = true;
    }
    if (uncategorised) {
      // the other signals need no category, so the check still runs; only this one is left out, and says so
      const reason = `Can't check whether the item follows the head — the category is unknown, and only head items (${config.headFollow.categories.join(", ")}) are held to it. Pass --category (or metadata) to check it.`;
      findings.push(finding(meta, "warning", reason, { data: { signal: "head-follow", reason: "category-unknown" } }));
      skipped.push(reason);
    }
    if (skipped.length === 0) return findings;
    // the models that were measured keep their findings; the run says it did not see everything
    const status = findings.some((f) => f.severity === "error") ? "failed" : findings.some((f) => f.severity === "warning") ? "warning" : "skipped";
    return { status, coverage: "missing", findings, reason: skipped.join(" ") };
  }
};

/** What an oversize model holds. Over the primitive limit nothing else was counted, and the count stopped there. */
function oversizeText(work: SkinWork, config: Config): string {
  return work.primitives > config.maxPrimitives ? `more than ${config.maxPrimitives.toLocaleString("en-US")} mesh primitives` : workText(work);
}

function workText(work: SkinWork): string {
  const format = (value: number): string => value.toLocaleString("en-US");
  return `${format(work.vertices)} skinned vertices, ${format(work.triangles)} triangles and ${format(work.joints)} joints in ${format(work.primitives)} mesh ${work.primitives === 1 ? "primitive" : "primitives"}`;
}

function limitOf(config: Config): SkinWork {
  return { vertices: config.maxVertices, triangles: config.maxTriangles, joints: config.maxJoints, primitives: config.maxPrimitives };
}
