import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { manifest } from "../../../index.js";
import { of, runChecks } from "#test/helpers/emote.js";
import type { SyntheticAnimationOptions } from "#test/helpers/synthetic.js";

const { widthMeters, heightMeters, warningMarginMeters } = manifest.emote.propArea;
const avatar: SyntheticAnimationOptions = { name: "Test_Avatar", seconds: 2 };
const clip = (path: "translation" | "scale", values: number[][], targetNode = "Prop_Bone_0", name = "Test_Prop"): SyntheticAnimationOptions => ({
  name, seconds: 2, targetNode, path, times: values.map((_, i) => (2 * i) / (values.length - 1)), values: values.flat()
});
const run = async (...animations: SyntheticAnimationOptions[]) => of(await runChecks({ prop: { bones: 1 }, animations: [avatar, ...animations] }, ["prop-area"]), "prop-area");

describe("prop-area (E-10)", () => {
  it("passes a prop that moves inside the cube, past the avatar's own 1 m", async () => {
    assert.deepEqual(await run(clip("translation", [[0, 0, 0], [1.5, 2, 1.5], [0, 0, 0]])), []);
  });

  it("errors when a prop leaves the cube to any side, even for a moment", async () => {
    for (const away of [[3, 0, 0], [-3, 0, 0], [0, 0, 3], [0, 0, -3]]) {
      const findings = await run(clip("translation", [[0, 0, 0], away, [0, 0, 0]]));
      assert.equal(findings.length, 1);
      assert.equal(findings[0].severity, "error");
      assert.equal(findings[0].limit, widthMeters / 2);
      assert.ok(Number(findings[0].measured) >= 3);
    }
  });

  it("errors when a prop goes over the cube", async () => {
    const findings = await run(clip("translation", [[0, 0, 0], [0, heightMeters + 1, 0], [0, 0, 0]]));
    assert.deepEqual(findings.map(({ data, limit }) => [data?.metric, limit]), [["height", heightMeters]]);
  });

  it("only warns up to the margin past a side or the top", async () => {
    // the prop reaches 0.5 m to every side of its bone
    const [side, top] = [widthMeters / 2 - 0.5, heightMeters - 0.5];
    for (const [past, severity] of [[0, undefined], [warningMarginMeters, "warning"], [warningMarginMeters + 0.01, "error"]] as const)
      for (const place of [[side + past, 0, 0], [0, top + past, 0]]) assert.equal((await run(clip("translation", [place, place])))[0]?.severity, severity, `${place}`);
  });

  it("errors on a prop that never moves, outside for the whole clip", async () => {
    const findings = await run(clip("translation", [[5, 0, 0], [5, 0, 0]]));
    assert.equal(findings.length, 1);
  });

  it("counts a parent's movement and a prop scaled up past the cube", async () => {
    assert.equal((await run(clip("translation", [[0, 0, 0], [3, 0, 0]], "Armature_Prop"))).length, 1);
    assert.ok((await run(clip("scale", [[1, 1, 1], [20, 20, 20]]))).length > 0);
  });

  it("ignores a prop parked outside while its scale hides it", async () => {
    assert.deepEqual(await run(clip("translation", [[9, 0, 0], [9, 0, 0]]), clip("scale", [[0, 0, 0], [0, 0, 0]], "Prop_Bone_0", "Hide_Prop")), []);
  });

  it("says nothing about an emote without props", async () => {
    const result = await runChecks({ animations: [avatar] }, ["prop-area"]);
    assert.deepEqual(of(result, "prop-area"), []);
  });
});
