import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Document, Node } from "@gltf-transform/core";
import { WebIO } from "@gltf-transform/core";
import { manifest, validate } from "../../../index.js";
import { parseGlb } from "../../../logic/gltf.js";
import { of, runChecks } from "#test/helpers/emote.js";
import { syntheticGlb, type SyntheticAnimationOptions } from "#test/helpers/synthetic.js";

const { widthMeters, heightMeters, warningMarginMeters } = manifest.emote.propArea;
const avatar: SyntheticAnimationOptions = { name: "Test_Avatar", seconds: 2 };
const clip = (path: "translation" | "scale", values: number[][], targetNode = "Prop_Bone_0", name = "Test_Prop"): SyntheticAnimationOptions => ({
  name, seconds: 2, targetNode, path, times: values.map((_, i) => (2 * i) / (values.length - 1)), values: values.flat()
});
const run = async (...animations: SyntheticAnimationOptions[]) => of(await runChecks({ prop: { bones: 1 }, animations: [avatar, ...animations] }, ["prop-area"]), "prop-area");
/** The same emote after `change`, for what the options cannot describe. */
const runChanged = async (change: (doc: Document, node: (name: string) => Node) => void, ...animations: SyntheticAnimationOptions[]) => {
  const { doc } = await parseGlb(await syntheticGlb({ prop: { bones: 1 }, animations: [avatar, ...animations] }));
  change(doc, (name) => doc.getRoot().listNodes().find((node) => node.getName() === name)!);
  return of(await validate(await new WebIO().writeBinary(doc), { checks: ["prop-area"], itemType: "emote" }), "prop-area");
};
const still = clip("translation", [[0, 0, 0], [0, 0, 0]]);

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

  it("measures a skinned prop whose bones each hold a single vertex", async () => {
    const { doc } = await parseGlb(await syntheticGlb({ prop: { bones: 64 }, animations: [avatar, still] }));
    const primitive = doc.getRoot().listMeshes().find((mesh) => mesh.getName() !== "Avatar_Mesh" && mesh.listPrimitives()[0].getAttribute("JOINTS_0"))!.listPrimitives()[0];
    const position = primitive.getAttribute("POSITION")!;
    const joints = primitive.getAttribute("JOINTS_0")!;
    assert.ok(position.getCount() <= 64);
    // each corner on its own bone, 6 m wide: no bone's own vertices span anything
    for (let i = 0; i < position.getCount(); i++) {
      position.setElement(i, position.getElement(i, [0, 0, 0]).map((value) => Math.sign(value) * 3));
      joints.setElement(i, [i, 0, 0, 0]);
    }
    const findings = of(await validate(await new WebIO().writeBinary(doc), { checks: ["prop-area"], itemType: "emote" }), "prop-area");
    assert.equal(findings.length, 1);
  });

  it("ignores a prop parked outside while its scale hides it", async () => {
    const parked = clip("translation", [[9, 0, 0], [9, 0, 0]]);
    assert.deepEqual(await runChanged((_, node) => node("Prop_Bone_0").setScale([0, 0, 0]), parked), []);
    assert.equal((await run(parked)).length, 1);
  });

  it("does not measure what the client hides: copies of the avatar, and an emote with one clip", async () => {
    for (const name of ["M_Head_BaseMesh", "M_Mask_Eyes", "Ground_Reference"]) {
      const add = (called: string) => (doc: Document, node: (name: string) => Node) => void doc.getRoot().listScenes()[0].addChild(doc.createNode(called).setMesh(node("prop_node").getMesh()).setTranslation([5, 0, 0]));
      assert.deepEqual(await runChanged(add(name), still), []);
      assert.equal((await runChanged(add("Chair"), still)).length, 1);
    }
    assert.deepEqual(await runChanged((_, node) => void node("Prop_Bone_0").setTranslation([5, 0, 0])), []);
  });

  it("measures each clip over the rest pose, not over another clip's", async () => {
    // the outcome takes the bone 1.4 m away; the start moves only the armature, 1.4 m the same way
    const outcome = clip("translation", [[1.4, 0, 0], [1.4, 0, 0]], "Prop_Bone_0", "Outcome_Prop");
    assert.deepEqual(await run(outcome, clip("translation", [[1.4, 0, 0], [1.4, 0, 0]], "Armature_Prop", "Start_Prop")), []);
  });

  it("measures no more clips than an emote may have, which animation-clips rejects anyway", async () => {
    const far = clip("translation", [[widthMeters, 0, 0], [widthMeters, 0, 0]], "Prop_Bone_0", "Third_Prop");
    const extra = Array.from({ length: manifest.emote.maxClipsWithProps }, (_, i) => clip("translation", [[0, 0, 0], [0, 0, 0]], "Prop_Bone_0", `Extra_${i}_Prop`));
    assert.deepEqual(await run(...extra, far), []);
    assert.equal((await run(far)).length, 1);
  });

  it("rejects props with too many vertices to measure, and survives very deep hierarchies", async () => {
    const result = await runChecks({ prop: { triangles: manifest.emote.propArea.maxVertices / 3 + 1 }, animations: [avatar, still] }, ["prop-area"]);
    assert.deepEqual(of(result, "prop-area").map(({ data }) => data?.metric), ["vertices"]);
    const deep = await runChanged((doc, node) => {
      let parent = node("Armature_Prop");
      for (let i = 0; i < 2000; i++) {
        const child = doc.createNode(`level_${i}`);
        parent.addChild(child);
        parent = child;
      }
      parent.addChild(doc.createNode("tip").setMesh(node("prop_node").getMesh()).setTranslation([3, 0, 0]));
    }, still);
    assert.equal(deep.length, 1);
  });

  it("says nothing about an emote without props", async () => {
    const result = await runChecks({ animations: [avatar] }, ["prop-area"]);
    assert.deepEqual(of(result, "prop-area"), []);
  });
});
