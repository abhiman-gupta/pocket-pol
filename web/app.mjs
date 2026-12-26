import {affectsRender,clamp,defaultScene,sameScene} from "./scene.mjs?v=64";
import {channelNames,colorbar,colorbarTicks,displayDefaults,displayPixels,filters,luminanceWeights,maps} from "./display.mjs?v=64";
import {setupExport,validSampleCount} from "./export.mjs?v=64";

const el = id => document.getElementById(id);
const canvas = el("image");
const context = canvas.getContext("2d",{alpha:false});
const stage = el("stage");
const workerUrl = new URL("./worker.mjs?v=64",import.meta.url);
let worker;
const controls = {};
const forceCpu = new URLSearchParams(location.search).get("backend")==="cpu";
const saved = performance.getEntriesByType("navigation")[0]?.type==="back_forward" && history.state?.pocketPol;
const cpuSamples = 8;
// A count previously chosen on CPU is intentional. Try WebGPU again on Back,
// but retain that choice even if the user leaves while the adapter is opening.
const cpuLimitFor = samples => saved?.cpuTarget===samples ? samples : cpuSamples;
let cpuFallback = forceCpu;
if (forceCpu) el("spp").value = cpuSamples;
let frame;
let previewFrame;
let previewRequest;
let running = false;
let stopping = false;
let requested = 0;
let renderSettings;
let orbit;
const movingSliders = new Set();
let drag;
let yaw = defaultScene.yaw;
let pitch = defaultScene.pitch;
let cameraRenderPending = false;
let renderTimer;
let barMap;
let barRange;
const barTicks = el("barTicks");
let hintShown = false;
let hintTimer;
let filterMemory;
let suggestionCache;
// Full-resolution throughput, used to estimate export times.
let speed;
let timing;
let display = {...displayDefaults("rgbIntensity"),channel:"rgb"};

function slider(group,id,label,min,max,step,value,format) {
  const wrapper = document.createElement("label");
  wrapper.className = "slider";
  const row = document.createElement("span");
  row.className = "row";
  const text = document.createElement("span");
  text.textContent = label;
  const output = document.createElement("output");
  const field = document.createElement("input");
  field.type = "range";
  field.id = id;
  field.min = min;
  field.max = max;
  field.step = step;
  field.value = value;
  field.setAttribute("aria-label",label);
  output.htmlFor = id;
  row.append(text,output);
  wrapper.append(row,field);
  el(group).append(wrapper);
  controls[id] = {field,wrapper,output,format};
  updateSlider(id);
}

function updateSlider(id,value) {
  const {field,output,format} = controls[id];
  if (value !== undefined) field.value = value;
  output.value = format(Number(field.value));
  // Fill from zero for ranges that straddle it, otherwise from the minimum.
  const min = Number(field.min), max = Number(field.max), span = max-min;
  const percent = x => (span ? (x-min)/span*100 : 0)+"%";
  const origin = min<0 && max>0 ? 0 : min;
  const ends = [origin,Number(field.value)].sort((a,b) => a-b);
  field.style.setProperty("--from",percent(ends[0]));
  field.style.setProperty("--to",percent(ends[1]));
}

const fixed = digits => value => value.toFixed(digits);
const degrees = value => value.toFixed(1)+"°";
const factor = digits => value => value.toFixed(digits)+"×";
// Scene sliders preview live while they move and start a fresh render when released.
const sceneSliders = ["source_dop","source_aolp","source_ellipticity","distance"];
slider("sourceControls","source_dop","Degree of polarization",0,1,.01,0,value => Math.round(value*100)+"%");
slider("sourceControls","source_aolp","Angle of polarization",-90,90,.1,0,degrees);
slider("sourceControls","source_ellipticity","Ellipticity",-1,1,.01,0,fixed(2));
slider("distanceControl","distance","Camera distance",.25,4,.01,1,factor(2));

