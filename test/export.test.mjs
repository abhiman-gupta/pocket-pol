import assert from "node:assert/strict";
import test from "node:test";
import {displayDefaults} from "../web/display.mjs";
import {setupExport} from "../web/export.mjs";
import {defaultScene} from "../web/scene.mjs";

function exportWindow(t,getSpeed = () => undefined) {
  const elements = new Map();
  const workers = [];
  const downloads = [];
  const pendingPngs = [];
  const display = displayDefaults("intensity");

  function element(tag) {
    const events = new Map();
    return {
      classList:{add(){},remove(){},toggle(){}},
      addEventListener(type,listener) {events.set(type,listener);},
      click() {
        if (tag === "a") downloads.push(this.download);
        else events.get("click")();
      },
      append(){}, remove(){}, replaceChildren(){},
      getContext:() => ({fillRect(){},putImageData(){}}),
      toBlob:callback => pendingPngs.push(callback),
    };
  }
  const get = id => {
    if (!elements.has(id)) elements.set(id,element());
    return elements.get(id);
  };
  Object.assign(get("exportSpp"),{valueAsNumber:2,validity:{valid:true}});
  class Worker {
    constructor() {workers.push(this);}
    postMessage(message) {this.lastMessage = message;}
    terminate() {this.terminated = true;}
    finish(samples) {
      const frame = {samples,size:1,channels:3,pixels:new Float32Array(12)};
      this.onmessage({data:{type:"frame",remaining:0,frame}});
    }
  }
  const globals = {
    Worker, ImageData:class {},
    document:{body:element(),getElementById:get,createElement:element,querySelectorAll:() => []},
  };
  for (const [name,value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{value,configurable:true});
    t.after(() => {
      if (previous) Object.defineProperty(globalThis,name,previous);
      else delete globalThis[name];
    });
  }
  const refreshEstimate = setupExport({workerUrl:"worker.mjs",readSettings:() => defaultScene,
    getDisplay:() => display,getSpeed,getForceCpu:() => false});
  return {get,workers,downloads,pendingPngs,display,refreshEstimate};
}

test("an open export window updates as viewer timings become available and change backend",t => {
  let speed;
  const {get,refreshEstimate} = exportWindow(t,() => speed);
  get("exportDialog").open = true;
  const estimate = get("exportEstimate");
  assert.match(estimate.textContent,/Waiting for render timing/);
  speed = {backend:"WebGPU",msPerSample:500};
  refreshEstimate();
  assert.match(estimate.textContent,/1 s on this device \(GPU\)/);
  speed = undefined;
  refreshEstimate();
  assert.match(estimate.textContent,/Waiting for render timing/);
  speed = {backend:"CPU",msPerSample:1500};
  refreshEstimate();
  assert.match(estimate.textContent,/3 s on this device \(CPU renderer\)/);
});

test("a failed export worker is replaced on retry and the retry can finish",t => {
  const {get,workers} = exportWindow(t);
  get("exportStart").click();
  workers[0].onerror({message:"Failed to load worker module"});
  assert.equal(get("exportStatus").textContent,"Export failed: Failed to load worker module");
  assert.equal(get("exportStart").disabled,false);
  assert.equal(workers[0].terminated,true);

  get("exportStart").click();
  assert.equal(workers.length,2);
  assert.equal(workers[1].lastMessage.type,"fresh");
  workers[1].finish(2);
  assert.equal(get("exportDownloads").hidden,false);
  assert.match(get("exportStatus").textContent,/Done · 2 SPP/);
});

test("a PNG keeps its original name while another export starts",t => {
  const {get,workers,downloads,pendingPngs,display} = exportWindow(t);
  t.mock.method(globalThis,"setTimeout",callback => callback());
  get("exportStart").click();
  workers[0].finish(2);
  get("downloadPng").click();

  display.filter = "q";
  get("exportSpp").valueAsNumber = 4;
  get("exportStart").click();
  pendingPngs[0](new Blob(["encoded PNG"]));
  assert.deepEqual(downloads,["pocket-pol-2spp-intensity-red.png"]);
});
