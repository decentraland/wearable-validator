/** Where an emote's props are drawn over its clip: the box every visible prop vertex stays in, frame by frame. */
import type { Animation, AnimationChannel, Document, Mesh, Node, Skin } from "@gltf-transform/core";
import { channelKeys, clipDuration, keyTime, parentNode } from "./animation.js";
import { colliderNodes, multiply, walkDown } from "./gltf.js";

export interface PropBounds {
  min: [number, number, number];
  max: [number, number, number];
}

export interface PropBoundsOptions {
  framesPerSecond: number;
  maxFrames: number;
  /** A part drawn smaller than this is hidden: props are parked anywhere while their scale hides them. */
  minVisibleMeters: number;
  /** What is measured at most, counted once for every node that draws it. */
  maxVertices: number;
  /** Clips measured at most: `animation-clips` rejects more, and each costs frames × vertices. */
  maxClips: number;
}

type Matrix = readonly number[];

/** Copies of the avatar left over from making the emote. The client hides them by these names (EmotePlayer in unity-explorer). */
const AVATAR_COPY = /_reference|_basemesh$|^m_mask_/i;

/**
 * Undefined when the emote draws no prop, or how many vertices it draws when they are over maxVertices. Shape keys are
 * not applied.
 */
export function propBounds(doc: Document, { framesPerSecond, maxFrames, minVisibleMeters, maxVertices, maxClips }: PropBoundsOptions): PropBounds | number | undefined {
  const clips = doc.getRoot().listAnimations();
  // with a single clip, the avatar's, the client draws nothing from the file
  if (clips.length < 2) return undefined;
  const { nodes, meshes } = drawnNodes(doc);
  const drawn = drawnMeshes(meshes, minVisibleMeters);
  const vertices = drawn.reduce((total, { geometry }) => total + geometry.positions.length / 3, 0);
  if (vertices === 0) return undefined;
  if (vertices > maxVertices) return vertices;

  const needed = new Set<Node>();
  for (const { parts } of drawn) for (const { node } of parts) for (let up: Node | null = node; up && !needed.has(up); up = parentNode(up)) needed.add(up);
  const ordered = nodes.filter((node) => needed.has(node)).map((node) => ({ node, parent: parentNode(node) }));

  const min: PropBounds["min"] = [Infinity, Infinity, Infinity];
  const max: PropBounds["max"] = [-Infinity, -Infinity, -Infinity];
  const measure = (channels: Map<Node, Map<string, AnimationChannel>>, time: number) => {
    const worlds = new Map<Node, Matrix>();
    for (const { node, parent } of ordered) {
      const local = localAt(node, channels.get(node), time);
      worlds.set(node, parent ? multiply(worlds.get(parent)!, local) : local);
    }
    for (const { parts, geometry } of drawn) {
      const matrices = parts.map(({ node, bind }) => (bind ? multiply(worlds.get(node)!, bind) : worlds.get(node)!));
      const visible = matrices.map((m, part) => Math.max(...[0, 4, 8].map((c) => Math.hypot(m[c], m[c + 1], m[c + 2]))) * geometry.extents[part] > minVisibleMeters);
      const { positions, starts, joints, weights } = geometry;
      for (let i = 0; i < starts.length - 1; i++) {
        const [px, py, pz] = [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]];
        let [x, y, z, shown] = [0, 0, 0, false];
        for (let k = starts[i]; k < starts[i + 1]; k++) {
          const m = matrices[joints[k]];
          const weight = weights[k];
          x += weight * (m[0] * px + m[4] * py + m[8] * pz + m[12]);
          y += weight * (m[1] * px + m[5] * py + m[9] * pz + m[13]);
          z += weight * (m[2] * px + m[6] * py + m[10] * pz + m[14]);
          shown ||= visible[joints[k]];
        }
        if (!shown) continue;
        if (x < min[0]) min[0] = x;
        if (x > max[0]) max[0] = x;
        if (y < min[1]) min[1] = y;
        if (y > max[1]) max[1] = y;
        if (z < min[2]) min[2] = z;
        if (z > max[2]) max[2] = z;
      }
    }
  };

  const moving = clips.map((clip) => ({ clip, channels: channelsByNode(clip) })).filter(({ channels }) => [...channels.keys()].some((node) => needed.has(node)));
  if (moving.length === 0) measure(new Map(), 0);
  // each clip on its own, over the rest pose: a social emote plays them one at a time, and only one may move the props
  for (const { clip, channels } of moving.slice(0, maxClips)) {
    const seconds = clipDuration(clip);
    const frames = Math.min(Math.ceil(seconds * framesPerSecond), maxFrames);
    for (let frame = 0; frame <= frames; frame++) measure(channels, frames ? (seconds * frame) / frames : 0);
  }
  return min[0] === Infinity ? undefined : { min, max };
}