function readSettings() {
  return Object.fromEntries(Object.entries(defaultScene).map(([id,value]) => {
    if (id === "yaw") return [id,yaw];
    if (id === "pitch") return [id,pitch];
    const field = el(id);
    // Settings without a control, such as light intensity, channels, and size, keep their defaults.
    if (!field) return [id,value];
    return [id,typeof value === "number" ? Number(field.value) : field.value];
  }));
}

function restoreScene(settings) {
  setOrbit(settings.yaw,settings.pitch);
  for (const id of sceneSliders) updateSlider(id,settings[id]);
  setDepth(settings.max_depth);
}

// If the pending scene cannot be rendered, Export must use the retained scene
// even during the depth debounce or while a preview is finishing.
function exportSettings() {
  return renderSettings && !validSampleCount(el("spp")) ? renderSettings : readSettings();
}

const samplesText = (done,total) => (total===undefined ? done : done+" / "+total)+" SPP";

function updateButtons() {
  const spp = el("spp");
  const valid = validSampleCount(spp);
  spp.classList.toggle("invalid",!valid);
  el("sppError").hidden = valid;
  const cameraDefault = yaw===defaultScene.yaw && pitch===defaultScene.pitch &&
    Number(controls.distance.field.value)===defaultScene.distance;
  el("reset").disabled = cameraDefault || Boolean(drag);
  el("progress").classList.toggle("active",running);
  const queued = cameraRenderPending || renderTimer!==undefined;
  el("stopRender").hidden = Boolean(drag) || (!queued && (!running || stopping));
  for (const button of document.querySelectorAll("[data-spp]")) {
    button.setAttribute("aria-pressed",String(valid && Number(button.dataset.spp)===spp.valueAsNumber));
  }
  const depth = Number(el("max_depth").value);
  el("depthDown").disabled = depth<=1;
  el("depthUp").disabled = depth>=64;
}

function setStatus(text) {
  el("status").textContent = text;
}

// The (?) buttons open a dialog with short explanations; it scrolls on its own on small screens.
const helpDialog = el("helpDialog");
const helpTitles = {lightHelp:"Light Source",filterHelp:"Image Filters",depthHelp:"Max Path Depth"};
for (const button of document.querySelectorAll(".help-button")) {
  button.addEventListener("click",() => {
    for (const id of Object.keys(helpTitles)) el(id).hidden = id !== button.dataset.help;
    el("helpTitle").textContent = helpTitles[button.dataset.help];
    helpDialog.showModal();
    helpDialog.querySelector(".help-body").scrollTop = 0;
  });
}
el("helpClose").addEventListener("click",() => helpDialog.close());
helpDialog.addEventListener("click",event => {if (event.target === helpDialog) helpDialog.close();});
el("filterHelp").replaceChildren(...Object.values(filters).flatMap(spec => [
  Object.assign(document.createElement("dt"),{textContent:spec.title}),
  Object.assign(document.createElement("dd"),{textContent:spec.hint}),
]));

function setOptions(element,entries) {
  element.replaceChildren(...entries.map(([value,title]) => new Option(title,value)));
}

const frameChannels = () => frame?.channels ?? (defaultScene.channels==="rgb" ? 3 : 1);

function setFrame(next) {
  const channels = frameChannels();
  frame = next;
  suggestionCache = undefined;
  // Rebuilding the controls also resets range fields, including unfinished number edits.
  if (channels!==frameChannels()) updateFilterOptions();
}

// Every filter is listed, but RGB filters show in the RGB view and the others in one channel.
// Picking a filter moves the channel switch to match (Green for single-channel filters). Switching maps
// Intensity and Analyzer to their counterparts, and switching straight back restores the filter
// that was showing before.
const counterpart = {rgbIntensity:"intensity",rgbAnalyzer:"analyzer",intensity:"rgbIntensity",analyzer:"rgbAnalyzer"};
function updateFilterOptions() {
  const rgbFrame = frameChannels() === 3;
  const rgbView = rgbFrame && display.channel === "rgb";
  el("viewSwitch").hidden = el("cardSwitch").hidden = !rgbFrame;
  const entries = Object.entries(filters).filter(([,spec]) => rgbFrame || !spec.rgb);
  setOptions(el("filter"),entries.map(([id,spec]) => [id,spec.title]));
  if (Boolean(filters[display.filter].rgb) !== rgbView) {
    const previous = display;
    const fallback = counterpart[display.filter] ?? (rgbView ? "rgbIntensity" : "intensity");
    // Restore the map, log scale and range together with the previous filter.
    selectFilter(filterMemory ?? displayDefaults(fallback));
    filterMemory = previous;
  } else {
    el("filter").value = display.filter;
    updateDisplayControls();
  }
}

