import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";

const html = await readFile(new URL("../web/index.html",import.meta.url),"utf8");

// Run the real viewer and export handlers. Hold worker responses so tests can
// stop a scene change both before and after a worker has been asked to stop.
async function viewer(t) {
  const elements = new Map(), workers = [];
  const get = id => elements.get(id);
  class Element extends EventTarget {
    set id(id) {elements.set(id,this);}
    get valueAsNumber() {return Number(this.value);}
    validity = {valid:true};
    classList = {add(){},remove(){},toggle(){}};
    style = {setProperty(){}};
    getContext() {return {clearRect(){},putImageData(){},fillRect(){}};}
    append() {}
    replaceChildren() {}
    setAttribute() {}
    showModal() {this.open = true;}
    emit(name) {this.dispatchEvent(new Event(name));}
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
    send(data) {this.onmessage({data});}
    frame(samples) {
      const {settings} = this.messages[0];
      this.send({type:"frame",backend:"CPU",renderMs:1,remaining:64-samples,
        frame:{settings,size:1,channels:3,pixels:new Float32Array(12),samples}});
    }
  }
  const globals = {
    Worker,ImageData:class {},Option:class {},ResizeObserver:class {observe(){}},
    location:{search:""},matchMedia:() => new Element(),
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
  await import("../web/app.mjs?test="+encodeURIComponent(t.name));
  return {get,workers,timers};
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
