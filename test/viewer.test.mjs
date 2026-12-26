import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import {displayDefaults} from "../web/display.mjs";
import {defaultScene} from "../web/scene.mjs";

const html = await readFile(new URL("../web/index.html",import.meta.url),"utf8");

// Run the real viewer and export handlers. Hold worker responses so tests can
// stop a scene change both before and after a worker has been asked to stop.
async function viewer(t,saved) {
  const elements = new Map(), workers = [];
  const get = id => elements.get(id);
  class Element extends EventTarget {
    set id(id) {elements.set(id,this);}
    get valueAsNumber() {return Number(this.value);}
    validity = {valid:true};
    classList = {add(){},remove(){},toggle(){}};
    style = {setProperty(){}};
    getContext() {return {clearRect(){},putImageData(){},fillRect(){}};}
    querySelector() {return {};}
    setPointerCapture() {}
    append() {}
    replaceChildren() {}
    setAttribute() {}
    showModal() {this.open = true;}
    close() {this.open = false;}
    emit(name,fields) {this.dispatchEvent(Object.assign(new Event(name),fields));}
    click() {this.emit("click");}
  }
  for (const [,id] of html.matchAll(/\bid="([^"]+)"/g)) new Element().id = id;
  get("max_depth").value = 4;
  get("preset").value = "cornell";
  get("spp").value = get("exportSpp").value = 64;
  class Worker {
    messages = [];
    constructor() {workers.push(this);}
    postMessage(data) {this.messages.push(structuredClone(data));}
    send(data) {this.onmessage({data:{jobId:this.messages.at(-1)?.jobId,...data}});}
    frame(samples,renderMs = 1) {
      const {settings,samples:target} = this.messages.findLast(message => message.type==="fresh");
      this.send({type:"frame",backend:"CPU",renderMs,remaining:target-samples,
        frame:{settings,size:1,channels:3,pixels:new Float32Array(12),samples}});
    }
  }
  const globals = {
    Worker,ImageData:class {},Option:class {},ResizeObserver:class {observe(){}},
    window:new Element(),location:{search:""},matchMedia:() => new Element(),
    history:{state:{pocketPol:saved},replaceState(value) {this.state = structuredClone(value);}},
    document:{getElementById:get,createElement:() => new Element(),fonts:new Element(),querySelectorAll:() => []},
  };
  for (const [name,value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{value,configurable:true});
    t.after(() => {
      if (previous) Object.defineProperty(globalThis,name,previous);
      else delete globalThis[name];
    });
  }
  const timers = new Set();
  t.mock.method(globalThis,"setTimeout",(callback,ms) => {
    const timer = {callback,ms};
    timers.add(timer);
    return timer;
  });
  t.mock.method(globalThis,"clearTimeout",timer => timers.delete(timer));
  if (saved) t.mock.method(performance,"getEntriesByType",() => [{type:"back_forward"}]);
  await import("../web/app.mjs?test="+encodeURIComponent(t.name));
  const flushDepth = () => {
    const timer = [...timers].find(timer => timer.ms===250);
    assert.ok(timers.delete(timer));
    timer.callback();
  };
  return {get,workers,timers,flushDepth};
}

test("Stop cancels queued depth edits and exports the retained frame's scene",async t => {
  const {get,workers,timers} = await viewer(t);
  workers[0].frame(64);
  for (let i=0;i<3;i++) get("depthDown").click();
  assert.equal(get("depthValue").value,1);
  get("stopRender").click();
  assert.equal(get("depthValue").value,4);
  assert.equal(get("depthDown").disabled,false);
  assert.equal(get("stopRender").hidden,true);
  assert.ok(![...timers].some(timer => timer.ms===250));
  get("exportOpen").click();
  get("exportStart").click();
  assert.deepEqual(workers[1].messages[0].settings,workers[0].messages[0].settings);
});

test("Stop restores the retained scene while the old batch is still in flight",async t => {
  const {get,workers} = await viewer(t);
  const worker = workers[0];
  worker.frame(1);
  get("distance").value = .4;
  get("distance").emit("input");
  get("distance").emit("change");
  get("stopRender").click();
  worker.frame(2);
  worker.send({type:"stopped"});
  assert.equal(get("distance").value,1);
  assert.equal(get("reset").disabled,true);
  assert.match(get("status").textContent,/Stopped · 2 \/ 64 SPP/);
  assert.deepEqual(worker.messages.map(message => message.type),["fresh","stop"]);
});

