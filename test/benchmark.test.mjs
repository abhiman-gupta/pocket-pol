import assert from "node:assert/strict";
import test from "node:test";
import {validateFilm} from "../bench/validate-film.mjs";

test("agreement rejects nonfinite components with their location",() => {
  const pixels = new Float32Array(2*2*3*4);
  const frame = {size:2,channels:3,pixels};
  assert.doesNotThrow(() => validateFilm(frame,"CPU"));
  for (const [label,value] of [["CPU",NaN],["GPU",Infinity],["reference",-Infinity]]) {
    pixels[41] = value;
    assert.throws(() => validateFilm(frame,label),{
      message:label+" has "+value+" at pixel (1, 1), Q.G",
    });
  }
});
