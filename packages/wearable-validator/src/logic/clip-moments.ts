/** The moments of an emote's clip to look at before a signature: random ones, and more where a prop comes into sight. */
import type { Animation, AnimationChannel, Document, Mesh, Node, Skin } from "@gltf-transform/core";
import { manifest } from "../manifest/index.js";
import { channelKeys, clipDuration, keyTime, keyValue, parentNode } from "./animation.js";

/** A span of the clip, in seconds. */
export type Window = [from: number, to: number];

export interface PropWindows {
  /** When a prop that its scale hides at other times is large enough to see. */
  shown: Window[];
  /** When a prop is far from where it starts, and when it is near. */
  moved: Window[];
}

const CLIP_TOLERANCE_SECONDS = 0.1;
const SCAN_STEP_SECONDS = 1 / 60;

/** Uniform in [0, 1) from the system's random source: Math.random can be predicted. */
export const random = (): number => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;

/** The length the player measures fractions against, the avatar clip's; or why fractions of it do not cover the emote. */
export function clipSeconds(doc: Document): number | string {
  const clips = doc.getRoot().listAnimations();
  const avatar = clips.find((clip) => /_avatar$/i.test(clip.getName())) ?? clips[0];
  const seconds = avatar ? clipDuration(avatar) : 0;
  if (seconds <= 0) return "the emote has no clip to look through";
  if (clips.some((clip) => clipDuration(clip) > seconds + CLIP_TOLERANCE_SECONDS)) return "a prop's clip is longer than the avatar's, and its end is not rendered";
  return seconds;
}

/** The windows of everything the emote draws, its parents' scales included; or why they cannot be read. */
export function propWindows(doc: Document, seconds: number): PropWindows | string {
  const { minVisibleMeters, minMoveMeters } = manifest.signing;
  const parts = drawnParts(doc);
  const drawn = new Set(parts.flatMap(({ chain }) => chain));
  const clips = doc.getRoot().listAnimations();
  const channels = clips.flatMap((clip) => clip.listChannels().map((channel) => ({ clip, channel, node: channel.getTargetNode()!, path: channel.getTargetPath() })))
    .filter(({ channel, node, path }) => drawn.has(node) && (path === "scale" || path === "translation") && channelKeys(channel)?.count);
  const times = scanTimes(channels.map(({ channel }) => channel), seconds);
  const scales = new Map<Node, Map<Animation, number[][]>>();
  const moved: Window[] = [];
  for (const { clip, channel, node, path } of channels) {
    if (path === "scale" && channel.getSampler()!.getInterpolation() === "CUBICSPLINE") return `the scale of "${node.getName()}" is animated along curves, so when it is visible is not known`;
    const values = valuesAt(channel, times);
    if (path === "scale") scales.set(node, (scales.get(node) ?? new Map<Animation, number[][]>()).set(clip, values));
    else {
      const metersPerUnit = Math.max(...(parentNode(node)?.getWorldScale() ?? [1]).map(Math.abs));
      const far = values.map((value) => Math.hypot(...value.map((v, axis) => v - values[0][axis])) * metersPerUnit > minMoveMeters);
      moved.push(...windowsOf(times, far), ...windowsOf(times, far.map((away) => !away)));
    }
  }
  const shown = parts.flatMap(({ chain, meters }) =>
    // clip by clip: two can scale the same node
    clips.filter((clip) => chain.some((node) => scales.get(node)?.has(clip))).flatMap((clip) => {
      const tracks = chain.map((node) => {
        const own = scales.get(node);
        const values = own?.get(clip) ?? own?.values().next().value;
        const still = node.getScale();
        return (i: number): number[] => values?.[i] ?? still;
      });
      // the second largest axis: a part flattened along one axis still shows a picture
      const sizes = times.map((_, i) => [0, 1, 2].map((axis) => Math.abs(tracks.reduce((size, track) => size * track(i)[axis], meters))).sort((a, b) => a - b)[1]);
      return windowsOf(times, sizes.map((size) => size > minVisibleMeters));
    })
  );
  return { shown, moved };
}

