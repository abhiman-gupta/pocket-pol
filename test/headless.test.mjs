import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {once} from "node:events";
import test from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {Worker} from "node:worker_threads";
import {renderHeadless} from "../web/headless.mjs";
import {defaultScene} from "../web/scene.mjs";

const headless = JSON.stringify(new URL("../web/headless.mjs",import.meta.url).href);
const scene = JSON.stringify(new URL("../web/scene.mjs",import.meta.url).href);
const compareTiles = `
  import assert from "node:assert/strict";
  import {renderHeadless} from ${headless};
  import {defaultScene} from ${scene};
  const settings = {...defaultScene,size:8};
  const whole = await renderHeadless(settings,7,2,1,() => {});
  const tiled = await renderHeadless(settings,7,2,2,() => {});
  assert.deepEqual(tiled,whole);
`;

test("an unrelated Node worker can import the renderer and render its own tiles",async () => {
  const worker = new Worker(new URL("data:text/javascript,"+encodeURIComponent(compareTiles)),{
    workerData:{job:"independent caller"},
  });
  const [code] = await once(worker,"exit");
  assert.equal(code,0);
});

test("parallel rendering works with --input-type in ESM eval and stdin callers",() => {
  for (const args of [["--input-type=module","-e",compareTiles],["--input-type","module","-"]]) {
    const {status,stderr,error} = spawnSync(process.execPath,args,{input:compareTiles,encoding:"utf8"});
    if (error) throw error;
    assert.equal(status,0,stderr);
  }
});

test("a throwing progress callback rejects a parallel render and stops further notifications",async () => {
  const failure = new Error("cancel this render");
  let calls = 0;
  const settings = {...defaultScene,size:8};
  await assert.rejects(renderHeadless(settings,7,32,2,() => {
    calls++;
    throw failure;
  }),error => error===failure);
  assert.equal(calls,1);
  const retry = await renderHeadless(settings,7,1,2,() => {});
  assert.equal(retry.samples,1);
});

for (const workers of [1,2]) {
  test(`async progress is ordered and finishes before the film resolves (${workers} workers)`,async () => {
    const events = [];
    const frame = await renderHeadless({...defaultScene,size:4},0,9,workers,async samples => {
      events.push("start "+samples);
      await delay(10);
      events.push("end "+samples);
    });
    assert.equal(frame.samples,9);
    assert.deepEqual(events,["start 8","end 8","start 9","end 9"]);
  });

  test(`async progress rejection stops callbacks and rejects the render (${workers} workers)`,async () => {
    const failure = new Error("progress failed");
    for (const stopAt of [8,9]) {
      const calls = [];
      await assert.rejects(renderHeadless({...defaultScene,size:4},0,9,workers,async samples => {
        calls.push(samples);
        await delay(10);
        if (samples===stopAt) throw failure;
      }),error => error===failure);
      assert.deepEqual(calls,stopAt===8 ? [8] : [8,9]);
    }
  });
}
