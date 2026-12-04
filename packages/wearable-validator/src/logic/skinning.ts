/**
 * Linear blend skinning the way the avatar does it (unity-explorer, ComputeShaderSkinning.compute): the avatar's own
 * bones drive the mesh, and the file supplies weights, joint indices and inverse bind matrices. Bones are matched by
 * their position in the joint list, never by name. Shared by skin-deformation; the rig and the poses come from the manifest.
 */
import type { Accessor, Document, Mesh, Node, Primitive, Skin } from "@gltf-transform/core";
import type { RigBone, SkinPose } from "../manifest/index.js";
import { colliderNodes, IDENTITY, multiply } from "./gltf.js";
import { readVec4 } from "./weights.js";

/** Every skinned vertex of a model in one soup, with the matrices that move it. */
export interface SkinnedGeometry {
  vertexCount: number;
  /** xyz as stored in the file: where the creator sees the vertex. */
  positions: Float32Array;
  /** Four entries per vertex into `joints`, strongest first. */
  influences: Uint32Array;
  /** Four normalized weights per vertex; all zero when the file gives the vertex no weight. */
  weights: Float32Array;
  /** Vertex index triples. */
  triangles: Uint32Array;
  /** Every skin's joint list, once per skin however many meshes use it. */
  joints: SkinJoint[];
  /** Mesh node name per vertex range, for messages. Ranges are in order and do not overlap. */
  parts: { node: string; start: number; end: number }[];
  /** Vertices with weight on a joint index the skin does not have. That weight is dropped here; the client reads whatever bone sits there. */
  invalidInfluences: number;
  /** Skinned mesh nodes that carry no JOINTS_0 or WEIGHTS_0: nothing moves them. */
  unweighted: string[];
}

export interface SkinJoint {
  /** The joint's name in the file. */
  name: string;
  /**
   * The rig bone that moves this joint. The avatar matches bones by position, not by name: joint i of the file's list
   * is moved by bone i of the rig. Joints past the rig's length (spring and helper bones) follow the nearest ancestor
   * that is one of the first. null = nothing moves it.
   */
  carrier: string | null;
  /** The joint's position in its skin's joint list when the rig has a bone there; null for joints past the rig's length. */
  slot: number | null;
  /** Index in `joints` of the joint at the carrier's slot: the joint itself for one at a rig slot, the slot joint above it for a helper. null when nothing carries it. */
  carrierJoint: number | null;
  /** Which of the model's skins the joint belongs to, counted in the order they are read. Each skin has its own bind frame. */
  skin: number;
  /**
   * Where the avatar's bind pose puts what this joint holds, against where the file has it: rig bind matrix × the
   * file's inverse bind matrix, identity when the file was bound to the avatar's bind pose. A joint past the rig's
   * length has its carrier's: the client keeps its own bind pose and hangs it from that bone. null when nothing carries it.
   */
  bindOffset: number[] | null;
  /**
   * The bind offset the joint would have if the avatar matched bones by name, as Blender and the Builder preview do:
   * the rig bone of the joint's name × the file's inverse bind matrix. A helper has its carrier joint's. null when the
   * rig has no bone of that name.
   */
  nameOffset: number[] | null;
}

/** What reading a model's skinned geometry costs, counted before reading it. */
export interface SkinWork {
  vertices: number;
  triangles: number;
  joints: number;
  /** Primitives looked at: every primitive of every distinct mesh and skin pair, before repeats are dropped. */
  primitives: number;
}

/** One drawn piece of skinned geometry: a primitive under a skin, with the accessors that are read (the ones of the right type). */
interface SkinnedPrimitive {
  node: string;
  skin: Skin;
  prim: Primitive;
  position: Accessor;
  /** JOINTS_n and WEIGHTS_n pairs, both VEC4. Empty when the primitive carries no usable JOINTS_0 and WEIGHTS_0. */
  sets: [Accessor, Accessor][];
  /** The same for primitives that draw the same vertices (skin, positions, joints and weights) with other indices: those vertices are read once. */
  vertices: string;
}

