// Export window: re-renders the current scene at a higher sample count in its own worker,
// then offers a PNG of the current view and the float32 Stokes channels, like Pollia's
// Save Image and Save Channels.
import {channelNames,displayPixels,filters} from "./display.mjs?v=62";
import {exportChannels} from "./renderer.mjs?v=62";
import {zipFiles} from "./files.mjs?v=62";

const el = id => document.getElementById(id);
const sceneNames = {cornell:"Cornell Box"};

// Native number inputs can treat values very close to a whole step as valid.
// Use the same check for feedback, button state and starting either render.
export function validSampleCount(field) {
  return field.validity.valid && Number.isInteger(field.valueAsNumber);
}

const duration = ms => {
  const s = ms/1000;
  if (s<1) return "under a second";
  if (s<90) return Math.round(s)+" s";
  if (s<5400) return Math.round(s/60)+" min";
  return (s/3600).toFixed(1)+" h";
};

function save(blob,name) {
  const url = URL.createObjectURL(blob);
  const link = Object.assign(document.createElement("a"),{href:url,download:name});
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url),10000);
}

function describe(settings) {
  const light = settings.source_dop>0
    ? "Polarized · DoP "+Math.round(settings.source_dop*100)+"%, AoP "+settings.source_aolp.toFixed(1)+"°, ellipticity "+settings.source_ellipticity.toFixed(2)
    : "Unpolarized";
  const camera = "Yaw "+settings.yaw.toFixed(1)+"°, pitch "+settings.pitch.toFixed(1)+"°, distance "+settings.distance.toFixed(2)+"×";
  return [["Scene",sceneNames[settings.preset] ?? settings.preset],["Light",light],["Camera",camera],
    ["Max depth",String(settings.max_depth)],["Image",settings.size+" × "+settings.size+" · RGB Stokes"]];
}

