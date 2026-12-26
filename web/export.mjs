// Export window: re-renders the current scene at a higher sample count in its own worker,
// then offers a PNG of the current view and the float32 Stokes channels, like Pollia's
// Save Image and Save Channels.
import {channelNames,displayPixels,filters} from "./display.mjs?v=64";
import {exportChannels} from "./renderer.mjs?v=64";
import {zipFiles} from "./files.mjs?v=64";
import {sameScene} from "./scene.mjs?v=64";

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
  const link = document.createElement("a");
  try {
    Object.assign(link,{href:url,download:name});
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url),10000);
  }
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
  const downloadError = el("downloadError");
  let worker;
  let nextJobId = 0;
  let job;
  // Don't replace the downloadable job until its successor delivers a frame.
  let result;
  let timing;

  function warnBeforeLeave(event) {
    event.preventDefault();
    event.returnValue = true;
  }

  function protectExport() {
    if (job?.running || (result && !result.downloaded)) window.addEventListener("beforeunload",warnBeforeLeave);
    else window.removeEventListener("beforeunload",warnBeforeLeave);
  }

  function visibleJob() {
    return job?.running ? job : result;
  }

  function updateSummary() {
    const settings = visibleJob()?.settings ?? readSettings();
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
    if (timing?.samples && timing.backend===backend && (job.running || sameScene(job.settings,readSettings()))) {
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
      button.setAttribute("aria-pressed",String(valid && Number(button.dataset.exportSpp)===count));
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
    const active = Boolean(job?.running);
    const start = el("exportStart");
    start.textContent = result ? "Render again" : "Start export render";
    start.disabled = active || !validSampleCount(spp);
    el("exportStop").disabled = !active || job.stopping;
    el("exportStop").textContent = active && job.stopping ? "Stopping…" : "Stop";
    spp.disabled = active;
    for (const button of document.querySelectorAll("[data-export-spp]")) button.disabled = active;
    const validRange = isRangeValid();
    el("exportRangeError").hidden = validRange;
    el("downloadPng").disabled = active || !result || !validRange;
    el("downloadStokes").disabled = active || !result;
    el("exportProgress").classList.toggle("active",active);
    el("exportEmpty").hidden = Boolean(visibleJob()?.frame);
    const badge = el("exportBadge");
    const failed = Boolean(job?.error);
    badge.hidden = !active && !result && !failed;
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
    if (!active && result && result!==job) {
      status = (status || "Stopped before the first sample")+". Showing the previous render at "+result.frame.samples+" SPP";
    }
    if (!active && result && !sameScene(result.settings,readSettings())) status += ". The scene has changed. Render again to include the changes.";
    if (timing?.backend==="CPU" && active) status += " · CPU renderer, which is much slower";
    el("exportStatus").textContent = status;
  }

  function drawPreview() {
    const frame = visibleJob()?.frame;
    if (!frame) return;
    if (canvas.width!==frame.size) canvas.width = canvas.height = frame.size;
    context.putImageData(new ImageData(displayPixels(frame,getDisplay()),frame.size,frame.size),0,0);
  }

  function endAttempt(message) {
    Object.assign(job,{running:false,stopping:false});
    if (message) job.error = "Export failed: "+message;
    protectExport();
    updateSummary();
    updateEstimate();
    updateControls();
    if (dialog.open && !job.frame) drawPreview();
  }

  function workerFailed(error) {
    if (worker) {
      worker.onmessage = worker.onerror = null;
      worker.terminate();
      worker = undefined;
      timing = undefined;
    }
    endAttempt(error.message || "Could not start the export worker.");
  }

  function onMessage({data}) {
    // A final frame can enable Render again before the old Stop is acknowledged.
    if (!job?.running || data.jobId!==job.id) return;
    if (data.type === "fallback") {
      if (timing.backend!=="CPU") timing = {backend:"CPU",ms:0,samples:0};
      updateEstimate();
      updateControls();
      return;
    }
    if (data.type === "error") {
      endAttempt(data.message || "Could not render the image.");
      return;
    }
    if (data.type === "stopped") {
      if (job.stopping) endAttempt();
      return;
    }
    if (data.type !== "frame") return;
    // A CPU batch already in progress can arrive after Stop at 0 SPP. Keep
    // the previous download until the worker acknowledges that cancellation.
    if (job.stopping && !job.frame && result) return;
    const count = data.frame.samples-(job.frame?.samples ?? 0);
    if (timing.backend!==data.backend) timing = {backend:data.backend,ms:0,samples:0};
    if (count>0) {
      timing.ms += data.renderMs;
      timing.samples += count;
    }
    job.frame = data.frame;
    result = job;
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
    if (job?.running) return;
    const requested = spp.valueAsNumber;
    if (!validSampleCount(spp)) return;
    const forceCpu = getForceCpu();
    timing = {backend:forceCpu ? "CPU" : timing?.backend,ms:0,samples:0};
    job = {id:++nextJobId,settings:{...readSettings()},requested,running:true,stopping:false,started:performance.now()};
    protectExport();
    downloadError.hidden = true;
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
      worker.postMessage({type:"fresh",jobId:job.id,settings:job.settings,samples:requested,forceCpu});
    } catch (error) {
      workerFailed(error);
    }
  }

  function saveResult(render,blob,name) {
    save(blob,name);
    render.downloaded = true;
    protectExport();
  }

  function downloadFailed(render,format) {
    if (result!==render || job.running) return;
    downloadError.textContent = "Could not create the "+format+". Your render is still available. Try downloading again.";
    downloadError.hidden = false;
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
  el("exportStop").addEventListener("click",() => {
    if (!job?.running || job.stopping) return;
    job.stopping = true;
    worker.postMessage({type:"stop",jobId:job.id});
    updateControls();
  });
  spp.addEventListener("input",() => {updateEstimate(); updateControls();});
  for (const button of document.querySelectorAll("[data-export-spp]")) {
    button.addEventListener("click",() => {spp.value = button.dataset.exportSpp; updateEstimate(); updateControls();});
  }
  el("downloadPng").addEventListener("click",() => {
    if (job?.running || !result || !isRangeValid()) return;
    const render = result;
    const {frame} = render;
    const display = getDisplay();
    const view = filters[display.filter].rgb ? "rgb" : channelNames[display.channel].toLowerCase();
    const name = "pocket-pol-"+frame.samples+"spp-"+display.filter+"-"+view+".png";
    downloadError.hidden = true;
    try {
      const off = document.createElement("canvas");
      off.width = off.height = frame.size;
      off.getContext("2d").putImageData(new ImageData(displayPixels(frame,display),frame.size,frame.size),0,0);
      off.toBlob(blob => {
        if (!blob) {downloadFailed(render,"PNG"); return;}
        try {saveResult(render,blob,name);} catch {downloadFailed(render,"PNG");}
      },"image/png");
    } catch {downloadFailed(render,"PNG");}
  });
  el("downloadStokes").addEventListener("click",() => {
    if (job?.running || !result) return;
    downloadError.hidden = true;
    const render = result;
    try {
      const {bytes,metadata} = exportChannels(render.frame);
      const name = "pocket-pol-"+render.frame.samples+"spp-stokes";
      const json = new TextEncoder().encode(JSON.stringify({...metadata,data_file:name+".f32"},null,2));
      saveResult(render,zipFiles([[name+".f32",bytes],[name+".json",json]]),name+".zip");
    } catch {downloadFailed(render,"Stokes ZIP");}
  });
  updateEstimate();
  return (sceneChanged = false) => {
    if (!dialog.open) return;
    updateEstimate();
    if (sceneChanged) {updateSummary(); updateControls();}
  };
}