/** Every node, parents first, and the ones whose mesh the client draws. */
function drawnNodes(doc: Document): { nodes: Node[]; meshes: Node[] } {
  const colliders = colliderNodes(doc);
  const inScene = new Set(doc.getRoot().listScenes().flatMap((scene) => scene.listChildren()));
  const nodes: Node[] = [];
  walkDown(doc, (node, parent) => {
    if (parent && inScene.has(parent)) inScene.add(node);
    nodes.push(node);
  });
  return { nodes, meshes: nodes.filter((node) => node.getMesh() && inScene.has(node) && !colliders.has(node) && !AVATAR_COPY.test(node.getName())) };
}

function channelsByNode(clip: Animation): Map<Node, Map<string, AnimationChannel>> {
  const channels = new Map<Node, Map<string, AnimationChannel>>();
  for (const channel of clip.listChannels()) {
    const node = channel.getTargetNode();
    const path = channel.getTargetPath();
    if (!node || !path || !channelKeys(channel)?.count) continue;
    const own = channels.get(node) ?? new Map<string, AnimationChannel>();
    channels.set(node, own.set(path, channel));
  }
  return channels;
}

interface Geometry {
  positions: Float64Array;
  /** Where each vertex's joints and weights start; one more entry closes the last. */
  starts: number[];
  joints: number[];
  weights: number[];
  /** The largest side of what follows each joint, or of the whole mesh when that is too small to tell. */
  extents: number[];
}

/** Each mesh with what moves it: its node, or the joints of its skin. */
function drawnMeshes(nodes: Node[], minExtentToJudge: number): { parts: { node: Node; bind?: Matrix }[]; geometry: Geometry }[] {
  const read = new Map<Mesh, Map<Skin | null, Geometry>>();
  return nodes.flatMap((node) => {
    const mesh = node.getMesh()!;
    const skin = node.getSkin();
    const bySkin = read.get(mesh) ?? new Map<Skin | null, Geometry>();
    const known = bySkin.get(skin);
    // a skin ignores its node's place, so a second node draws the same thing in the same place
    if (known && skin) return [];
    const geometry = known ?? geometryOf(mesh, skin, minExtentToJudge);
    read.set(mesh, bySkin.set(skin, geometry));
    const inverse = skin?.getInverseBindMatrices();
    return [{ parts: skin ? skin.listJoints().map((joint, i) => ({ node: joint, bind: inverse?.getElement(i, []) })) : [{ node }], geometry }];
  });
}

