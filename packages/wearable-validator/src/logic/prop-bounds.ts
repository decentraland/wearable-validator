/** Where an emote's props are drawn over its clip: the box every visible prop vertex stays in, frame by frame. */
import type { Animation, AnimationChannel, Document, Mesh, Node } from "@gltf-transform/core";
import { channelKeys, clipDuration, keyTime, parentNode } from "./animation.js";
import { colliderNodes, transformPoint } from "./gltf.js";

export interface PropBounds {
  min: [number, number, number];
  max: [number, number, number];
}

export interface PropBoundsOptions {
  framesPerSecond: number;
  maxFrames: number;
  /** A part drawn smaller than this is hidden: props are parked anywhere while their scale hides them. */
  minVisibleMeters: number;
}

type Matrix = number[];

/** Undefined when the emote draws nothing besides the avatar. Morph targets are not applied. */
export function propBounds(doc: Document, { framesPerSecond, maxFrames, minVisibleMeters }: PropBoundsOptions): PropBounds | undefined {
  const inScene = new Set<Node>();
  for (const scene of doc.getRoot().listScenes()) scene.traverse((node) => inScene.add(node));
  const colliders = colliderNodes(doc);
  const drawn = [...inScene].filter((node) => node.getMesh() && !colliders.has(node)).map((node) => drawnMesh(node, node.getMesh()!));
  if (drawn.length === 0) return undefined;

  const moving = new Set(drawn.flatMap(({ parts }) => parts.flatMap(({ node }) => withParents(node))));
  const all = doc.getRoot().listAnimations();
  const clips = all.filter((clip) => clip.listChannels().some((channel) => moving.has(channel.getTargetNode()!) && channelKeys(channel)?.count));
  const min: PropBounds["min"] = [Infinity, Infinity, Infinity];
  const max: PropBounds["max"] = [-Infinity, -Infinity, -Infinity];
  const poses = clips.length ? clips.flatMap((clip) => {
    // a social emote plays its clips one at a time; what this one leaves alone may follow the avatar's
    const channels = channelsByNode([...all.filter((other) => other !== clip), clip]);
    const seconds = clipDuration(clip);
    const frames = Math.min(Math.ceil(seconds * framesPerSecond), maxFrames);
    return Array.from({ length: frames + 1 }, (_, frame) => ({ channels, time: frames ? (seconds * frame) / frames : 0 }));
  }) : [{ channels: channelsByNode([]), time: 0 }];
  for (const { channels, time } of poses) {
    const worlds = new Map<Node, Matrix>();
    const worldOf = (node: Node): Matrix => {
      let world = worlds.get(node);
      if (!world) {
        const local = localAt(node, channels.get(node), time);
        const parent = parentNode(node);
        world = parent ? multiply(worldOf(parent), local) : local;
        worlds.set(node, world);
      }
      return world;
    };
    for (const { parts, vertices } of drawn) {
      const matrices = parts.map(({ node, bind }) => (bind ? multiply(worldOf(node), bind) : worldOf(node)));
      const visible = matrices.map((m, part) => Math.max(...[0, 4, 8].map((c) => Math.hypot(m[c], m[c + 1], m[c + 2]))) * parts[part].extent > minVisibleMeters);
      for (const { position, influences } of vertices) {
        if (!influences.some(([part]) => visible[part])) continue;
        const point = [0, 0, 0];
        for (const [part, weight] of influences) transformPoint(matrices[part], position).forEach((value, axis) => (point[axis] += value * weight));
        for (let axis = 0; axis < 3; axis++) {
          if (point[axis] < min[axis]) min[axis] = point[axis];
          if (point[axis] > max[axis]) max[axis] = point[axis];
        }
      }
    }
  }
  return min[0] === Infinity ? undefined : { min, max };
}

function withParents(node: Node): Node[] {
  const parent = parentNode(node);
  return parent ? [node, ...withParents(parent)] : [node];
}

/** When two clips move the same node, the last one wins. */
function channelsByNode(clips: Animation[]): Map<Node, Map<string, AnimationChannel>> {
  const channels = new Map<Node, Map<string, AnimationChannel>>();
  for (const channel of clips.flatMap((clip) => clip.listChannels())) {
    const node = channel.getTargetNode();
    const path = channel.getTargetPath();
    if (!node || !path || !channelKeys(channel)?.count) continue;
    channels.set(node, (channels.get(node) ?? new Map<string, AnimationChannel>()).set(path, channel));
  }
  return channels;
}

interface Part {
  node: Node;
  bind?: Matrix;
  /** The largest side of the geometry that follows it. */
  extent: number;
}

interface Vertex {
  position: [number, number, number];
  /** Index into the mesh's parts, and the share of the vertex that follows it. */
  influences: [part: number, weight: number][];
}

/** A mesh with what moves it: its node, or the joints of its skin. */
function drawnMesh(node: Node, mesh: Mesh) {
  const skin = node.getSkin();
  const inverse = skin?.getInverseBindMatrices();
  const parts: Part[] = skin ? skin.listJoints().map((joint, i) => ({ node: joint, bind: inverse?.getElement(i, []), extent: 0 })) : [{ node, extent: 0 }];
  const vertices: Vertex[] = [];
  const low = parts.map(() => [Infinity, Infinity, Infinity]);
  const high = parts.map(() => [-Infinity, -Infinity, -Infinity]);
  for (const primitive of mesh.listPrimitives()) {
    const positions = primitive.getAttribute("POSITION");
    const joints = primitive.getAttribute("JOINTS_0");
    const weights = primitive.getAttribute("WEIGHTS_0");
    for (let i = 0; i < (positions?.getCount() ?? 0); i++) {
      const position = positions!.getElement(i, [0, 0, 0]) as Vertex["position"];
      let influences: Vertex["influences"] = [[0, 1]];
      if (skin && joints && weights) {
        const of = joints.getElement(i, []);
        const shares = weights.getElement(i, []);
        const total = shares.reduce((sum, share) => sum + share, 0) || 1;
        influences = of.flatMap((part, k) => (shares[k] > 0 && parts[part] ? [[part, shares[k] / total] as [number, number]] : []));
      }
      for (const [part] of influences) position.forEach((value, axis) => {
        low[part][axis] = Math.min(low[part][axis], value);
        high[part][axis] = Math.max(high[part][axis], value);
      });
      vertices.push({ position, influences });
    }
  }
  parts.forEach((part, i) => (part.extent = Math.max(0, ...high[i].map((value, axis) => value - low[i][axis]))));
  return { parts, vertices };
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

function multiply(a: Matrix, b: Matrix): Matrix {
  const out = new Array<number>(16);
  for (let column = 0; column < 4; column++)
    for (let row = 0; row < 4; row++) out[column * 4 + row] = a[row] * b[column * 4] + a[4 + row] * b[column * 4 + 1] + a[8 + row] * b[column * 4 + 2] + a[12 + row] * b[column * 4 + 3];
  return out;
}
