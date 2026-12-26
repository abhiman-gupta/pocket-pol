import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import {openGpu} from "../web/gpu.mjs";
import {renderHeadlessGpu} from "../web/headless.mjs";
import {exportChannels} from "../web/renderer.mjs";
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

test("headless GPU rendering snapshots settings before initialization and progress callbacks",async t => {
  const settings = {...defaultScene,size:32,max_depth:1};
  const submitted = {...settings};
  const render = renderHeadlessGpu(settings,7,9,() => {
    settings.max_depth = 4;
    settings.yaw = 45;
  });
  settings.size = 128;
  let frame;
  try {
    frame = await render;
  } catch (error) {
    if (error.message!=="No hardware WebGPU adapter was found") throw error;
  }
  if (!frame) return t.skip("requires Dawn and a hardware WebGPU adapter");
  assert.equal(frame.size,submitted.size);
  assert.deepEqual(frame.settings,submitted);
});

test("a GPU estimate keeps its own metadata across batches and returned frames",async t => {
  let dawn;
  try {
    dawn = await import("webgpu");
  } catch (error) {
    if (error.code==="ERR_MODULE_NOT_FOUND" && error.message.includes("package 'webgpu'")) return t.skip("requires Dawn");
    throw error;
  }
  const gpu = await openGpu({gpu:dawn.create([]),bufferUsage:dawn.globals.GPUBufferUsage,
    mapMode:dawn.globals.GPUMapMode,loadShader:() => readFile(new URL("../web/trace.wgsl",import.meta.url),"utf8")});
  if (!gpu) return t.skip("requires a hardware WebGPU adapter");
  t.after(() => gpu.dispose());
  const submitted = {...defaultScene,size:32,max_depth:1};
  const settings = {...submitted};
  const pending = gpu.newEstimate(settings,7);
  settings.size = 512;
  const estimate = await pending;
  try {
    const first = await estimate.addSamples(1);
    first.settings.yaw = 45;
    settings.max_depth = 4;
    const frame = await estimate.addSamples(1);
    const {metadata} = exportChannels(frame);
    assert.deepEqual(metadata.shape,[32,32,15]);
    assert.deepEqual(metadata.scene_settings,submitted);
  } finally {
    estimate.dispose();
  }
});
