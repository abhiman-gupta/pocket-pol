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