test("a near-integer sample count shows an error without interrupting the active render",async t => {
  const {get,workers} = await viewer(t);
  const spp = get("spp");
  spp.value = "4.00000001";
  spp.emit("input");
  spp.emit("change");
  assert.equal(get("sppError").hidden,false);
  assert.equal(workers[0].messages.length,1);
  spp.value = "4";
  spp.emit("input");
  spp.emit("change");
  assert.equal(get("sppError").hidden,true);
  workers[0].send({type:"stopped"});
  assert.equal(workers[0].messages.at(-1).samples,4);
});

test("an invalid SPP edit cannot export pending depth or leave the retained scene out of sync",async t => {
  const {get,workers,flushDepth} = await viewer(t);
  const worker = workers[0];
  worker.frame(64);
  get("spp").value = "";
  get("spp").validity.valid = false;
  get("spp").emit("input");
  for (let i=0;i<3;i++) get("depthDown").click();
  get("exportOpen").click();
  get("exportStart").click();
  assert.deepEqual(workers[1].messages[0].settings,worker.messages[0].settings);
  flushDepth();
  assert.equal(get("depthValue").value,4);
  assert.equal(get("sppError").hidden,false);
  assert.equal(get("depthDown").disabled,false);
  assert.equal(get("stopRender").hidden,true);
  assert.equal(worker.messages.length,1);
  get("stage").emit("keydown",{key:"ArrowLeft"});
  assert.equal(get("reset").disabled,true);
  get("spp").value = 64;
  get("spp").validity.valid = true;
  get("spp").emit("input");
  get("spp").emit("change");
  assert.equal(get("status").textContent,"Ready · 64 SPP");
  assert.equal(worker.messages.length,1);
});

for (const sliderFirst of [true,false]) {
  test("a stationary touch and a slider commit once when the "+(sliderFirst ? "slider" : "image")+" releases first",async t => {
    const {get,workers} = await viewer(t);
    const worker = workers[0];
    worker.frame(64);
    get("stage").emit("pointerdown",{pointerId:1,isPrimary:true,button:0,clientX:50,clientY:50});
    get("distance").value = 3.5;
    get("distance").emit("input");
    const imageUp = () => get("stage").emit("lostpointercapture",{pointerId:1});
    const sliderUp = () => get("distance").emit("pointerup");
    (sliderFirst ? sliderUp : imageUp)();
    worker.send({type:"preview"});
    assert.deepEqual(worker.messages.map(m => m.type),["fresh","preview"]);
    (sliderFirst ? imageUp : sliderUp)();
    get("distance").emit("change");
    assert.deepEqual(worker.messages.map(m => m.type),["fresh","preview","fresh"]);
    assert.equal(worker.messages.at(-1).settings.distance,3.5);
    worker.frame(64);
    assert.equal(get("reset").disabled,false);
    get("exportStart").click();
    assert.deepEqual(workers[1].messages[0].settings,worker.messages.at(-1).settings);
  });
}

test("reversing keyboard orbits returns to the exact camera used by a previous export",async t => {
  const {get,workers} = await viewer(t);
  const worker = workers[0];
  worker.frame(64);
  get("exportStart").click();
  workers[1].frame(64);
  for (const key of ["ArrowLeft","ArrowUp","ArrowRight","ArrowDown"]) {
    for (let i=0;i<3;i++) {
      get("stage").emit("keydown",{key});
      worker.frame(64);
    }
  }
  assert.deepEqual(worker.messages.at(-1).settings,worker.messages[0].settings);
  assert.equal(get("reset").disabled,true);
  get("exportOpen").click();
  assert.doesNotMatch(get("exportStatus").textContent,/scene has changed/);
});

test("RGB round trips preserve scalar display adjustments and keep the current analyzer angle",async t => {
  const {get,workers} = await viewer(t);
  workers[0].frame(64);
  function change(id,value) {
    get(id).value = value;
    get(id).emit("change");
  }
  change("filter","dop");
  change("map","turbo");
  get("log").checked = true;
  get("log").emit("change");
  get("minimum").value = 0.01;
  get("maximum").value = 0.1;
  get("maximum").emit("input");
  change("viewSwitch","rgb");
  assert.equal(get("filter").value,"rgbIntensity");
  change("cardSwitch","1");
  assert.equal(get("filter").value,"dop");
  assert.equal(get("map").value,"turbo");
  assert.equal(get("log").checked,true);
  assert.equal(get("minimum").value,0.01);
  assert.equal(get("maximum").value,0.1);
  change("filter","analyzer");
  change("viewSwitch","rgb");
  assert.equal(get("filter").value,"rgbAnalyzer");
  get("analyzer").value = 35;
  get("analyzer").emit("input");
  change("viewSwitch","0");
  assert.equal(get("filter").value,"analyzer");
  assert.equal(get("analyzer").value,35);
  assert.equal(workers[0].messages.length,1);
});

