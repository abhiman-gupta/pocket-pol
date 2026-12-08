import assert from "node:assert/strict";
import test from "node:test";
import {validateFilm} from "../bench/validate-film.mjs";

test("agreement rejects nonfinite components with their location",() => {
  const pixels = new Float32Array(2*2*3*4);
  const frame = {size:2,channels:3,pixels,samples:64};
  const settings = {size:2,channels:"rgb"};
  assert.doesNotThrow(() => validateFilm(frame,"CPU",settings,64));
  for (const [label,value] of [["CPU",NaN],["GPU",Infinity],["reference",-Infinity]]) {
    pixels[41] = value;
    assert.throws(() => validateFilm(frame,label,settings,64),{
      message:label+" has "+value+" at pixel (1, 1), Q.G",
    });
  }
});

test("agreement checks the requested film dimensions, length and sample count",() => {
  const settings = {size:2,channels:"rgb"};
  const frame = {size:2,channels:3,pixels:new Float32Array(48),samples:64};
  const validate = candidate => validateFilm(candidate,"GPU",settings,64);
  assert.throws(() => validate(null),/GPU produced no film/);
  assert.throws(() => validate({...frame,size:1,pixels:new Float32Array(12)}),/expected 2 and 3/);
  assert.throws(() => validate({...frame,channels:1,pixels:new Float32Array(16)}),/expected 2 and 3/);
  for (const length of [0,47,49]) {
    assert.throws(() => validate({...frame,pixels:new Float32Array(length)}),/expected 48/);
  }
  assert.throws(() => validateFilm(frame,"reference",settings,4096),/64 SPP, expected 4096/);
  assert.doesNotThrow(() => validateFilm({...frame,channels:1,pixels:new Float32Array(16)},
    "CPU",{size:2,channels:"mono"},64));
});
