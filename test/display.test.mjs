import assert from "node:assert/strict";
import test from "node:test";
import {colorbarTicks,displayDefaults,displayPixels} from "../web/display.mjs";

const intensity = displayDefaults("intensity");

function brightness(display,value) {
  const frame = {size:1,channels:1,pixels:new Float32Array([value,0,0,0])};
  return displayPixels(frame,display)[0];
}

test("linear and log colorbars distinguish narrow range endpoints",() => {
  for (const log of [false,true]) {
    const display = {...intensity,minimum:.51001,maximum:.51004,log};
    const ticks = colorbarTicks(display);
    assert.deepEqual(ticks.map(tick => tick.label),log ? ["0.51001","0.51004"] : ["0.51001","0.510025","0.51004"]);
    assert.equal(brightness(display,.51001),0);
    assert.equal(brightness(display,.51004),255);
  }
});

test("colorbar endpoints retain their numeric value next to a power of ten",() => {
  for (const log of [false,true]) {
    for (const [minimum,maximum] of [[.984,1.005],[.0983,.1004],[.995,1.016],[.123456789123456,.123456789123466]]) {
      const ticks = colorbarTicks({...intensity,minimum,maximum,log});
      const values = ticks.map(({label,exponent}) => label===undefined ? Number("1e"+exponent) : Number(label));
      assert.equal(new Set(values).size,ticks.length);
      assert.equal(values[ticks.findIndex(t => t.position===0)],minimum);
      assert.equal(values[ticks.findIndex(t => t.position===1)],maximum);
      for (const [i,{position}] of ticks.entries()) {
        const scale = log ? Math.log(values[i]/minimum)/Math.log(maximum/minimum) : (values[i]-minimum)/(maximum-minimum);
        assert.ok(Math.abs(scale-position)<.001,JSON.stringify(ticks));
      }
    }
  }
});

test("logarithmic colors and tick positions stay finite across extreme ranges",() => {
  for (const [minimum,maximum] of [[1e-310,1],[0,1e-321],[0,Number.MIN_VALUE],[1,1+Number.EPSILON]]) {
    const display = {...intensity,minimum,maximum,log:true};
    assert.equal(brightness(display,0),0);
    assert.equal(brightness(display,2),255);
    const ticks = colorbarTicks(display);
    assert.ok(ticks.length>=2);
    assert.ok(ticks.every(({position}) => position>=0 && position<=1));
    assert.ok(ticks.every(({label,exponent}) => label===undefined ? Number.isFinite(exponent) : Number.isFinite(Number(label))));
  }
  const wide = {...intensity,minimum:1e-310,maximum:1,log:true};
  assert.equal(brightness(wide,1e-30),230);
});

test("logarithmic decade labels agree with the rendered brightness",() => {
  for (const [minimum,maximum] of [[0,1],[-1,1],[.01,1]]) {
    const display = {...intensity,minimum,maximum,log:true};
    for (const {position,label,exponent} of colorbarTicks(display)) {
      const value = label===undefined ? 10**exponent : Number(label.replace("−","-"));
      assert.ok(Math.abs(brightness(display,value)-255*position)<=1);
    }
  }
});
