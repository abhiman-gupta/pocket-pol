import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import {runInNewContext} from "node:vm";
import {openGpu} from "../web/gpu.mjs";
import {Estimate} from "../web/renderer.mjs";
import {defaultScene} from "../web/scene.mjs";

// Substitute a controllable GPU at the worker's module boundary. The CPU path uses the real tracer.
const source = (await readFile(new URL("../web/worker.mjs",import.meta.url),"utf8")).replace(/^import .*$/gm,"");
const settings = {...defaultScene,size:8};

function workerHarness() {
  const cpuEstimates = [], gpuEstimates = [], messages = [];
  let scheduled;
  let opens = 0;
  class CpuEstimate extends Estimate {
    constructor(...args) {super(...args); cpuEstimates.push(this);}
    dispose() {this.disposed = true;}
  }
  class GpuEstimate extends Estimate {
    backend = "WebGPU";
    async addSamples(count) {
      await this.beforeBatch?.();
      super.addSamples(count);
      return this.frame();
    }
    dispose() {this.disposed = true;}
  }
  const renderer = {
    newEstimate(settings,seed) {
      const estimate = new GpuEstimate(settings,seed);
      gpuEstimates.push(estimate);
      return estimate;
    },
    dispose() {this.disposed = true;},
  };
  const self = {};
  runInNewContext(source,{
    self, Estimate:CpuEstimate, openGpu:async () => {opens++; return renderer;},
    postMessage:(data,transfer) => messages.push(structuredClone(data,{transfer})),
    setTimeout:callback => {scheduled = callback; return 1;},
    clearTimeout:() => {scheduled = undefined;},
    performance,
  });
  return {
    cpuEstimates,gpuEstimates,messages,renderer,get opens() {return opens;},
    send:(type,options) => self.onmessage({data:{type,settings,...options}}),
    async batch() {
      const run = scheduled;
      assert.ok(run,"expected a scheduled batch");
      scheduled = undefined;
      await run();
    },
  };
}

test("a completed CPU render releases its accumulator and keeps the delivered frame",async () => {
  const worker = workerHarness();
  await worker.send("fresh",{samples:1,forceCpu:true});
  await worker.batch();
  assert.equal(worker.cpuEstimates[0].disposed,true);
  const {frame,remaining} = worker.messages.at(-1);
  assert.equal(remaining,0);
  assert.equal(frame.pixels.length,settings.size**2*12);
  assert.ok(frame.pixels.some(value => value>0));
});

test("a failed batch and a Stop before the first batch release their estimates",async () => {
  const worker = workerHarness();
  await worker.send("fresh",{samples:8,forceCpu:true});
  worker.cpuEstimates[0].addSamples = () => {throw new Error("CPU batch failed");};
  await worker.batch();
  assert.equal(worker.messages.at(-1).type,"error");
  assert.equal(worker.cpuEstimates[0].disposed,true);

  await worker.send("fresh",{samples:8,forceCpu:true});
  await worker.send("stop");
  assert.equal(worker.messages.at(-1).type,"stopped");
  assert.equal(worker.cpuEstimates[1].disposed,true);
});

test("Stop waits for the active GPU batch and later previews and renders reuse the device",async () => {
  const worker = workerHarness();
  await worker.send("fresh",{samples:8});
  let finishBatch;
  worker.gpuEstimates[0].beforeBatch = () => new Promise(resolve => {finishBatch = resolve;});
  const batch = worker.batch();
  await worker.send("stop");
  assert.equal(worker.messages.length,0);
  assert.ok(!worker.gpuEstimates[0].disposed);
  finishBatch();
  await batch;
  assert.deepEqual(worker.messages.map(message => message.type),["frame","stopped"]);
  assert.equal(worker.messages[0].frame.samples,1);
  assert.equal(worker.gpuEstimates[0].disposed,true);
  await worker.send("preview",{samples:1});
  assert.equal(worker.messages.at(-1).type,"preview");
  await worker.send("fresh",{samples:1});
  await worker.batch();
  assert.equal(worker.messages.at(-1).frame.samples,1);
  assert.ok(worker.gpuEstimates.every(estimate => estimate.disposed));
  assert.equal(worker.opens,1);
  assert.ok(!worker.renderer.disposed);
});

