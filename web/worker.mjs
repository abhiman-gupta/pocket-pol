import {Estimate} from "./renderer.mjs?v=58";
import {openGpu} from "./gpu.mjs?v=58";

let gpu;
let fallbackReason;
let estimate;
let lastGpuFrame;
let target = 0;
let timer;
let inFlight = false;
let stopping = false;
let batchSize = 1;

function getGpu() {
  gpu ??= openGpu({onUnavailable:message => {fallbackReason = message;}});
  return gpu;
}

function gpuFailed(error) {
  fallbackReason = error.message;
  const failed = gpu;
  gpu = Promise.resolve(null);
  void failed?.then(renderer => renderer?.dispose(),() => {});
  postMessage({type:"fallback",message:fallbackReason});
}

function releaseEstimate() {
  estimate?.dispose?.();
  estimate = lastGpuFrame = undefined;
  target = 0;
}

function finishStop() {
  releaseEstimate();
  stopping = false;
  postMessage({type:"stopped"});
}

function schedule() {
  timer = setTimeout(nextBatch,0);
}

async function nextBatch() {
  timer = undefined;
  inFlight = true;
  try {
    const started = performance.now();
    let count = Math.min(Math.max(0,target-estimate.samples),batchSize);
    let frame;
    if (estimate.backend === "WebGPU") {
      try {
        frame = !count && lastGpuFrame ? lastGpuFrame : await estimate.addSamples(count);
      } catch (error) {
        gpuFailed(error);
        // GPU batches can be 64 samples; one CPU sample at 256 × 256 takes ~0.3 s, so restart small.
        count = Math.min(count,1);
        const cpu = new Estimate(estimate.settings);
        if (lastGpuFrame) {
          const {pixels,samples,batches} = lastGpuFrame;
          cpu.samples = samples;
          cpu.batches = batches.slice();
          for (let i=0; i<pixels.length; i++) cpu.sum[i] = pixels[i]*samples;
        }
        estimate.dispose();
        estimate = cpu;
        lastGpuFrame = undefined;
      }
    }
    if (!frame) {
      if (count) estimate.addSamples(count);
      frame = estimate.frame();
    }
    const backend = estimate.backend ?? "CPU";
    const remaining = Math.max(0,target-frame.samples);
    if (backend==="WebGPU" && remaining && !stopping) lastGpuFrame = {...frame,pixels:frame.pixels.slice()};
    const renderMs = performance.now()-started;
    // Keep the first image quick and bound Stop latency on slower GPUs.
    batchSize = Math.min(backend==="WebGPU" ? 64 : 8,Math.max(1,Math.floor(count*85/renderMs)));
    postMessage({type:"frame",frame,renderMs,remaining,backend,sentAt:performance.timeOrigin+performance.now()},[frame.pixels.buffer]);
  } catch (error) {
    target = 0;
    postMessage({type:"error",message:error.message});
  } finally {
    inFlight = false;
    if (stopping) finishStop();
    else if (estimate.samples<target) schedule();
    else releaseEstimate();
  }
}

async function renderFilm({type,settings,samples,seed,forceCpu}) {
  let gpuEstimate;
  if (!forceCpu) {
    try {
      gpuEstimate = await (await getGpu())?.newEstimate(settings,seed);
      if (gpuEstimate) {
        let frame;
        while (gpuEstimate.samples < samples) {
          const count = Math.min(32,samples-gpuEstimate.samples);
          frame = await gpuEstimate.addSamples(count,{readFilm:gpuEstimate.samples+count===samples});
        }
        return frame;
      }
    } catch (error) {
      gpuFailed(error);
    } finally {
      gpuEstimate?.dispose();
    }
  }
  const cpuSettings = type==="preview" ? {...settings,size:Math.min(settings.size,64)} : settings;
  const cpuEstimate = new Estimate(cpuSettings,seed);
  cpuEstimate.addSamples(samples);
  return cpuEstimate.frame();
}

self.onmessage = async ({data}) => {
  if (data.type === "preview") {
    try {
      const frame = await renderFilm(data);
      postMessage({type:"preview",frame},[frame.pixels.buffer]);
    } catch {
      postMessage({type:"preview"});
    }
    return;
  }
  if (data.type === "stop") {
    clearTimeout(timer);
    stopping = true;
    if (!inFlight) finishStop();
    return;
  }
  if (data.type === "cap") {
    target = Math.min(target,data.samples);
    return;
  }
  if (data.type !== "fresh") return;
  inFlight = true;
  releaseEstimate();
  target = data.samples;
  if (!data.forceCpu) {
    try {
      estimate = await (await getGpu())?.newEstimate(data.settings);
      if (!estimate) postMessage({type:"fallback",message:fallbackReason});
    } catch (error) {
      gpuFailed(error);
    }
  }
  inFlight = false;
  if (stopping) {finishStop(); return;}
  try {
    estimate ??= new Estimate(data.settings);
    batchSize = 1;
    schedule();
  } catch (error) {
    releaseEstimate();
    postMessage({type:"error",message:error.message});
  }
};
