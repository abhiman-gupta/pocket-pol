import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {once} from "node:events";
import test from "node:test";
import {Worker} from "node:worker_threads";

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