test("GPU fallback limits the viewer before tracing on CPU and remembers the reason",async () => {
  const worker = workerHarness();
  await worker.send("fresh",{samples:16,cpuLimit:2});
  await worker.batch();
  worker.gpuEstimates[0].beforeBatch = () => {throw new Error("GPU readback failed");};
  await worker.batch();
  assert.equal(worker.messages.at(-2).target,2);
  const {frame,remaining} = worker.messages.at(-1);
  assert.equal(frame.samples,2);
  const reference = new Estimate(settings);
  reference.addSamples(1);
  reference.sum.set(reference.frame().pixels); // GPU recovery starts from the delivered float32 film.
  reference.addSamples(1);
  assert.deepEqual(frame.pixels,reference.frame().pixels);
  assert.deepEqual(frame.batches.map(batch => batch.spp),[1,1]);
  assert.equal(remaining,0);
  assert.ok(worker.cpuEstimates[0].disposed && worker.gpuEstimates[0].disposed && worker.renderer.disposed);
  await worker.send("fresh",{samples:1});
  await worker.batch();
  const reasons = worker.messages.filter(message => message.type==="fallback").map(message => message.message);
  assert.deepEqual(reasons,["GPU readback failed","GPU readback failed"]);
  assert.equal(worker.opens,1);
});

test("late GPU loss keeps all delivered viewer samples without overshooting the target",async () => {
  const worker = workerHarness();
  await worker.send("fresh",{samples:256,cpuLimit:8});
  do {await worker.batch();} while (worker.messages.at(-1).frame.samples<=8);
  const previous = worker.messages.at(-1).frame;
  worker.gpuEstimates[0].beforeBatch = () => {throw new Error("device lost");};
  await worker.batch();
  const [fallback,final] = worker.messages.slice(-2);
  assert.equal(fallback.type,"fallback");
  assert.equal(fallback.target,previous.samples);
  assert.equal(final.remaining,0);
  assert.deepEqual(final.frame,previous);
  assert.equal(worker.cpuEstimates.length,0);
  assert.ok(worker.gpuEstimates[0].disposed);
});

test("a background export retains its full sample target on GPU loss",async () => {
  const worker = workerHarness();
  await worker.send("fresh",{samples:12});
  await worker.batch();
  worker.gpuEstimates[0].beforeBatch = () => {throw new Error("device lost");};
  await worker.batch();
  assert.equal(worker.messages.at(-2).target,12);
  assert.equal(worker.messages.at(-1).backend,"CPU");
  while (worker.messages.at(-1).remaining) await worker.batch();
  assert.equal(worker.messages.at(-1).frame.samples,12);
});

test("GPU adapter diagnostics describe the actual selection attempt",async () => {
  for (const [adapter,expected] of [[null,"No WebGPU adapter"],
    [{info:{isFallbackAdapter:true,description:"Software"}},"Software fallback adapter (Software)"]]) {
    const reasons = [];
    const gpu = {requestAdapter:async () => adapter};
    assert.equal(await openGpu({gpu,onUnavailable:reason => reasons.push(reason)}),null);
    assert.deepEqual(reasons,[expected]);
  }
});

test("worker replies belong to their export, including Stop after the final batch",async () => {
  const worker = workerHarness();
  await worker.send("fresh",{jobId:7,samples:1});
  await worker.batch();
  await worker.send("stop",{jobId:7});
  await worker.send("fresh",{jobId:8,samples:1});
  await worker.send("stop",{jobId:7});
  worker.gpuEstimates[1].beforeBatch = () => {throw new Error("device lost");};
  await worker.batch();
  await worker.send("fresh",{jobId:9,samples:1,forceCpu:true});
  worker.cpuEstimates.at(-1).addSamples = () => {throw new Error("batch failed");};
  await worker.batch();
  assert.deepEqual(worker.messages.map(({type,jobId}) => [type,jobId]),
    [["frame",7],["stopped",7],["fallback",8],["frame",8],["error",9]]);
});