test("a stopped first batch replaces the previous scene's timing",async t => {
  const {get,workers,flushDepth} = await viewer(t);
  const worker = workers[0];
  worker.frame(64,64*300);
  get("exportSpp").value = 16;
  get("exportOpen").click();
  assert.match(get("exportEstimate").textContent,/about 5 s/);
  get("exportClose").click();
  get("depthUp").click();
  flushDepth();
  get("exportOpen").click();
  assert.match(get("exportEstimate").textContent,/Waiting for render timing/);
  get("exportClose").click();
  get("stopRender").click();
  worker.frame(1,2450);
  worker.send({type:"stopped"});
  get("exportOpen").click();
  assert.match(get("exportEstimate").textContent,/about 39 s/);
});

test("unpolarized light edits retain samples, timing and exports until polarization changes",async t => {
  const {get,workers} = await viewer(t);
  const worker = workers[0];
  worker.frame(2,2000);
  const edit = (id,value) => {
    get(id).value = value;
    get(id).emit("input");
    get(id).emit("change");
  };
  edit("source_aolp",70);
  edit("source_ellipticity",.35);
  assert.equal(get("completed").textContent,"2 SPP");
  assert.equal(worker.messages.length,1);
  get("exportOpen").click();
  assert.match(get("exportEstimate").textContent,/64 s/);
  get("exportStart").click();
  workers[1].frame(64);
  get("exportClose").click();
  edit("source_aolp",90);
  edit("source_ellipticity",.5);
  get("exportOpen").click();
  assert.doesNotMatch(get("exportStatus").textContent,/scene has changed/);
  get("exportClose").click();
  get("depthUp").click();
  get("stopRender").click();
  worker.send({type:"stopped"});
  assert.equal(get("source_aolp").value,90);
  assert.equal(get("source_ellipticity").value,.5);
  edit("source_dop",1);
  worker.send({type:"preview"});
  const next = worker.messages.at(-1);
  assert.equal(next.type,"fresh");
  assert.equal(next.settings.source_dop,1);
  assert.equal(next.settings.source_aolp,90);
  assert.equal(next.settings.source_ellipticity,.5);
  get("exportOpen").click();
  assert.match(get("exportStatus").textContent,/scene has changed/);
});

test("a restored CPU choice survives navigation while WebGPU is still opening",async t => {
  const saved = {scene:defaultScene,samples:16,cpuTarget:16,
    display:{...displayDefaults("rgbIntensity"),channel:"rgb"},showColorbar:true};
  const {get,workers} = await viewer(t,saved);
  assert.equal(workers[0].messages[0].cpuLimit,16);
  assert.equal(workers[0].messages[0].forceCpu,false);
  window.emit("pagehide");
  assert.equal(history.state.pocketPol.cpuTarget,16);
  workers[0].frame(16);
  get("spp").value = "256";
  get("spp").emit("change");
  assert.equal(workers[0].messages.at(-1).cpuLimit,8);
  assert.equal(history.state.pocketPol.cpuTarget,undefined);
});

test("a failed batch restores the retained camera and drops deferred edits before export",async t => {
  const {get,workers,timers} = await viewer(t);
  const worker = workers[0];
  worker.frame(1);
  get("stage").emit("keydown",{key:"ArrowRight"});
  assert.equal(worker.messages.at(-1).type,"stop");
  assert.equal(history.state.pocketPol.scene.yaw,-4.8);
  get("depthUp").click();
  get("exportOpen").click();
  worker.send({type:"error",message:"Batch failed"});
  worker.send({type:"stopped"});
  assert.equal(get("error").hidden,false);
  assert.equal(get("status").textContent,"Render failed");
  assert.equal(get("completed").textContent,"1 SPP");
  assert.equal(get("reset").disabled,true);
  assert.equal(get("depthValue").value,4);
  assert.equal(get("stopRender").hidden,true);
  assert.ok(![...timers].some(timer => timer.ms===250));
  assert.deepEqual(history.state.pocketPol.scene,worker.messages[0].settings);
  get("exportStart").click();
  assert.deepEqual(workers[1].messages[0].settings,worker.messages[0].settings);
});

