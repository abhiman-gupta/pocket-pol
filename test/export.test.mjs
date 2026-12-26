import assert from "node:assert/strict";
import test from "node:test";
import {displayDefaults} from "../web/display.mjs";
import {setupExport} from "../web/export.mjs";
import {defaultScene} from "../web/scene.mjs";

function exportWindow(t,getSpeed = () => undefined,isRangeValid = () => true) {
  const elements = new Map();
  const workers = [];
  const downloads = [];
  const pendingPngs = [];
  const display = displayDefaults("intensity");
  const settings = {...defaultScene};

  function element(tag) {
    const events = new Map();
    return {
      classList:{add(){},remove(){},toggle(){}},
      addEventListener(type,listener) {events.set(type,listener);},
      input() {events.get("input")();},
      click() {
        if (tag === "a") downloads.push(this.download);
        else events.get("click")();
      },
      children:[],
      append(...nodes) {this.children.push(...nodes);},
      replaceChildren(...nodes) {this.children = nodes;},
      remove(){},
      showModal() {this.open = true;},
      close() {this.open = false;},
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
    send(data) {this.onmessage({data:{jobId:this.lastMessage.jobId,...data}});}
    frame(samples,remaining,backend,renderMs) {
      const frame = {samples,size:1,channels:3,pixels:new Float32Array(12)};
      this.send({type:"frame",remaining,frame,backend,renderMs});
    }
    finish(samples) {
      this.frame(samples,0,"WebGPU",20);
    }
  }
  const globals = {
    Worker, ImageData:class {}, window:new EventTarget(),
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
  const refreshEstimate = setupExport({workerUrl:"worker.mjs",readSettings:() => settings,
    getDisplay:() => display,isRangeValid,getSpeed,getForceCpu:() => false});
  return {get,workers,downloads,pendingPngs,display,settings,refreshEstimate};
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

test("export fallback drops GPU timings and estimates only newly rendered CPU samples",t => {
  const {get,workers,refreshEstimate} = exportWindow(t,() => ({backend:"WebGPU",msPerSample:10}));
  get("exportSpp").valueAsNumber = 16;
  get("exportOpen").click();
  get("exportStart").click();
  const [worker] = workers;
  const estimate = get("exportEstimate");
  worker.frame(8,8,"WebGPU",80);
  assert.match(estimate.textContent,/\(GPU\)/);
  worker.send({type:"fallback"});
  refreshEstimate();
  assert.match(estimate.textContent,/Waiting for export render timing/);
  assert.doesNotMatch(get("exportStatus").textContent,/left/);
  worker.frame(9,7,"CPU",1500);
  refreshEstimate();
  assert.match(estimate.textContent,/24 s on this device \(CPU renderer\)/);
  assert.match(get("exportStatus").textContent,/11 s left/);
  worker.frame(16,0,"CPU",10500);
  assert.match(estimate.textContent,/24 s on this device \(CPU renderer\)/);
  get("exportStart").click();
  assert.doesNotMatch(estimate.textContent,/\(GPU\)/);
});

test("an export stopped before the first frame shows the current scene on reopen",t => {
  const {get,workers,settings} = exportWindow(t);
  const camera = () => get("exportSummary").children.find(row => row.children[0].textContent==="Camera").children[1].textContent;
  get("exportOpen").click();
  get("exportStart").click();
  get("exportStop").click();
  workers[0].send({type:"stopped"});
  get("exportClose").click();
  settings.yaw = 35;
  get("exportOpen").click();
  assert.match(camera(),/Yaw 35\.0°/);
  get("exportStart").click();
  assert.equal(workers[0].lastMessage.settings.yaw,35);
  workers[0].finish(2);
  get("exportClose").click();
  settings.yaw = 60;
  get("exportOpen").click();
  assert.match(camera(),/Yaw 35\.0°/);
  assert.match(get("exportStatus").textContent,/scene has changed/);
});

test("a failed export worker is replaced on retry and the retry can finish",t => {
  const {get,workers} = exportWindow(t);
  get("exportStart").click();
  workers[0].onerror({message:"Failed to load worker module"});
  assert.equal(get("exportStatus").textContent,"Export failed: Failed to load worker module");
  assert.equal(get("exportBadge").hidden,false);
  assert.equal(get("exportBadge").textContent,"Failed");
  assert.equal(get("downloadPng").disabled,true);
  assert.equal(get("downloadStokes").disabled,true);
  assert.equal(get("exportStart").disabled,false);
  assert.equal(workers[0].terminated,true);

  get("exportStart").click();
  assert.equal(get("exportBadge").textContent,"0%");
  assert.equal(workers.length,2);
  assert.equal(workers[1].lastMessage.type,"fresh");
  workers[1].finish(2);
  assert.equal(get("exportBadge").textContent,"Ready");
  assert.equal(get("downloadPng").disabled,false);
  assert.equal(get("downloadStokes").disabled,false);
  assert.match(get("exportStatus").textContent,/Done · 2 SPP/);
});

test("a failed background export reports its failure and keeps its partial download",t => {
  const {get,workers,downloads,pendingPngs,settings} = exportWindow(t);
  t.mock.method(globalThis,"setTimeout",callback => callback());
  get("exportOpen").click();
  get("exportStart").click();
  get("exportClose").click();
  workers[0].frame(1,1,"CPU",20);
  workers[0].send({type:"error",message:"Render interrupted"});
  assert.equal(get("exportBadge").hidden,false);
  assert.equal(get("exportBadge").textContent,"Failed");

  assert.doesNotMatch(get("exportStatus").textContent,/scene has changed/);
  settings.yaw = 90;
  get("exportOpen").click();
  assert.match(get("exportStatus").textContent,/Partial render at 1 \/ 2 SPP/);
  assert.match(get("exportStatus").textContent,/scene has changed/);
  assert.equal(get("downloadPng").disabled,false);
  assert.equal(get("downloadStokes").disabled,false);
  get("downloadPng").click();
  pendingPngs[0](new Blob(["partial PNG"]));
  assert.deepEqual(downloads,["pocket-pol-1spp-intensity-red.png"]);
  get("exportClose").click();
  settings.yaw = 0;
  get("exportOpen").click();
  assert.doesNotMatch(get("exportStatus").textContent,/scene has changed/);
});

test("near-integer sample counts disable export even when the browser accepts the step",t => {
  const {get,workers} = exportWindow(t);
  get("exportOpen").click();
  const field = get("exportSpp"),start = get("exportStart");
  field.valueAsNumber = 4.00000001;
  field.input();
  assert.equal(start.disabled,true);
  assert.match(get("exportEstimate").textContent,/whole number/);
  start.click();
  assert.equal(workers.length,0);
  field.valueAsNumber = 4;
  field.input();
  assert.equal(start.disabled,false);
  start.click();
  assert.equal(workers[0].lastMessage.samples,4);
});

test("an invalid scalar range blocks only the PNG and can be fixed without re-rendering",t => {
  let valid = false;
  const {get,workers,pendingPngs,downloads} = exportWindow(t,undefined,() => valid);
  t.mock.method(globalThis,"setTimeout",callback => callback());
  get("exportOpen").click();
  assert.equal(get("exportRangeError").hidden,false);
  get("exportStart").click();
  workers[0].finish(2);
  assert.equal(get("downloadPng").disabled,true);
  get("downloadPng").click();
  assert.equal(pendingPngs.length,0);
  get("downloadStokes").click();
  assert.deepEqual(downloads,["pocket-pol-2spp-stokes.zip"]);
  get("exportClose").click();
  valid = true;
  get("exportOpen").click();
  assert.equal(get("exportRangeError").hidden,true);
  assert.equal(get("downloadPng").disabled,false);
  get("downloadPng").click();
  assert.equal(pendingPngs.length,1);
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

test("a replacement that fails or stops before its first frame keeps the previous result",t => {
  const {get,workers,settings,downloads} = exportWindow(t);
  t.mock.method(globalThis,"setTimeout",callback => callback());
  const camera = () => get("exportSummary").children.find(row => row.children[0].textContent==="Camera").children[1].textContent;
  get("exportOpen").click();
  get("exportStart").click();
  const worker = workers[0];
  worker.finish(2);
  settings.yaw = 15;
  get("exportSpp").valueAsNumber = 4;
  get("exportStart").click();
  assert.equal(get("downloadPng").disabled,true);
  assert.match(camera(),/Yaw 15\.0°/);
  worker.send({type:"error",message:"Batch failed"});
  assert.equal(get("exportBadge").textContent,"Failed");
  assert.match(get("exportStatus").textContent,/Batch failed.*previous render at 2 SPP.*scene has changed/);
  assert.doesNotMatch(get("exportStatus").textContent,/Partial render/);
  assert.match(camera(),/Yaw 0\.0°/);
  assert.equal(get("exportEmpty").hidden,true);
  assert.equal(get("downloadPng").disabled,false);
  assert.equal(get("downloadStokes").disabled,false);
  get("downloadStokes").click();
  assert.deepEqual(downloads,["pocket-pol-2spp-stokes.zip"]);
  get("exportStart").click();
  get("exportStop").click();
  worker.send({type:"stopped"});
  assert.match(get("exportStatus").textContent,/previous render at 2 SPP/);
  get("exportStart").click();
  worker.frame(1,3,"CPU",5);
  worker.send({type:"error",message:"Interrupted"});
  assert.match(get("exportStatus").textContent,/Partial render at 1 \/ 4 SPP/);
  assert.doesNotMatch(get("exportStatus").textContent,/previous render|scene has changed/);
  get("downloadStokes").click();
  assert.equal(downloads.at(-1),"pocket-pol-1spp-stokes.zip");
});

test("a missing PNG blob shows an alert, retains the render and allows retry",t => {
  const {get,workers,pendingPngs,downloads} = exportWindow(t);
  t.mock.method(globalThis,"setTimeout",callback => callback());
  get("exportOpen").click();
  get("exportStart").click();
  workers[0].finish(2);
  get("downloadPng").click();
  pendingPngs.shift()(null);
  assert.deepEqual(downloads,[]);
  assert.equal(get("downloadError").hidden,false);
  assert.match(get("downloadError").textContent,/PNG.*available/);
  assert.equal(get("downloadPng").disabled,false);
  assert.equal(get("downloadStokes").disabled,false);
  get("downloadPng").click();
  pendingPngs.shift()(new Blob(["encoded PNG"]));
  assert.equal(get("downloadError").hidden,true);
  assert.deepEqual(downloads,["pocket-pol-2spp-intensity-red.png"]);
});

test("a final frame followed by a delayed Stop cannot end the next export",t => {
  const {get,workers,downloads} = exportWindow(t);
  t.mock.method(globalThis,"setTimeout",callback => callback());
  get("exportOpen").click();
  get("exportStart").click();
  const [worker] = workers;
  const first = worker.lastMessage.jobId;
  get("exportStop").click();
  assert.equal(worker.lastMessage.jobId,first);
  worker.finish(2);
  assert.equal(get("exportStart").disabled,false);
  get("exportSpp").valueAsNumber = 8;
  get("exportStart").click();
  assert.notEqual(worker.lastMessage.jobId,first);
  worker.send({type:"stopped",jobId:first});
  assert.equal(get("exportStop").disabled,false);
  assert.equal(get("downloadStokes").disabled,true);
  assert.match(get("exportStatus").textContent,/Rendering 0 \/ 8 SPP/);
  worker.finish(8);
  get("downloadStokes").click();
  assert.deepEqual(downloads,["pocket-pol-8spp-stokes.zip"]);
});

test("Stop at zero progress keeps the previous result even if a batch arrives late",t => {
  const {get,workers,downloads} = exportWindow(t);
  t.mock.method(globalThis,"setTimeout",callback => callback());
  const leaving = () => !window.dispatchEvent(new Event("beforeunload",{cancelable:true}));
  get("exportOpen").click();
  get("exportStart").click();
  const [worker] = workers;
  worker.finish(2);
  for (const target of [16,1]) {
    get("exportSpp").valueAsNumber = target;
    get("exportStart").click();
    get("exportStop").click();
    worker.frame(1,target-1,"CPU",250);
    assert.equal(get("exportStart").disabled,true);
    worker.send({type:"stopped"});
    assert.match(get("exportStatus").textContent,/previous render at 2 SPP/);
    assert.ok(leaving());
  }
  get("downloadStokes").click();
  assert.deepEqual(downloads,["pocket-pol-2spp-stokes.zip"]);
  assert.ok(!leaving());
});

test("the summary describes the submitted light even if the viewer reuses its scene object",t => {
  const {get,workers,settings} = exportWindow(t);
  Object.assign(settings,{source_dop:1,source_ellipticity:1});
  get("exportOpen").click();
  get("exportStart").click();
  workers[0].finish(2);
  get("exportClose").click();
  settings.source_aolp = 90;
  get("exportOpen").click();
  const light = get("exportSummary").children.find(row => row.children[0].textContent==="Light");
  assert.match(light.children[1].textContent,/AoP 0\.0°/);
  assert.doesNotMatch(get("exportStatus").textContent,/scene has changed/);
});

test("a failed Stokes ZIP download keeps the unsaved result protected and allows retry",t => {
  const {get,workers,downloads} = exportWindow(t);
  t.mock.method(globalThis,"setTimeout",callback => callback());
  const url = t.mock.method(URL,"createObjectURL",() => {throw new Error("Blob URL unavailable");});
  get("exportStart").click();
  workers[0].finish(2);
  get("downloadStokes").click();
  assert.match(get("downloadError").textContent,/Stokes ZIP.*available.*again/);
  assert.equal(get("downloadError").hidden,false);
  assert.equal(get("downloadStokes").disabled,false);
  assert.equal(window.dispatchEvent(new Event("beforeunload",{cancelable:true})),false);
  assert.deepEqual(downloads,[]);
  url.mock.restore();
  get("downloadStokes").click();
  assert.equal(get("downloadError").hidden,true);
  assert.deepEqual(downloads,["pocket-pol-2spp-stokes.zip"]);
  assert.equal(window.dispatchEvent(new Event("beforeunload",{cancelable:true})),true);
});