export function setupExport({workerUrl,readSettings,getDisplay,isRangeValid,getSpeed,getForceCpu}) {
  const dialog = el("exportDialog");
  const canvas = el("exportCanvas");
  const context = canvas.getContext("2d",{alpha:false});
  const spp = el("exportSpp");
  let worker;
  let job;
  let timing;

  function sameScene() {
    return job && JSON.stringify(job.settings) === JSON.stringify(readSettings());
  }

  function updateSummary() {
    const settings = job?.running || job?.frame ? job.settings : readSettings();
    el("exportSummary").replaceChildren(...describe(settings).map(([term,value]) => {
      const row = document.createElement("div");
      row.className = "row";
      row.append(Object.assign(document.createElement("dt"),{textContent:term}),
        Object.assign(document.createElement("dd"),{textContent:value}));
      return row;
    }));
  }

  function renderSpeed() {
    const backend = !job?.running && getForceCpu() ? "CPU" : timing?.backend;
    if (timing?.samples && timing.backend===backend && (job.running || sameScene())) {
      return {backend,msPerSample:timing.ms/timing.samples};
    }
    const viewer = getSpeed(job?.running ? job.settings : readSettings());
    return !backend || viewer?.backend===backend ? viewer : undefined;
  }

  function updateEstimate() {
    const note = el("exportEstimate");
    const count = spp.valueAsNumber;
    const valid = validSampleCount(spp);
    spp.classList.toggle("invalid",!valid);
    for (const button of document.querySelectorAll("[data-export-spp]")) {
      button.setAttribute("aria-pressed",String(button.dataset.exportSpp===spp.value));
    }
    if (!valid) {
      note.textContent = "Enter a whole number from 1 to 65536.";
      note.classList.add("error");
      return;
    }
    note.classList.remove("error");
    const speed = renderSpeed();
    note.textContent = speed
      ? "Estimated time: about "+duration(speed.msPerSample*count)+" on this device ("+(speed.backend==="WebGPU" ? "GPU" : "CPU renderer")+")."
      : timing?.backend ? "Waiting for export render timing." : "Waiting for render timing from the viewer.";
  }

  function updateControls() {
    const active = job?.running;
    const start = el("exportStart");
    start.textContent = active ? (job.stopping ? "Stopping…" : "Stop export render") : job?.frame ? "Render again" : "Start export render";
    start.classList.toggle("stop",Boolean(active));
    spp.disabled = Boolean(active);
    start.disabled = Boolean(job?.stopping) || (!active && !validSampleCount(spp));
    for (const button of document.querySelectorAll("[data-export-spp]")) button.disabled = Boolean(active);
    el("exportDownloads").hidden = !job?.frame || active;
    const validRange = isRangeValid();
    el("exportRangeError").hidden = validRange;
    el("downloadPng").disabled = !validRange;
    el("exportProgress").classList.toggle("active",Boolean(active));
    el("exportEmpty").hidden = Boolean(job?.frame);
    const badge = el("exportBadge");
    const failed = Boolean(job?.error);
    badge.hidden = !active && !job?.frame && !failed;
    const outcome = failed ? "Failed" : "Ready";
    badge.textContent = active ? Math.floor(el("exportProgress").value*100)+"%" : outcome;
    badge.classList.toggle("ready",!active && !failed);
    badge.classList.toggle("failed",failed);
    let status = "";
    if (failed) {
      status = job.error;
      if (job.frame) status += " · Partial render at "+job.frame.samples+" / "+job.requested+" SPP";
    } else if (active) {
      const done = job.frame?.samples ?? 0;
      const speed = renderSpeed();
      status = "Rendering "+done+" / "+job.requested+" SPP";
      if (done && speed) status += " · about "+duration(speed.msPerSample*(job.requested-done))+" left";
    } else if (job?.frame) {
      status = (job.frame.samples<job.requested ? "Stopped at " : "Done · ")+job.frame.samples+" SPP"+
        (job.finished ? " in "+duration(job.finished-job.started) : "");
    }
    if (!active && job?.frame && !sameScene()) status += ". The scene has changed. Render again to include the changes.";
    if (timing?.backend==="CPU" && active) status += " · CPU renderer, which is much slower";
    el("exportStatus").textContent = status;
  }

  function drawPreview() {
    if (!job?.frame) return;
    const {frame} = job;
    if (canvas.width!==frame.size) canvas.width = canvas.height = frame.size;
    context.putImageData(new ImageData(displayPixels(frame,getDisplay()),frame.size,frame.size),0,0);
  }

  function showError(message) {
    Object.assign(job,{running:false,stopping:false,error:"Export failed: "+message});
    updateSummary();
    updateEstimate();
    updateControls();
  }

  function workerFailed(error) {
    if (worker) {
      worker.onmessage = worker.onerror = null;
      worker.terminate();
      worker = undefined;
      timing = undefined;
    }
    showError(error.message || "Could not start the export worker.");
  }

  function onMessage({data}) {
    if (!job) return;
    if (data.type === "fallback") {
      if (timing.backend!=="CPU") timing = {backend:"CPU",ms:0,samples:0};
      updateEstimate();
      updateControls();
      return;
    }
    if (data.type === "error") {
      showError(data.message);
      return;
    }
    if (data.type === "stopped") {
      Object.assign(job,{running:false,stopping:false});
      updateSummary();
      updateEstimate();
      updateControls();
      return;
    }
    if (data.type !== "frame") return;
    const count = data.frame.samples-(job.frame?.samples ?? 0);
    if (timing.backend!==data.backend) timing = {backend:data.backend,ms:0,samples:0};
    if (count>0) {
      timing.ms += data.renderMs;
      timing.samples += count;
    }
    job.frame = data.frame;
    el("exportProgress").value = 1-data.remaining/job.requested;
    if (!data.remaining) Object.assign(job,{running:false,finished:performance.now()});
    // Redrawing every batch keeps the preview lively without slowing the render much.
    if (dialog.open) {
      drawPreview();
      updateEstimate();
    }
    updateControls();
  }

  function start() {
    if (job?.running) {
      job.stopping = true;
      worker.postMessage({type:"stop"});
      updateControls();
      return;
    }
    const requested = spp.valueAsNumber;
    if (!validSampleCount(spp)) return;
    const forceCpu = getForceCpu();
    timing = {backend:forceCpu ? "CPU" : timing?.backend,ms:0,samples:0};
    job = {settings:readSettings(),requested,running:true,started:performance.now()};
    el("exportProgress").value = 0;
    context.fillStyle = "#0b0b0a";
    context.fillRect(0,0,canvas.width,canvas.height);
    updateSummary();
    updateEstimate();
    updateControls();
    try {
      if (!worker) {
        worker = new Worker(workerUrl,{type:"module"});
        worker.onmessage = onMessage;
        worker.onerror = workerFailed;
      }
      worker.postMessage({type:"fresh",settings:job.settings,samples:requested,forceCpu});
    } catch (error) {
      workerFailed(error);
    }
  }

  function baseName() {
    return "pocket-pol-"+job.frame.samples+"spp";
  }

  el("exportOpen").addEventListener("click",() => {
    updateSummary();
    updateEstimate();
    updateControls();
    drawPreview();
    dialog.showModal();
  });
  el("exportClose").addEventListener("click",() => dialog.close());
  // Clicking the dimmed backdrop closes the window too.
  dialog.addEventListener("click",event => {if (event.target === dialog) dialog.close();});
  el("exportStart").addEventListener("click",start);
  spp.addEventListener("input",() => {updateEstimate(); updateControls();});
  for (const button of document.querySelectorAll("[data-export-spp]")) {
    button.addEventListener("click",() => {spp.value = button.dataset.exportSpp; updateEstimate(); updateControls();});
  }
  el("downloadPng").addEventListener("click",() => {
    if (!isRangeValid()) return;
    const display = getDisplay();
    const view = filters[display.filter].rgb ? "rgb" : channelNames[display.channel].toLowerCase();
    const name = baseName()+"-"+display.filter+"-"+view+".png";
    const off = document.createElement("canvas");
    off.width = off.height = job.frame.size;
    off.getContext("2d").putImageData(new ImageData(displayPixels(job.frame,display),job.frame.size,job.frame.size),0,0);
    off.toBlob(blob => save(blob,name),"image/png");
  });
  el("downloadStokes").addEventListener("click",() => {
    const {bytes,metadata} = exportChannels(job.frame);
    const name = baseName()+"-stokes";
    const json = new TextEncoder().encode(JSON.stringify({...metadata,data_file:name+".f32"},null,2));
    save(zipFiles([[name+".f32",bytes],[name+".json",json]]),name+".zip");
  });
  updateEstimate();
  return () => {if (dialog.open) updateEstimate();};
}