function updateDisplayControls() {
  const spec = filters[display.filter];
  const previousMap = display.map;
  el("scalarControls").hidden = Boolean(spec.rgb);
  el("analyzerControl").hidden = !spec.analyzer;
  el("logControl").hidden = !spec.log;
  const channelRatio = ["q","u","v"].includes(display.filter);
  const available = maps.filter(map => map !== "seismic" || channelRatio);
  setOptions(el("map"),available.map(map => [map,map[0].toUpperCase()+map.slice(1)]));
  display.map = available.includes(previousMap) ? previousMap : displayDefaults(display.filter).map;
  el("map").value = display.map;
  el("log").checked = display.log;
  const range = display.rangeDraft ?? display;
  el("minimum").value = range.minimum;
  el("maximum").value = range.maximum;
  el("rangeError").hidden = !display.rangeDraft;
  updateLogSuggestion();
}

function selectFilter(next) {
  display = {...next,channel:display.channel,exposure:display.exposure,angle:display.angle};
  el("filter").value = display.filter;
  updateDisplayControls();
}

// Diffuse scenes polarize light only weakly, so a linear DoP scale looks almost black.
// Sample the image and suggest log scale when most of it sits near zero.
function dopPercentile(image,channel) {
  const {size,channels,pixels} = image;
  const luminance = channel === "rgb" && channels === 3;
  const index = luminance ? 0 : Math.min(Number(channel) || 0,channels-1);
  const values = [];
  for (let pixel=0; pixel<size*size; pixel+=7) {
    const base = pixel*channels*4;
    let s = [0,0,0,0];
    if (luminance) {
      for (let c=0; c<3; c++) for (let k=0; k<4; k++) s[k] += luminanceWeights[c]*pixels[base+c*4+k];
    } else {
      s = pixels.subarray(base+index*4,base+index*4+4);
    }
    if (s[0]>0) values.push(Math.hypot(s[1],s[2],s[3])/s[0]);
  }
  if (!values.length) return NaN;
  values.sort((a,b) => a-b);
  return values[Math.floor(values.length*.75)];
}

function updateLogSuggestion() {
  const note = el("logSuggestion");
  // Reserve the same space throughout a DoP render, even between frames.
  note.hidden = display.filter!=="dop";
  const eligible = !note.hidden && !display.log && display.map==="grayscale" &&
    display.minimum===0 && display.maximum===1 && el("rangeError").hidden;
  if (!eligible || !frame) {note.style.visibility = "hidden"; return;}
  if (suggestionCache?.channel!==display.channel) {
    suggestionCache = {channel:display.channel,value:dopPercentile(frame,display.channel)};
  }
  const value = suggestionCache.value;
  const low = Number.isFinite(value) && value < .25;
  note.style.visibility = low ? "visible" : "hidden";
  if (low) el("dopThreshold").textContent = Math.max(1,Math.ceil(value*100))+"%";
}

function fitBarTicks() {
  const ticks = Array.from(barTicks.children);
  for (const tick of ticks) tick.hidden = false;
  if (ticks.length<3 || barTicks.clientWidth<=barTicks.clientHeight) return;
  // Keep the two outside labels. Fit interior labels in the actual space between them.
  const bounds = ticks.map(tick => tick.getBoundingClientRect());
  let right = bounds[0].right;
  const last = bounds.at(-1).left;
  for (let i=1; i<ticks.length-1; i++) {
    const rect = bounds[i];
    ticks[i].hidden = rect.left<right+4 || rect.right>last-4;
    if (!ticks[i].hidden) right = rect.right;
  }
}

