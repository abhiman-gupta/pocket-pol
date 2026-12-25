import assert from "node:assert/strict";
import test from "node:test";
import {displayDefaults,displayPixels} from "../web/display.mjs";
import {emitted} from "../web/polarization.mjs";
import {Estimate} from "../web/renderer.mjs";
import {defaultScene,dot,makeScene,scale,sub,unit} from "../web/scene.mjs";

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

test("close orbits clear both Cornell blocks and keep the requested viewing direction",() => {
  const views = [[0,-52.8],[0,-57.6],[0,-62.4],[-180,-80]];
  for (const [yaw,pitch] of views) {
    const settings = {...defaultScene,size:16,yaw,pitch,distance:.25};
    const estimate = new Estimate(settings);
    const {camera,shapes} = estimate.scene;
    const a = yaw*Math.PI/180, b = pitch*Math.PI/180;
    const requested = scale([Math.sin(a)*Math.cos(b),Math.sin(b),Math.cos(a)*Math.cos(b)],3.9*.25);
    const solids = [shapes.slice(6,12),shapes.slice(12,18)];
    assert.ok(solids.some(faces => faces.every(face => dot(sub(requested,face.corner),face.normal)<0)));
    for (const faces of solids) {
      assert.ok(faces.some(face => dot(sub(camera.eye,face.corner),face.normal)>.0001));
    }
    assert.ok(dot(camera.forward,unit(scale(requested,-1)))>1-1e-12);
    estimate.addSamples(4);
    assert.ok(estimate.frame().pixels.some((value,i) => i%4===0 && value>0));
  }
});

test("close orbits clear the lamp back and both block undersides without turning the camera",() => {
  for (const [yaw,pitch,distance] of [[0,80,.26],[0,80,.27],[43.2,-67.2,.28],[43.2,-67.2,.38],[-129.6,-67.2,.4]]) {
    const settings = {...defaultScene,size:24,yaw,pitch,distance};
    const estimate = new Estimate(settings);
    const {eye,forward} = estimate.scene.camera;
    assert.ok(Math.hypot(...eye)<3.9*distance);
    assert.ok(dot(forward,makeScene({...settings,distance:1}).camera.forward)>1-1e-12);
    estimate.addSamples(4);
    const lit = estimate.frame().pixels.filter((value,i) => i%12===0 && value>0);
    assert.ok(lit.length>settings.size**2/2,`too little light at ${yaw}, ${pitch}, ${distance}`);
  }
});

test("legal close and exterior camera positions keep their orbit and room cutaways",() => {
  for (const [yaw,pitch,distance] of [[0,0,1],[0,-48,.25],[0,-67.2,.25],[130,40,2],[0,80,1],[43.2,-67.2,1]]) {
    const {camera,shapes} = makeScene({...defaultScene,yaw,pitch,distance});
    const a = yaw*Math.PI/180, b = pitch*Math.PI/180;
    const requested = scale([Math.sin(a)*Math.cos(b),Math.sin(b),Math.cos(a)*Math.cos(b)],3.9*distance);
    assert.deepEqual(camera.eye,requested);
    assert.equal(shapes.filter(shape => shape.cutaway).length,5);
  }
});