/** Each node that places geometry, a mesh's own or a joint, with its parents and the geometry's size before their scales. */
function drawnParts(doc: Document): { chain: Node[]; meters: number }[] {
  return doc.getRoot().listNodes().flatMap((node) => {
    const mesh = node.getMesh();
    if (!mesh) return [];
    const extent = largestExtent(mesh);
    const skin = node.getSkin();
    return skin ? skin.listJoints().map((joint, i) => ({ chain: withParents(joint), meters: extent * bindScale(skin, i) })) : [{ chain: withParents(node), meters: extent }];
  });
}

function withParents(node: Node): Node[] {
  const chain = [node];
  for (let parent = parentNode(node); parent; parent = parentNode(parent)) chain.push(parent);
  return chain;
}

function largestExtent(mesh: Mesh): number {
  const extents = mesh.listPrimitives().flatMap((primitive) => {
    const position = primitive.getAttribute("POSITION");
    const min = position?.getMinNormalized([]);
    return position && min ? position.getMaxNormalized([]).map((max, axis) => max - min[axis]) : [];
  });
  return Math.max(0, ...extents);
}

/** What a skin multiplies a joint's scale by: exports often undo the armature's 0.01 here. */
function bindScale(skin: Skin, joint: number): number {
  const matrix = skin.getInverseBindMatrices()?.getElement(joint, []);
  return matrix ? Math.max(...[0, 4, 8].map((column) => Math.hypot(...matrix.slice(column, column + 3)))) : 1;
}

/** A channel's value at each of the ascending times. */
function valuesAt(channel: AnimationChannel, times: number[]): number[][] {
  const keys = channelKeys(channel)!;
  let next = 0;
  return times.map((time) => {
    while (next < keys.count && keyTime(keys, next) <= time) next++;
    const before = keyValue(keys, Math.max(next - 1, 0), 3);
    if (next === 0 || next === keys.count || keys.sampler.getInterpolation() === "STEP") return before;
    const start = keyTime(keys, next - 1);
    const part = (time - start) / (keyTime(keys, next) - start);
    return keyValue(keys, next, 3).map((value, axis) => before[axis] + (value - before[axis]) * part);
  });
}

function scanTimes(channels: AnimationChannel[], seconds: number): number[] {
  const times = new Set([seconds]);
  for (let time = 0; time < seconds; time += SCAN_STEP_SECONDS) times.add(time);
  for (const channel of channels) {
    const keys = channelKeys(channel)!;
    for (let i = 0; i < keys.count; i++) if (keyTime(keys, i) <= seconds) times.add(keyTime(keys, i));
  }
  return [...times].sort((a, b) => a - b);
}

/** The spans of consecutive times that are marked. */
function windowsOf(times: number[], marked: boolean[]): Window[] {
  const windows: Window[] = [];
  let start: number | undefined;
  marked.forEach((on, i) => {
    if (on) start ??= times[i];
    if (start !== undefined && (!on || i === marked.length - 1)) {
      windows.push([start, times[on ? i : i - 1]]);
      start = undefined;
    }
  });
  return windows;
}

/**
 * One random moment in each equal segment of the clip, then the fewest more that put one in every window the first
 * ones missed. Fractions of the clip, with the four decimals the render server tells stills apart by.
 */
export function randomMoments(seconds: number, windows: Window[]): number[] {
  const segments = Math.max(1, Math.ceil(seconds / manifest.signing.momentSpacingSeconds));
  const fractions = Array.from({ length: segments }, (_, i) => (i + random()) / segments);
  let missed = windows.filter(([from, to]) => !fractions.some((fraction) => fraction * seconds >= from && fraction * seconds <= to)).sort((a, b) => a[1] - b[1]);
  while (missed.length > 0) {
    const to = missed[0][1];
    const shared = missed.filter(([from]) => from <= to);
    const from = shared.reduce((latest, window) => Math.max(latest, window[0]), 0);
    fractions.push((from + random() * (to - from)) / seconds);
    missed = missed.filter(([start]) => start > to);
  }
  return [...new Set(fractions.map((fraction) => Math.round(fraction * 10_000) / 10_000))].sort((a, b) => a - b);
}
