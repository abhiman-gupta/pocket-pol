import assert from "node:assert/strict";
import test from "node:test";
import {renderHeadlessGpu} from "../web/headless.mjs";
import {defaultScene,makeScene} from "../web/scene.mjs";

test("a directly visible emitter retains its radiance at high GPU sample counts",async t => {
  // From below, the lamp covers several full pixels. Depth 1 excludes reflected light.
  const settings = {...defaultScene,size:32,max_depth:1,pitch:-80,distance:.25};
  let frame;
  try {
    frame = await renderHeadlessGpu(settings,7,65536,() => {});
  } catch (error) {
    if (error.message!=="No hardware WebGPU adapter was found") throw error;
  }
  if (!frame) return t.skip("requires Dawn and a hardware WebGPU adapter");
  const radiance = makeScene(settings).light.emission;
  for (let c=0; c<frame.channels; c++) {
    let peak = 0;
    for (let i=c*4; i<frame.pixels.length; i+=frame.channels*4) peak = Math.max(peak,frame.pixels[i]);
    assert.ok(Math.abs(peak-radiance[c])/radiance[c]<5e-6,`channel ${c} has peak ${peak}, expected ${radiance[c]}`);
  }
});

test("a rejected async progress callback also rejects GPU rendering",async t => {
  const failure = new Error("cancel GPU render");
  const calls = [];
  try {
    const result = await renderHeadlessGpu({...defaultScene,size:8},7,9,async samples => {
      calls.push(samples);
      await Promise.resolve();
      throw failure;
    });
    if (!result) return t.skip("requires Dawn");
    assert.fail("the callback rejection was ignored");
  } catch (error) {
    if (error.message==="No hardware WebGPU adapter was found") return t.skip(error.message);
    assert.equal(error,failure);
    assert.deepEqual(calls,[8]);
  }
});