function draw() {
  const image = previewFrame ?? frame;
  const spec = filters[display.filter];
  stage.classList.toggle("preview",Boolean(previewFrame));
  el("stageMessage").hidden = Boolean(image) || (!running && !cameraRenderPending && el("error").hidden);
  // CSS holds the orbit and channel hints while the "Rendering…" message shows; their timer starts with the first image.
  if (image && !hintShown) {
    hintShown = true;
    hintTimer = setTimeout(hideOrbitHint,8000);
  }
  // The legend describes the selected scale and stays in place between frames.
  const showBar = !spec.rgb && el("showColorbar").checked;
  el("colorbar").classList.toggle("off",!showBar);
  el("colorbar").setAttribute("aria-hidden",String(!showBar));
  if (showBar) {
    el("barTitle").textContent = spec.title+(frameChannels()===3 && display.channel!=="rgb" ? " ("+channelNames[display.channel]+" Channel)" : "");
    const range = [display.filter,display.log,display.minimum,display.maximum].join("/");
    if (range!==barRange) {
      barRange = range;
      const ticks = colorbarTicks(display).sort((a,b) => a.position-b.position);
      barTicks.replaceChildren(...ticks.map(({position,label,exponent}) => {
        const tick = document.createElement("output");
        tick.style.setProperty("--at",position*100+"%");
        if (exponent===undefined) tick.textContent = label;
        else {
          const sup = document.createElement("sup");
          sup.textContent = String(exponent).replace("-","−");
          tick.append("10",sup);
        }
        return tick;
      }));
      fitBarTicks();
    }
    if (barMap!==display.map) {
      barMap = display.map;
      el("barGradient").style.background = colorbar(display.map,"var(--bar-direction, to top)");
    }
  }
  if (!image) {
    // A previous scene or preview must never be shown under a new legend.
    context.clearRect(0,0,canvas.width,canvas.height);
    return;
  }
  if (canvas.width!==image.size) canvas.width = canvas.height = image.size;
  context.putImageData(new ImageData(displayPixels(image,display),image.size,image.size),0,0);
}

// Reject a scene edit before stopping a valid render or starting a preview.
// Recheck when a queued render reaches the worker, since the form can change.
function canRenderScene() {
  if (validSampleCount(el("spp"))) return true;
  if (renderSettings) restoreScene(renderSettings);
  updateButtons();
  return false;
}

function begin() {
  if (running) return;
  const spp = el("spp");
  if (!canRenderScene()) {
    showStopped();
    return;
  }
  requested = spp.valueAsNumber;
  renderSettings = readSettings();
  previewFrame = undefined;
  setFrame(undefined);
  el("completed").textContent = "0 SPP";
  for (const id of ["batch","delivery","dimensions","backend"]) el(id).textContent = "—";
  updateLogSuggestion();
  draw();
  el("error").hidden = true;
  running = true;
  stopping = false;
  el("progress").value = 0;
  el("stageMessage").classList.remove("failed");
  el("stageMessageText").textContent = "Rendering…";
  el("stageMessage").hidden = false;
  setStatus("Rendering · "+samplesText(0,requested));
  updateButtons();
  sendToWorker({type:"fresh",settings:renderSettings,samples:requested,forceCpu:cpuFallback,cpuLimit:cpuLimitFor(requested)});
}

function fail(message) {
  running = false;
  stopping = false;
  // A failed final batch can race with a queued edit, just like Stop.
  cancelPendingScene();
  previewRequest = drag = orbit = undefined;
  movingSliders.clear();
  stage.classList.remove("orbiting");
  setStatus("Render failed");
  el("error").textContent = message;
  el("error").hidden = false;
  el("stageMessage").classList.add("failed");
  el("stageMessageText").textContent = "Render failed";
  updateLogSuggestion();
  draw();
  updateButtons();
  refreshExport(true);
}

