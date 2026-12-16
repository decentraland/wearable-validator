/** The moments of an emote's clip to look at before a signature: unpredictable, so that a creator cannot hide a picture between them. */
import type { Animation, Document, Node } from "@gltf-transform/core";
import { manifest } from "../manifest/index.js";
import { channelKeys, clipDuration, keyTime, keyValue, parentNode } from "./animation.js";

/** A span of the clip, in seconds, in which a part that its scale hides at other times is visible. */
export type Window = [from: number, to: number];

const CLIP_TOLERANCE_SECONDS = 0.1;
const SCAN_STEP_SECONDS = 1 / 60;

/** Uniform in [0, 1) from the system's random source: Math.random can be predicted. */
const random = (): number => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;

/** The length the player measures fractions against, the avatar clip's; or why fractions of it do not cover the emote. */
export function clipSeconds(doc: Document): number | string {
  const clips = doc.getRoot().listAnimations();
  const avatar = clips.find((clip) => /_avatar$/i.test(clip.getName())) ?? clips[0];
  const seconds = avatar ? clipDuration(avatar) : 0;
  if (seconds <= 0) return "the emote has no clip to look through";
  if (clips.some((clip) => clipDuration(clip) > seconds + CLIP_TOLERANCE_SECONDS)) return "a prop's clip is longer than the avatar's, and its end is not rendered";
  return seconds;
}

/** Every window in which an animated scale shows its node, its animated parents included; or why they cannot be read. */
export function visibleWindows(doc: Document, seconds: number): Window[] | string {
  const clips = doc.getRoot().listAnimations();
  const times = scanTimes(clips, seconds);
  const tracks: { node: Node; scales: number[][] }[] = [];
  for (const channel of clips.flatMap((clip) => clip.listChannels())) {
    const node = channel.getTargetNode();
    const keys = channelKeys(channel);
    if (channel.getTargetPath() !== "scale" || !node || !keys?.count) continue;
    const interpolation = keys.sampler.getInterpolation();
    if (interpolation === "CUBICSPLINE") return `the scale of "${node.getName()}" is animated along curves, so when it is visible is not known`;
    let next = 0;
    tracks.push({
      node,
      scales: times.map((time) => {
        while (next < keys.count && keyTime(keys, next) <= time) next++;
        const before = keyValue(keys, Math.max(next - 1, 0), 3);
        if (next === 0 || next === keys.count || interpolation === "STEP") return before;
        const start = keyTime(keys, next - 1);
        const part = (time - start) / (keyTime(keys, next) - start);
        return keyValue(keys, next, 3).map((value, axis) => before[axis] + (value - before[axis]) * part);
      })
    });
  }
  const byNode = new Map(tracks.map((track) => [track.node, track.scales]));
  return tracks.flatMap(({ node, scales }) => {
    const chain = [scales];
    for (let parent = parentNode(node); parent; parent = parentNode(parent)) if (byNode.has(parent)) chain.push(byNode.get(parent)!);
    // the second largest axis: a part flattened along one axis still shows a picture
    const sizes = times.map((_, i) => [0, 1, 2].map((axis) => Math.abs(chain.reduce((size, values) => size * values[i][axis], 1))).sort((a, b) => a - b)[1]);
    return windowsOf(times, sizes);
  });
}

function scanTimes(clips: Animation[], seconds: number): number[] {
  const times = new Set([seconds]);
  for (let time = 0; time < seconds; time += SCAN_STEP_SECONDS) times.add(time);
  for (const channel of clips.flatMap((clip) => clip.listChannels())) {
    const keys = channel.getTargetPath() === "scale" ? channelKeys(channel) : null;
    for (let i = 0; keys && i < keys.count; i++) if (keyTime(keys, i) <= seconds) times.add(keyTime(keys, i));
  }
  return [...times].sort((a, b) => a - b);
}

function windowsOf(times: number[], sizes: number[]): Window[] {
  const threshold = sizes.reduce((a, b) => Math.max(a, b), 0) * manifest.signing.minVisibleScale;
  const windows: Window[] = [];
  let start: number | undefined;
  sizes.forEach((size, i) => {
    const visible = size > threshold;
    if (visible) start ??= times[i];
    if (start !== undefined && (!visible || i === sizes.length - 1)) {
      windows.push([start, times[visible ? i : i - 1]]);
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
  const segments = Math.ceil(seconds / manifest.signing.momentSpacingSeconds);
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
