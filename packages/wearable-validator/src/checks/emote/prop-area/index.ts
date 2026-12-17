/** E-10 Prop area — a prop that leaves the animation area reaches into other players and the scene around the avatar. */
import { emoteOnly, round3 } from "../../../logic/animation.js";
import { propBounds, type PropBounds } from "../../../logic/prop-bounds.js";
import { manifest } from "../../../manifest/index.js";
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
  explanation: `Props can move freely inside the animation area, a cube of 4 x 4 x 4 m centred on the avatar, but must not leave it. Up to ${manifest.emote.propArea.warningMarginMeters * 100} cm outside is a warning; more than that is rejected. The cylinder in the Builder is smaller: it is the limit for the avatar's root, not for the props.`,
  fix: "Open the Animation_Area_Reference collection of the avatar file in Blender, play the whole clip and move or scale down every prop that leaves the cube. A prop that waits outside until it appears must be scaled to 0 until then.",
  details: "Plays every clip that moves a prop at the expected frame rate and follows each prop vertex through its bones. Compares the furthest point from the centre on each horizontal axis with half of emote.propArea.widthMeters, and the highest point with heightMeters. Past a limit by at most warningMarginMeters it warns; above that it fails. Parts scaled below minVisibleMeters are hidden and not measured. How far a prop goes below the ground is not limited.",
  appliesTo: emoteOnly,
  measure: (ctx) => {
    const measured = ctx.models.flatMap((model) => boundsOf(ctx, model) ?? []);
    if (measured.length === 0) return undefined;
    return `${round3(Math.max(...measured.map(reach)))} m from the centre, ${round3(Math.max(...measured.map(({ max }) => max[1])))} m high`;
  },
  run: (ctx) => {
    const findings: Finding[] = [];
    const { widthMeters, heightMeters, warningMarginMeters } = ctx.manifest.emote.propArea;
    for (const model of ctx.models) {
      const bounds = boundsOf(ctx, model);
      if (!bounds) continue;
      const measures = [
        { metric: "side", measured: round3(reach(bounds)), limit: widthMeters / 2, what: "gets", where: "away from the centre of the animation area", fix: "Move it closer or scale it down." },
        { metric: "height", measured: round3(bounds.max[1]), limit: heightMeters, what: "reaches", where: "high", fix: "Lower it or scale it down." }
      ];
      for (const { metric, measured, limit, what, where, fix } of measures) {
        if (measured <= limit) continue;
        const tolerated = round3(limit + warningMarginMeters);
        const within = measured <= tolerated;
        findings.push(
          finding(meta, within ? "warning" : "error",
            `A prop ${what} ${measured} m ${where}, and the limit is ${limit} m during the whole emote; up to ${tolerated} m is accepted${within ? " with a warning" : ""}. ${fix}`,
            { where: model.mainFile, measured, limit, data: { metric, tolerated } })
        );
      }
    }
    return findings;
  }
};