function workerFailed(error) {
  if (worker) {
    worker.onmessage = worker.onerror = null;
    worker.terminate();
    worker = undefined;
  }
  fail(error.message || "Could not start the render worker.");
}

function sendToWorker(message) {
  try {
    if (!worker) {
      worker = new Worker(workerUrl,{type:"module"});
      worker.onmessage = onWorkerMessage;
      worker.onerror = workerFailed;
    }
    worker.postMessage(message);
  } catch (error) {
    workerFailed(error);
  }
}

function setSpeed(value) {
  speed = value;
  refreshExport();
}

function onWorkerMessage({data}) {
  if (data.type === "preview") {
    if (drag && previewRequest === drag && data.frame) {
      previewFrame = data.frame;
      draw();
    }
    previewRequest = undefined;
    advanceCameraRender();
    return;
  }
  if (data.type === "fallback") {
    console.warn("Pocket Pol is using its CPU renderer.",data.message);
    if (!cpuFallback) {
      cpuFallback = true;
      if (speed?.backend==="WebGPU") setSpeed(undefined);
      const spp = el("spp");
      if (running) {
        if (spp.valueAsNumber===requested) spp.value = data.target;
        requested = data.target;
        const done = frame?.samples ?? 0;
        el("progress").value = done/requested;
        if (!stopping) setStatus("Rendering · "+samplesText(done,requested));
      } else if (spp.valueAsNumber>cpuLimitFor(spp.valueAsNumber)) {
        // A preview can also discover that WebGPU is unavailable.
        spp.value = cpuSamples;
      }
      updateButtons();
      saveView();
    }
    el("gpuNote").textContent = data.message;
    // Compare with the page itself to tell a worker limitation from a missing GPU.
    Promise.resolve(navigator.gpu?.requestAdapter()).catch(() => null).then(adapter => {
      el("gpuNote").textContent = data.message+" in worker · page "+(!navigator.gpu ? "lacks WebGPU" :
        adapter ? "has an adapter" : "has no adapter either");
    });
    return;
  }
  if (data.type === "error") {fail(data.message); return;}
  if (data.type === "stopped") {
    if (!stopping) return;
    running = stopping = false;
    if (drag) setStatus(orbit?.moved ? "Camera preview" : "Preview");
    else if (!cameraRenderPending) showStopped();
    advanceCameraRender();
    return;
  }
  const first = !frame;
  const count = data.frame.samples-(frame?.samples ?? 0);
  setFrame(data.frame);
  if (count>0) {
    // The first batch is a useful estimate if stopped early. Exclude its setup
    // cost from steady-state timing once later batches have arrived.
    if (first || timing.backend!==data.backend) {
      timing = {backend:data.backend,ms:0,samples:0};
    } else {
      timing.ms += data.renderMs;
      timing.samples += count;
    }
    const msPerSample = timing.samples ? timing.ms/timing.samples : data.renderMs/count;
    setSpeed({msPerSample,backend:data.backend,settings:frame.settings});
    el("batch").textContent = data.renderMs.toFixed(2)+" ms";
  }
  el("completed").textContent = frame.samples+" SPP";
  el("backend").textContent = data.backend;
  el("dimensions").textContent = frame.size+" × "+frame.size;
  el("delivery").textContent = Math.max(0,performance.timeOrigin+performance.now()-data.sentAt).toFixed(2)+" ms";
  el("progress").value = frame.samples/requested;
  if (!data.remaining || first) updateLogSuggestion();
  draw();
  if (!data.remaining && !stopping) {
    running = false;
    setStatus("Ready · "+samplesText(frame.samples));
  } else if (!stopping && !drag) {
    setStatus("Rendering · "+samplesText(frame.samples,requested));
  }
  updateButtons();
}

function showStopped() {
  setStatus("Stopped · "+samplesText(frame?.samples ?? 0,requested || undefined));
  updateLogSuggestion();
  draw();
}