test("Stop and batch failure restore the pending sample count in the form and history",async t => {
  const {get,workers} = await viewer(t);
  const worker = workers[0],spp = get("spp");
  for (const failed of [false,true]) {
    worker.frame(1);
    spp.value = "256";
    spp.emit("change");
    assert.equal(history.state.pocketPol.samples,256);
    assert.equal(worker.messages.at(-1).type,"stop");
    if (failed) worker.send({type:"error",message:"Batch failed"});
    else get("stopRender").click();
    worker.send({type:"stopped"});
    assert.equal(spp.valueAsNumber,64);
    assert.equal(history.state.pocketPol.samples,64);
    assert.equal(get("stopRender").hidden,true);
    if (!failed) spp.emit("change");
  }
});

test("scene edits with invalid SPP leave the active worker and controls alone",async t => {
  const {get,workers,flushDepth} = await viewer(t);
  const worker = workers[0];
  worker.frame(3);
  get("spp").value = "";
  get("spp").validity.valid = false;
  get("spp").emit("input");
  get("depthUp").click();
  flushDepth();
  get("stage").emit("keydown",{key:"ArrowLeft"});
  get("distance").value = 3;
  get("distance").emit("input");
  get("distance").emit("change");
  get("stage").emit("pointerdown",{pointerId:1,isPrimary:true,button:0,clientX:50,clientY:50});
  get("stage").emit("pointermove",{pointerId:1,clientX:20,clientY:60});
  get("stage").emit("lostpointercapture",{pointerId:1});
  assert.deepEqual(worker.messages.map(m => m.type),["fresh"]);
  assert.equal(get("status").textContent,"Rendering · 3 / 64 SPP");
  assert.equal(get("sppError").hidden,false);
  assert.equal(get("depthValue").value,4);
  assert.equal(Number(get("distance").value),1);
  assert.equal(get("reset").disabled,true);
  worker.frame(64);
  assert.equal(get("status").textContent,"Ready · 64 SPP");
});

test("a second finger can orbit after a slider starts without stealing an existing orbit",async t => {
  const {get,workers} = await viewer(t);
  const worker = workers[0],stage = get("stage");
  worker.frame(64);
  get("source_dop").value = .5;
  get("source_dop").emit("input");
  const touch = {pointerType:"touch",isPrimary:false,button:0,clientX:30,clientY:40};
  for (const pointerId of [2,3]) stage.emit("pointerdown",{...touch,pointerId});
  stage.emit("pointermove",{...touch,pointerId:2,clientX:102});
  stage.emit("pointermove",{...touch,pointerId:3,clientX:300});
  get("source_dop").emit("pointerup");
  worker.send({type:"preview"});
  assert.equal(worker.messages.at(-1).type,"preview");
  stage.emit("lostpointercapture",{pointerId:2});
  worker.send({type:"preview"});
  const last = worker.messages.at(-1);
  assert.equal(last.type,"fresh");
  assert.equal(last.settings.yaw,-14.4);
  assert.equal(last.settings.source_dop,.5);
  assert.equal(worker.messages.filter(m => m.type==="fresh").length,2);
});

test("a full camera turn and a half turn of linear polarization keep the export current",async t => {
  const {get,workers} = await viewer(t);
  const worker = workers[0];
  const edit = (name,value) => {
    get(name).value = value;
    get(name).emit("input");
    get(name).emit("change");
  };
  worker.frame(64);
  edit("source_aolp",-90);
  edit("source_dop",1);
  worker.send({type:"preview"});
  worker.frame(64);
  get("exportStart").click();
  workers[1].frame(64);
  const count = worker.messages.length;
  edit("source_aolp",90);
  assert.equal(worker.messages.length,count);
  for (const key of ["ArrowRight","ArrowLeft"]) {
    for (let i=0;i<75;i++) {
      get("stage").emit("keydown",{key});
      worker.frame(64);
    }
    assert.equal(history.state.pocketPol.scene.yaw,0);
    assert.equal(get("reset").disabled,true);
    get("exportOpen").click();
    assert.doesNotMatch(get("exportStatus").textContent,/scene has changed/);
    get("exportClose").click();
  }
  edit("source_aolp",89.9);
  assert.equal(worker.messages.at(-1).type,"preview");
  get("exportOpen").click();
  assert.match(get("exportStatus").textContent,/scene has changed/);
});
