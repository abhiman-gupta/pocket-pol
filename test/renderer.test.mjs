import assert from "node:assert/strict";
import test from "node:test";
import {displayDefaults,displayPixels} from "../web/display.mjs";
import {emitted} from "../web/polarization.mjs";
import {Estimate} from "../web/renderer.mjs";
import {defaultScene} from "../web/scene.mjs";

test("circular emission has no linear component at any source angle",() => {
  const normal = [0,-1,0], forward = [.6,-.8,0];
  for (const ellipticity of [-1,1]) {
    for (const angle of [-90,-30,0,45,90]) {
      const [i,q,u,v] = emitted([.75,angle,ellipticity],forward,normal);
      assert.equal(i,1);
      assert.equal(Math.hypot(q,u),0);
      assert.equal(v,.75*ellipticity);
    }
  }
});

test("AoLP is undefined on a directly visible circular source",() => {
  for (const ellipticity of [-1,1]) {
    const estimate = new Estimate({...defaultScene,size:32,max_depth:1,source_dop:1,
      source_ellipticity:ellipticity,source_aolp:45});
    estimate.addSamples(2);
    const frame = estimate.frame();
    const stride = frame.channels*4;
    const offset = frame.pixels.findIndex((value,i) => i%stride===0 && value>0);
    assert.ok(offset>=0,"the camera sees the emitter");
    const pixel = offset/stride;
    const rgba = displayPixels(frame,displayDefaults("aolp"));
    assert.deepEqual([...rgba.subarray(pixel*4,pixel*4+4)],[0,0,0,255]);
  }
});

test("adjacent seeds do not repeat the previous seed's next sample",() => {
  const settings = {...defaultScene,size:12};
  for (const seed of [0,1,0xffffffff]) {
    const first = new Estimate(settings,seed);
    const next = new Estimate(settings,(seed+1)>>>0);
    first.addSamples(1);
    next.addSamples(1);
    const combined = first.sum.map((value,i) => value+next.sum[i]);
    first.addSamples(1);
    assert.ok(first.sum.some((value,i) => value!==combined[i]),"seed "+seed+" repeated a sample");
  }
});

test("a fixed seed reproduces the film across batch sizes",() => {
  const settings = {...defaultScene,size:12};
  for (const seed of [0,7,0xffffffff]) {
    const whole = new Estimate(settings,seed);
    const batched = new Estimate(settings,seed);
    whole.addSamples(3);
    batched.addSamples(1);
    batched.addSamples(2);
    assert.deepEqual(batched.frame().pixels,whole.frame().pixels);
  }
});