function stop() {
  if (!running || stopping) return;
  stopping = true;
  setStatus("Stopping after this batch…");
  updateButtons();
  sendToWorker({type:"stop"});
}
function cancelPendingScene() {
  if (renderSettings && (renderTimer!==undefined || cameraRenderPending || drag)) {
    restoreScene(renderSettings);
    // A queued sample change belongs to the cancelled request. Leave an
    // unfinished number edit alone until the user corrects it.
    const spp = el("spp");
    if (validSampleCount(spp) && spp.valueAsNumber!==requested) spp.value = requested;
  }
  clearTimeout(renderTimer);
  renderTimer = undefined;
  cameraRenderPending = false;
  previewFrame = undefined;
  saveView();
}
el("stopRender").addEventListener("click",() => {
  cancelPendingScene();
  if (running) stop();
  else showStopped();
  updateButtons();
});

// Every scene change renders right away; a short delay lets quick repeated clicks settle first.
function renderSoon() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {renderTimer = undefined; renderCamera();},250);
  updateButtons();
}

// Enter in the field both submits and commits a change, so start a render only when the count differs.
function renderSamples() {
  const spp = el("spp");
  if (!validSampleCount(spp)) return;
  if (spp.valueAsNumber===requested && (cameraRenderPending || (running && !stopping))) return;
  if (!running && el("error").hidden && frame?.samples===spp.valueAsNumber &&
      sameScene(frame.settings,readSettings())) {
    // Re-entering the count of a retained frame completes the request immediately.
    requested = frame.samples;
    el("progress").value = 1;
    setStatus("Ready · "+samplesText(requested));
    saveView();
    return;
  }
  renderCamera();
}
el("estimateForm").addEventListener("submit",event => {event.preventDefault(); renderSamples();});
el("spp").addEventListener("input",updateButtons);
el("spp").addEventListener("change",renderSamples);
for (const button of document.querySelectorAll("[data-spp]")) {
  button.addEventListener("click",() => {
    el("spp").value = button.dataset.spp;
    updateButtons();
    renderSamples();
  });
}

function setDepth(value) {
  el("max_depth").value = value;
  el("depthValue").value = value;
}
function stepDepth(delta) {
  setDepth(clamp(Number(el("max_depth").value)+delta,1,64));
  renderSoon();
  saveView();
}
el("depthDown").addEventListener("click",() => stepDepth(-1));
el("depthUp").addEventListener("click",() => stepDepth(1));

// An orbit and one or more native sliders can be held by different fingers.
// Share a preview, then commit the combined scene once the last input ends.
function finishDrag() {
  if (!drag || orbit || movingSliders.size) return;
  drag = undefined;
  renderCamera();
}

function finishSlider(event) {
  if (movingSliders.delete(event.currentTarget)) finishDrag();
}

for (const [id,{field}] of Object.entries(controls)) {
  field.addEventListener("input",() => {
    updateSlider(id);
    if (sceneSliders.includes(id)) {
      const settings = readSettings();
      if (!affectsRender(id,settings)) {
        // Also remember this choice if Stop later restores the current scene.
        if (renderSettings && !affectsRender(id,renderSettings)) renderSettings[id] = Number(field.value);
        return;
      }
      // Home/End can move directly between the two equivalent ±90° endpoints.
      if (id==="source_aolp" && !drag && renderSettings && sameScene(renderSettings,settings)) {
        renderSettings[id] = settings[id];
        return;
      }
      movingSliders.add(field);
      previewScene();
    }
  });
  // A drag that ends at the initial value can release without a change event.
  if (sceneSliders.includes(id)) {
    for (const type of ["change","pointerup","pointercancel"]) field.addEventListener(type,finishSlider);
  }
}
el("filter").addEventListener("change",() => {
  filterMemory = undefined;
  const rgbFilter = Boolean(filters[el("filter").value].rgb);
  if (frameChannels() === 3 && rgbFilter !== (display.channel === "rgb")) {
    display.channel = rgbFilter ? "rgb" : 1;
    syncChannelSwitches();
  }
  selectFilter(displayDefaults(el("filter").value));
  draw();
});
el("map").addEventListener("change",() => {display.map = el("map").value; updateLogSuggestion(); draw();});
el("log").addEventListener("change",() => {display.log = el("log").checked; updateLogSuggestion(); draw();});
el("showColorbar").addEventListener("change",draw);
function readRange() {
  const minimum = el("minimum").valueAsNumber;
  const maximum = el("maximum").valueAsNumber;
  if (maximum>minimum && Number.isFinite(maximum-minimum)) return {minimum,maximum};
}
for (const id of ["minimum","maximum"]) el(id).addEventListener("input",() => {
  const range = readRange();
  el("rangeError").hidden = Boolean(range);
  if (range) {
    delete display.rangeDraft;
    Object.assign(display,range);
  } else {
    // Keep unfinished input separate from the last usable display scale.
    display.rangeDraft = {minimum:el("minimum").value,maximum:el("maximum").value};
  }
  updateLogSuggestion();
  if (!range) return;
  saveView();
  draw();
});