function geometryOf(mesh: Mesh, skin: Skin | null, minExtentToJudge: number): Geometry {
  const jointCount = skin ? skin.listJoints().length : 1;
  const primitives = mesh.listPrimitives();
  const positions = new Float64Array(3 * primitives.reduce((total, primitive) => total + (primitive.getAttribute("POSITION")?.getCount() ?? 0), 0));
  const geometry: Geometry = { positions, starts: [0], joints: [], weights: [], extents: [] };
  const low = Array.from({ length: jointCount }, () => [Infinity, Infinity, Infinity]);
  const high = Array.from({ length: jointCount }, () => [-Infinity, -Infinity, -Infinity]);
  let vertex = 0;
  for (const primitive of primitives) {
    const position = primitive.getAttribute("POSITION");
    const sets = skin ? [0, 1].flatMap((set) => {
      const joints = primitive.getAttribute(`JOINTS_${set}`);
      const weights = primitive.getAttribute(`WEIGHTS_${set}`);
      return joints && weights ? [{ joints, weights }] : [];
    }) : [];
    for (let i = 0; i < (position?.getCount() ?? 0); i++, vertex++) {
      const point = position!.getElement(i, [0, 0, 0]);
      positions.set(point, vertex * 3);
      let influences = sets.flatMap(({ joints, weights }): number[][] => {
        const shares = weights.getElement(i, []);
        return joints.getElement(i, []).map((joint, k) => [joint, shares[k]]);
      }).filter(([joint, share]) => share > 0 && joint < jointCount);
      if (influences.length === 0) influences = [[0, 1]];
      const total = influences.reduce((sum, [, share]) => sum + share, 0);
      for (const [joint, share] of influences) {
        geometry.joints.push(joint);
        geometry.weights.push(share / total);
        for (let axis = 0; axis < 3; axis++) {
          low[joint][axis] = Math.min(low[joint][axis], point[axis]);
          high[joint][axis] = Math.max(high[joint][axis], point[axis]);
        }
      }
      geometry.starts.push(geometry.joints.length);
    }
  }
  const extentOf = (from: number[], to: number[]) => Math.max(0, ...from.map((value, axis) => to[axis] - value));
  const whole = extentOf(
    [0, 1, 2].map((axis) => Math.min(...low.map((from) => from[axis]))),
    [0, 1, 2].map((axis) => Math.max(...high.map((to) => to[axis]))),
  );
  // a bone holding a single vertex spans nothing, so its own size would always read as hidden
  geometry.extents = low.map((from, joint) => {
    const own = extentOf(from, high[joint]);
    return own >= minExtentToJudge ? own : whole;
  });
  return geometry;
}

function localAt(node: Node, channels: Map<string, AnimationChannel> | undefined, time: number): Matrix {
  if (!channels) return node.getMatrix();
  const value = (path: string, rest: number[]): number[] => (channels.has(path) ? sample(channels.get(path)!, time, rest.length) : rest);
  return compose(value("translation", node.getTranslation()), value("rotation", node.getRotation()), value("scale", node.getScale()));
}

/** The channel's value as a player interpolates it. */
function sample(channel: AnimationChannel, time: number, size: number): number[] {
  const keys = channelKeys(channel)!;
  const interpolation = keys.sampler.getInterpolation();
  const output = keys.sampler.getOutput()!;
  const cubic = interpolation === "CUBICSPLINE";
  // a cubic key stores its in-tangent, value and out-tangent
  const at = (key: number, part = 1): number[] => output.getElement(cubic ? key * 3 + part : key, new Array<number>(size).fill(0));
  let low = 0;
  let high = keys.count;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (keyTime(keys, middle) <= time) low = middle + 1;
    else high = middle;
  }
  if (low === 0) return at(0);
  if (low === keys.count || interpolation === "STEP") return at(low - 1);
  const start = keyTime(keys, low - 1);
  const span = keyTime(keys, low) - start;
  const t = (time - start) / span;
  const from = at(low - 1);
  const to = at(low);
  if (cubic) {
    const out = at(low - 1, 2);
    const into = at(low, 0);
    const [t2, t3] = [t * t, t * t * t];
    return from.map((v, i) => (2 * t3 - 3 * t2 + 1) * v + (t3 - 2 * t2 + t) * span * out[i] + (3 * t2 - 2 * t3) * to[i] + (t3 - t2) * span * into[i]);
  }
  // the shorter way round, close enough to a slerp between keys a frame apart
  const sign = size === 4 && from.reduce((dot, v, i) => dot + v * to[i], 0) < 0 ? -1 : 1;
  return from.map((v, i) => v + (sign * to[i] - v) * t);
}

function compose([tx, ty, tz]: number[], rotation: number[], [sx, sy, sz]: number[]): Matrix {
  const length = Math.hypot(...rotation) || 1;
  const [x, y, z, w] = rotation.map((v) => v / length);
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1
  ];
}
