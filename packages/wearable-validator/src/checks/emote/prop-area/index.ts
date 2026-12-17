/** E-10 Prop area — a prop that leaves the animation area reaches into other players and the scene around the avatar. */
import { emoteOnly, round3 } from "../../../logic/animation.js";
import { propBounds, type PropBounds } from "../../../logic/prop-bounds.js";
import { finding, type CheckContext, type CheckDefinition, type CheckMeta, type Finding, type ParsedModel } from "../../../types.js";
import { EMOTES } from "../../docs.js";

const meta: CheckMeta = { name: "prop-area", group: "emote", rule: "E-10", docs: `${EMOTES}#ground-reference-and-animation-area` };

function boundsOf(ctx: CheckContext, model: ParsedModel): PropBounds | undefined {
  const { expectedFps, maxFrames, propArea } = ctx.manifest.emote;
  return propBounds(model.doc, { framesPerSecond: expectedFps, maxFrames, minVisibleMeters: propArea.minVisibleMeters });
}

/** The furthest the props get from the centre along the cube's two horizontal axes. */
const reach = ({ min, max }: PropBounds): number => Math.max(-min[0], max[0], -min[2], max[2]);

export const propArea: CheckDefinition = {
  ...meta,
  title: "Prop area",
  describe: "every prop stays inside the 4x4x4 m animation area through the whole clip",
  explanation: "Props can move freely inside the animation area, a cube of 4 x 4 x 4 m centred on the avatar, but must never leave it. The cylinder in the Builder is smaller: it is the limit for the avatar's root, not for the props.",
  fix: "Open the Animation_Area_Reference collection of the avatar file in Blender, play the whole clip and move or scale down every prop that leaves the cube. A prop that waits outside until it appears must be scaled to 0 until then.",
  details: "Plays every clip that moves a prop at the expected frame rate and follows each prop vertex through its bones. Compares the furthest point from the centre on each horizontal axis with half of emote.propArea.widthMeters, and the highest point with heightMeters, plus toleranceMeters. Parts scaled below minVisibleMeters are hidden and not measured. How far a prop goes below the ground is not limited.",
  appliesTo: emoteOnly,
  measure: (ctx) => {
    const measured = ctx.models.flatMap((model) => boundsOf(ctx, model) ?? []);
    if (measured.length === 0) return undefined;
    return `${round3(Math.max(...measured.map(reach)))} m from the centre, ${round3(Math.max(...measured.map(({ max }) => max[1])))} m high`;
  },
  run: (ctx) => {
    const findings: Finding[] = [];
    const { widthMeters, heightMeters, toleranceMeters } = ctx.manifest.emote.propArea;
    for (const model of ctx.models) {
      const bounds = boundsOf(ctx, model);
      if (!bounds) continue;
      const side = reach(bounds);
      if (side > widthMeters / 2 + toleranceMeters) {
        findings.push(
          finding(meta, "error", `A prop gets ${round3(side)} m away from the centre of the animation area — props must stay within ${widthMeters / 2} m of it on every side during the whole emote. Move it closer or scale it down.`, {
            where: model.mainFile,
            measured: round3(side),
            limit: widthMeters / 2,
            data: { metric: "side" }
          })
        );
      }
      if (bounds.max[1] > heightMeters + toleranceMeters) {
        findings.push(
          finding(meta, "error", `A prop reaches ${round3(bounds.max[1])} m high — props must stay below ${heightMeters} m during the whole emote. Lower it or scale it down.`, {
            where: model.mainFile,
            measured: round3(bounds.max[1]),
            limit: heightMeters,
            data: { metric: "height" }
          })
        );
      }
    }
    return findings;
  }
};