// The channel switches on the image and in Image Filters stay in sync. Choosing a channel is a
// display choice, so it never re-renders.
const viewSwitch = el("viewSwitch");
function syncChannelSwitches() {
  for (const group of [viewSwitch,el("cardSwitch")]) {
    group.querySelector(`input[value="${display.channel}"]`).checked = true;
  }
}
for (const group of [viewSwitch,el("cardSwitch")]) group.addEventListener("change",event => {
  hideOrbitHint();
  const wasRgb = display.channel==="rgb";
  display.channel = event.target.value === "rgb" ? "rgb" : Number(event.target.value);
  syncChannelSwitches();
  if (wasRgb!==(display.channel==="rgb")) updateFilterOptions();
  else updateLogSuggestion();
  draw();
});
// Keep presses and arrow keys on the switch from orbiting the camera.
for (const type of ["pointerdown","keydown"]) viewSwitch.addEventListener(type,event => event.stopPropagation());

function advanceCameraRender() {
  if (!running && !previewRequest) {
    if (drag?.previewDirty) {
      drag.previewDirty = false;
      previewRequest = drag;
      const settings = readSettings();
      // Quarter resolution with 4 samples costs the same as half resolution with 1, but is far less noisy.
      settings.size /= 4;
      sendToWorker({type:"preview",settings,samples:4,seed:0,forceCpu:cpuFallback});
    } else if (!drag && cameraRenderPending) {
      cameraRenderPending = false;
      previewFrame = undefined;
      updateButtons();
      begin();
      return;
    }
  }
  updateButtons();
}

function previewScene() {
  if (!canRenderScene()) return;
  if (!drag) {
    drag = {};
    cameraRenderPending = false;
    stop();
    setStatus(orbit?.moved ? "Camera preview" : "Preview");
  }
  drag.previewDirty = true;
  advanceCameraRender();
}

function renderCamera() {
  clearTimeout(renderTimer);
  renderTimer = undefined;
  if (running && !canRenderScene()) return;
  cameraRenderPending = true;
  stop();
  advanceCameraRender();
  saveView();
}

// The orbit hint covers the image on load and fades at the first interaction.

function hideOrbitHint() {
  clearTimeout(hintTimer);
  el("orbitHint").classList.add("gone");
  el("channelHint").classList.add("gone");
}

// Keep reversible input exact for scene comparisons, including after a fractional drag.
function setOrbit(nextYaw,nextPitch) {
  // Wrap in integer microdegrees so a complete revolution lands exactly at zero.
  const turn = 360*1e6;
  const angle = Math.round(nextYaw*1e6);
  yaw = (angle-turn*Math.round(angle/turn))/1e6;
  pitch = Math.round(clamp(nextPitch,-80,80)*1e6)/1e6;
}