interface Walk {
  /** Whether the model has a skinned mesh node at all. */
  skinned: boolean;
  primitives: SkinnedPrimitive[];
  /** How many primitives were looked at; over `maxPrimitives` the walk stopped there. */
  looked: number;
  maxPrimitives: number;
}

const walks = new WeakMap<Document, Walk>();

/** Triangles a primitive of this mode draws from `count` indices (or vertices): lists, strips and fans. */
function triangleCount(mode: number, count: number): number {
  if (mode === 4) return Math.floor(count / 3);
  return mode === 5 || mode === 6 ? Math.max(0, count - 2) : 0;
}

/**
 * The skinned primitives a model draws (colliders excluded), each once. A skinned mesh ignores its node, so the same
 * mesh and skin on another node, or another primitive made of the same accessors, draws the same vertices again:
 * it is read once however many times the file repeats it.
 *
 * The walk itself is bounded: a mesh and skin pair seen before is skipped without opening its primitives, and the
 * walk stops once it has looked at more than `maxPrimitives`. It is kept per document, so every caller shares it.
 */
function skinnedPrimitives(doc: Document, maxPrimitives: number): Walk {
  const known = walks.get(doc);
  if (known && known.maxPrimitives === maxPrimitives) return known;
  const colliders = colliderNodes(doc);
  const ids = new Map<object, number>();
  const idOf = (thing: object | null): number => {
    if (thing === null) return -1;
    let id = ids.get(thing);
    if (id === undefined) {
      id = ids.size;
      ids.set(thing, id);
    }
    return id;
  };
  const pairs = new Map<Mesh, Set<Skin>>();
  const seen = new Set<string>();
  const walk: Walk = { skinned: false, primitives: [], looked: 0, maxPrimitives };
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    const skin = node.getSkin();
    if (!mesh || !skin || colliders.has(node)) continue;
    walk.skinned = true;
    const skins = pairs.get(mesh);
    if (skins?.has(skin)) continue;
    if (skins) skins.add(skin);
    else pairs.set(mesh, new Set([skin]));
    const primitives = mesh.listPrimitives();
    walk.looked += primitives.length;
    if (walk.looked > maxPrimitives) break;
    const name = node.getName() || mesh.getName() || "mesh";
    for (const prim of primitives) {
      const position = prim.getAttribute("POSITION");
      // glTF allows nothing else; another type would be read past each element
      if (!position || position.getType() !== "VEC3") continue;
      const attributes = ["JOINTS_0", "WEIGHTS_0", "JOINTS_1", "WEIGHTS_1"].map((semantic) => {
        const accessor = prim.getAttribute(semantic);
        return accessor && accessor.getType() === "VEC4" ? accessor : null;
      });
      const vertices = [skin, position, ...attributes].map(idOf).join(",");
      const key = `${vertices},${idOf(prim.getIndices())},${prim.getMode()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const [j0, w0, j1, w1] = attributes;
      // a skin without joints moves nothing, like a mesh without weights
      const sets: [Accessor, Accessor][] = j0 && w0 && skin.listJoints().length > 0 ? (j1 && w1 ? [[j0, w0], [j1, w1]] : [[j0, w0]]) : [];
      walk.primitives.push({ node: name, skin, prim, position, sets, vertices });
    }
  }
  walks.set(doc, walk);
  return walk;
}

function countWork(walk: Walk): SkinWork {
  const work = { vertices: 0, triangles: 0, joints: 0, primitives: walk.looked };
  const skins = new Set<Skin>();
  const counted = new Set<string>();
  for (const { skin, prim, position, sets, vertices } of walk.primitives) {
    if (sets.length === 0) continue;
    const count = position.getCount();
    if (!counted.has(vertices)) work.vertices += count;
    counted.add(vertices);
    work.triangles += triangleCount(prim.getMode(), prim.getIndices()?.getCount() ?? count);
    if (!skins.has(skin)) work.joints += skin.listJoints().length;
    skins.add(skin);
  }
  return work;
}

/** Whether the model draws any skinned mesh that is not a collider. It looks at nodes only, never at their primitives. */
export function hasSkinnedPrimitive(doc: Document): boolean {
  const known = walks.get(doc);
  if (known) return known.skinned;
  const colliders = colliderNodes(doc);
  return doc.getRoot().listNodes().some((node) => node.getMesh() !== null && node.getSkin() !== null && !colliders.has(node));
}

/** Reads every skinned triangle mesh (colliders excluded) into one geometry. null when the model has no skinned mesh. */
export function readSkinnedGeometry(doc: Document, rig: RigBone[]): SkinnedGeometry | null {
  return readSkinnedGeometryWithin(doc, rig)?.geometry ?? null;
}

/**
 * The same, counting the work first: `geometry` is null when any count is over `limit`, and nothing is read then.
 * null when the model has no skinned mesh.
 */
export function readSkinnedGeometryWithin(doc: Document, rig: RigBone[], limit?: SkinWork): { work: SkinWork; geometry: SkinnedGeometry | null } | null {
  const walk = skinnedPrimitives(doc, limit?.primitives ?? Infinity);
  if (!walk.skinned) return null;
  const work = countWork(walk);
  const over = limit && (work.primitives > limit.primitives || work.vertices > limit.vertices || work.triangles > limit.triangles || work.joints > limit.joints);
  return { work, geometry: over ? null : readPrimitives(walk.primitives, work, rig) };
}

function readPrimitives(primitives: SkinnedPrimitive[], work: SkinWork, rig: RigBone[]): SkinnedGeometry {
  // every count was checked against the limits before this is called
  const total = work.vertices;
  const positions = new Float32Array(total * 3);
  const influences = new Uint32Array(total * 4);
  const weights = new Float32Array(total * 4);
  const triangles = new Uint32Array(work.triangles * 3);
  let triangleEnd = 0;
  const joints: SkinJoint[] = [];
  const parts: SkinnedGeometry["parts"] = [];
  const unweighted = new Set<string>();
  const ranges = new Map<Skin, { base: number; count: number }>();
  let invalidInfluences = 0;
  let next = 0;
  const element = [0, 0, 0];
  const jointElement = [0, 0, 0, 0];
  const bases = new Map<string, number>();
  for (const { node, skin, prim, position, sets, vertices } of primitives) {
    if (sets.length === 0) {
      unweighted.add(node);
      continue;
    }
    const range = ranges.get(skin) ?? readJoints(skin, rig, joints, ranges.size);
    ranges.set(skin, range);
    const count = position.getCount();
    // vertices another primitive already brought in are only indexed again
    const known = bases.get(vertices);
    const base = known ?? next;
    bases.set(vertices, base);
    for (let v = 0; known === undefined && v < count; v++) {
      position.getElement(v, element);
      positions.set(element, next * 3);
      const pairs: [number, number][] = [];
      let invalid = false;
      for (const [jointsAccessor, weightsAccessor] of sets) {
        jointsAccessor.getElement(v, jointElement);
        const w = readVec4(weightsAccessor, v);
        for (let c = 0; c < 4; c++) {
          if (!(w[c] > 0)) continue;
          const joint = jointElement[c];
          if (Number.isInteger(joint) && joint >= 0 && joint < range.count) pairs.push([range.base + joint, w[c]]);
          else invalid = true;
        }
      }
      if (invalid) invalidInfluences++;
      pairs.sort((a, b) => b[1] - a[1]);
      let sum = 0;
      for (let c = 0; c < 4 && c < pairs.length; c++) sum += pairs[c][1];
      for (let c = 0; c < 4; c++) {
        influences[next * 4 + c] = pairs[c]?.[0] ?? range.base;
        weights[next * 4 + c] = pairs[c] && sum > 0 ? pairs[c][1] / sum : 0;
      }
      next++;
    }
    const last = parts[parts.length - 1];
    if (known !== undefined) {
      // nothing new to name
    } else if (last && last.node === node && last.end === base) last.end = next;
    else if (next > base) parts.push({ node, start: base, end: next });
    const mode = prim.getMode();
    const indices = prim.getIndices();
    const indexCount = indices ? indices.getCount() : count;
    const at = (i: number): number => (indices ? indices.getScalar(i) : i);
    const drawn = triangleCount(mode, indexCount);
    for (let t = 0; t < drawn; t++) {
      // a list takes three indices a triangle; a strip the next three in a row; a fan the first and the next two
      const a = at(mode === 4 ? t * 3 : mode === 5 ? t : 0);
      const b = at(mode === 4 ? t * 3 + 1 : t + 1);
      const c = at(mode === 4 ? t * 3 + 2 : t + 2);
      // a strip joined to the next by repeating an index holds triangles with no area: they are not drawn, and neither are their edges
      if (a !== b && b !== c && a !== c && a >= 0 && b >= 0 && c >= 0 && a < count && b < count && c < count) {
        triangles[triangleEnd++] = base + a;
        triangles[triangleEnd++] = base + b;
        triangles[triangleEnd++] = base + c;
      }
    }
  }
  return { vertexCount: total, positions, influences, weights, triangles: triangles.subarray(0, triangleEnd), joints, parts, invalidInfluences, unweighted: [...unweighted] };
}

/** Appends one skin's joints and returns where they sit. */
function readJoints(skin: Skin, rig: RigBone[], joints: SkinJoint[], skinNumber: number): { base: number; count: number } {
  const base = joints.length;
  const inverseBind = skin.getInverseBindMatrices();
  // an accessor of another type holds no matrices to read
  const stored = inverseBind && inverseBind.getType() === "MAT4" ? inverseBind.getCount() : 0;
  const skinJoints = skin.listJoints();
  const rigIndex = new Map(rig.map((bone, index) => [bone.name, index]));
  // the rig slot that carries each node; helper chains ask their parent, so every node is answered once
  const slotOf = new Map<Node, number | null>(skinJoints.slice(0, rig.length).map((joint, index) => [joint, index]));
  skinJoints.forEach((joint, index) => {
    if (index >= rig.length) {
      const slot = rigAncestor(joint, slotOf);
      // the rig slots of this skin are already in `joints`: the first rig.length entries from `base`
      const carried = slot === null ? null : joints[base + slot];
      joints.push({
        name: joint.getName(),
        carrier: carried && carried.carrier,
        slot: null,
        carrierJoint: slot === null ? null : base + slot,
        skin: skinNumber,
        bindOffset: carried && carried.bindOffset,
        nameOffset: carried && carried.nameOffset
      });
      return;
    }
    // a joint the accessor has no matrix for, or an unreadable one, is bound at the origin, as glTF reads a skin without matrices
    const read = index < stored ? inverseBind!.getElement(index, new Array<number>(16).fill(NaN)) : IDENTITY;
    const offset = (bind: readonly number[]): number[] => {
      const product = multiply(bind, read);
      // a matrix whose entries overflow once multiplied is as unreadable as one that already holds NaN
      return product.every((value) => Number.isFinite(value)) ? product : multiply(bind, IDENTITY);
    };
    const named = rigIndex.get(joint.getName());
    joints.push({
      name: joint.getName(),
      carrier: rig[index].name,
      slot: index,
      carrierJoint: base + index,
      skin: skinNumber,
      bindOffset: offset(rig[index].bindMatrix),
      nameOffset: named === undefined ? null : offset(rig[named].bindMatrix)
    });
  });
  return { base, count: skinJoints.length };
}

/** The rig slot of the nearest ancestor that has one. Every node on the way up remembers the answer. */
function rigAncestor(joint: Node, slotOf: Map<Node, number | null>): number | null {
  const walked: Node[] = [];
  let slot: number | null = null;
  for (let parent = joint.getParentNode(); parent; parent = parent.getParentNode()) {
    const known = slotOf.get(parent);
    if (known !== undefined) {
      slot = known;
      break;
    }
    walked.push(parent);
  }
  for (const node of walked) slotOf.set(node, slot);
  slotOf.set(joint, slot);
  return slot;
}

/**
 * How far each rig bone moves the geometry it carries in a pose: one avatar-space matrix per bone, identity in the bind
 * pose. Each bone turns around its own joint and carries its children with it.
 */
export function poseDeltas(rig: RigBone[], pose: SkinPose): Map<string, readonly number[]> {
  const local = new Map<string, number[]>();
  for (const rotation of pose.rotations) {
    const turn = axisRotation(rotation.axis, rotation.degrees);
    local.set(rotation.bone, multiply(turn, local.get(rotation.bone) ?? IDENTITY));
  }
  const byName = new Map(rig.map((bone) => [bone.name, bone]));
  const deltas = new Map<string, readonly number[]>();
  const resolve = (bone: RigBone, depth: number): readonly number[] => {
    const known = deltas.get(bone.name);
    if (known) return known;
    const parent = bone.parent !== null && depth < rig.length ? byName.get(bone.parent) : undefined;
    const inherited = parent ? resolve(parent, depth + 1) : IDENTITY;
    const turn = local.get(bone.name);
    const [x, y, z] = [bone.bindMatrix[12], bone.bindMatrix[13], bone.bindMatrix[14]];
    const delta = turn ? multiply(inherited, multiply(translation(x, y, z), multiply(turn, translation(-x, -y, -z)))) : inherited;
    deltas.set(bone.name, delta);
    return delta;
  };
  for (const bone of rig) resolve(bone, 0);
  return deltas;
}

/**
 * Where the avatar draws every vertex: Σ weight × bone delta × bind offset × stored position. Without deltas it is the
 * bind pose, which equals the stored positions when the file was bound to the avatar's own bind pose. `byName`, for the
 * bind pose, takes each joint's name offset instead: where a tool that matches bones by name draws the vertex.
 */
export function skinPositions(geometry: SkinnedGeometry, deltas?: Map<string, readonly number[]>, byName = false): Float32Array {
  const matrices: (readonly number[])[] = [];
  geometry.joints.forEach((joint, index) => {
    // a helper moves exactly as the joint that carries it: one product per rig slot, however many helpers hang from it
    if (joint.carrierJoint !== null && joint.carrierJoint !== index) {
      matrices.push(matrices[joint.carrierJoint]);
      return;
    }
    const delta = (joint.carrier !== null && deltas?.get(joint.carrier)) || IDENTITY;
    const offset = byName ? joint.nameOffset ?? joint.bindOffset : joint.bindOffset;
    matrices.push(offset ? multiply(delta, offset) : delta);
  });
  const out = new Float32Array(geometry.vertexCount * 3);
  const { positions, influences, weights } = geometry;
  for (let v = 0; v < geometry.vertexCount; v++) {
    const x = positions[v * 3];
    const y = positions[v * 3 + 1];
    const z = positions[v * 3 + 2];
    let total = 0;
    let ox = 0;
    let oy = 0;
    let oz = 0;
    for (let c = 0; c < 4; c++) {
      const w = weights[v * 4 + c];
      if (w === 0) continue;
      const m = matrices[influences[v * 4 + c]];
      ox += w * (m[0] * x + m[4] * y + m[8] * z + m[12]);
      oy += w * (m[1] * x + m[5] * y + m[9] * z + m[13]);
      oz += w * (m[2] * x + m[6] * y + m[10] * z + m[14]);
      total += w;
    }
    // a vertex with no weight is bone-weights' finding (M-10); here it stays where it was stored
    out[v * 3] = total > 0 ? ox : x;
    out[v * 3 + 1] = total > 0 ? oy : y;
    out[v * 3 + 2] = total > 0 ? oz : z;
  }
  return out;
}

function translation(x: number, y: number, z: number): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
}

function axisRotation(axis: "x" | "y" | "z", degrees: number): number[] {
  const angle = (degrees * Math.PI) / 180;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  if (axis === "x") return [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1];
  if (axis === "y") return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1];
  return [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}