stage.addEventListener("pointerdown",event => {
  // The first finger may already be holding a slider outside the image.
  if (orbit || event.button!==0 || (!event.isPrimary && event.pointerType!=="touch")) return;
  hideOrbitHint();
  orbit = {id:event.pointerId,x:event.clientX,y:event.clientY,yaw,pitch,moved:false};
  stage.setPointerCapture(event.pointerId);
});
stage.addEventListener("pointermove",event => {
  if (orbit?.id!==event.pointerId) return;
  const dx = event.clientX-orbit.x;
  const dy = event.clientY-orbit.y;
  if (!orbit.moved) {
    if (Math.hypot(dx,dy)<2) return;
    orbit.moved = true;
    stage.classList.add("orbiting");
  }
  setOrbit(orbit.yaw-dx*.2,orbit.pitch+dy*.2);
  previewScene();
});
stage.addEventListener("lostpointercapture",event => {
  if (orbit?.id!==event.pointerId) return;
  orbit = undefined;
  stage.classList.remove("orbiting");
  finishDrag();
});
stage.addEventListener("keydown",event => {
  if (orbit || drag) return;
  const delta = {ArrowLeft:[4.8,0],ArrowRight:[-4.8,0],ArrowUp:[0,-4.8],ArrowDown:[0,4.8],Home:[-yaw,-pitch]}[event.key];
  if (!delta) return;
  event.preventDefault();
  hideOrbitHint();
  const nextPitch = clamp(pitch+delta[1],-80,80);
  if (!delta[0] && nextPitch===pitch) return;
  setOrbit(yaw+delta[0],nextPitch);
  renderCamera();
});
el("reset").addEventListener("click",() => {
  yaw = defaultScene.yaw;
  pitch = defaultScene.pitch;
  updateSlider("distance",defaultScene.distance);
  renderCamera();
});

// Analyzer: a linear polarizer angle from −90° to +90°, centered at 0°.
slider("analyzerControl","analyzer","Analyzer angle",-90,90,1,0,value => String(value).replace("-","−")+"°");
function setAnalyzer() {
  display.angle = Number(controls.analyzer.field.value);
  updateSlider("analyzer");
  draw();
}
controls.analyzer.field.addEventListener("input",setAnalyzer);
// Append ?stats to the URL to show the renderer and timing, e.g. when testing on a phone.
if (new URLSearchParams(location.search).has("stats")) {
  const stats = el("statistics").querySelector("details");
  stats.hidden = false;
  stats.open = true;
}
new ResizeObserver(fitBarTicks).observe(barTicks);
document.fonts.addEventListener("loadingdone",fitBarTicks);

const refreshExport = setupExport({
  workerUrl,
  readSettings:exportSettings,
  getDisplay:() => display,
  isRangeValid:() => Boolean(filters[display.filter].rgb || readRange()),
  getSpeed:settings => speed && sameScene(speed.settings,settings) ? speed : undefined,
  getForceCpu:() => forceCpu || cpuFallback,
});

// A history traversal can save the outgoing entry before pagehide runs. Write
// committed edits while the entry is still current, including after a cached return.
for (const field of document.querySelectorAll("input, select")) field.autocomplete = "off";
let lastSaved;
function saveView() {
  const spp = el("spp");
  const samples = validSampleCount(spp) ? spp.valueAsNumber : requested;
  const pocketPol = {
    scene:exportSettings(),samples,cpuTarget:cpuFallback || saved?.cpuTarget===samples ? samples : undefined,
    display,filterMemory,showColorbar:el("showColorbar").checked,
  };
  const serialized = JSON.stringify(pocketPol);
  if (serialized===lastSaved) return;
  try {
    history.replaceState({...history.state,pocketPol},"");
    lastSaved = serialized;
  } catch (error) {
    // Browsers can rate-limit history writes during a long key repeat.
    if (error.name!=="SecurityError") throw error;
  }
}
window.addEventListener("change",saveView);
window.addEventListener("pagehide",saveView);
if (saved) {
  restoreScene(saved.scene);
  el("spp").value = saved.samples;
  display = saved.display;
  filterMemory = saved.filterMemory;
  el("showColorbar").checked = saved.showColorbar;
  updateSlider("analyzer",display.angle);
  syncChannelSwitches();
}
updateFilterOptions();
setAnalyzer();
begin();
saveView();
