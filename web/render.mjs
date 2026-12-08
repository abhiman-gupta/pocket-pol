import {parseArgs} from "node:util";
import {constants} from "node:fs";
import {access,chmod,copyFile,link,mkdir,mkdtemp,readlink,realpath,rename,rm,rmdir,stat,unlink,writeFile} from "node:fs/promises";
import {dirname,join,resolve} from "node:path";
import {deflateSync} from "node:zlib";
import {defaultScene} from "./scene.mjs?v=58";
import {exportChannels} from "./renderer.mjs?v=58";
import {defaultWorkers,renderHeadless,renderHeadlessGpu} from "./headless.mjs?v=58";
import {displayDefaults,displayPixels,filters} from "./display.mjs?v=58";
import {crc32} from "./files.mjs?v=58";

const usage = `Usage: node render.mjs --scene cornell --spp 256 --out cornell
Options:
  --size 128|256|512                  Default: 512
  --channels rgb|mono                 Default: rgb
  --spp positive integer              Default: 256
  --seed uint32                       Default: 0
  --backend auto|cpu|webgpu           Default: auto
  --workers 1–32                      Default: up to 8 CPU threads
  --filter ${Object.keys(filters).join("|")}
  --channel red|green|blue             Scalar display channel
  --exposure EV --analyzer degrees    Display controls
Writes <out>.png, <out>.f32 and <out>.f32.json.`;

function int(value,name,min,max) {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed<min || parsed>max) {
    throw new Error("--"+name+" must be an integer from "+min+" to "+max);
  }
  return parsed;
}

function number(value,name,min,max) {
  const parsed = Number(value);
  if (value.trim()==="" || !Number.isFinite(parsed) || parsed<min || parsed>max) {
    throw new Error("--"+name+" must be a number from "+min+" to "+max);
  }
  return parsed;
}

function pngChunk(name,data) {
  const type = Buffer.from(name);
  const chunk = Buffer.alloc(data.length+12);
  chunk.writeUInt32BE(data.length);
  type.copy(chunk,4);
  data.copy(chunk,8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4,-4)),chunk.length-4);
  return chunk;
}

function encodePng(size,pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size,4);
  header[8] = 8;
  header[9] = 6;
  const stride = size*4+1;
  const scanlines = Buffer.alloc(size*stride);
  for (let row=0; row<size; row++) {
    scanlines.set(pixels.subarray(row*size*4,(row+1)*size*4),row*stride+1);
  }
  return Buffer.concat([
    Buffer.from([137,80,78,71,13,10,26,10]),
    pngChunk("IHDR",header),pngChunk("sRGB",Buffer.from([0])),
    pngChunk("IDAT",deflateSync(scanlines)),pngChunk("IEND",Buffer.alloc(0)),
  ]);
}

async function outputPath(path) {
  try {
    return await realpath(path);
  } catch (error) {
    if (error.code!=="ENOENT") throw error;
  }
  // Preserve a symlink even if this export is creating its target for the first time.
  let target;
  try {
    target = await readlink(path);
  } catch (error) {
    if (error.code==="ENOENT") return path;
    throw error;
  }
  return outputPath(resolve(dirname(path),target));
}

async function writeOutputs(prefix,outputs) {
  const lock = prefix+".export-lock";
  try {
    await mkdir(lock);
  } catch (error) {
    if (error.code==="EEXIST") throw new Error("Output prefix is locked: "+lock);
    throw error;
  }
  const files = [];
  // Let an ordinary terminal interrupt reach the rollback and lock cleanup paths.
  let interrupted;
  const interrupt = signal => {
    process.exitCode = signal==="SIGINT" ? 130 : 143;
    interrupted = new Error("Export interrupted by "+signal);
  };
  process.on("SIGINT",interrupt);
  process.on("SIGTERM",interrupt);
  try {
    for (const [suffix,data] of outputs) {
      const path = await outputPath(resolve(prefix+suffix));
      if (files.some(file => file.path===path)) throw new Error("Two outputs share a destination: "+path);
      const previous = await stat(path).catch(error => {
        if (error.code!=="ENOENT") throw error;
      });
      if (previous) {
        if (!previous.isFile()) throw new Error("Output is not a regular file: "+path);
        await access(path,constants.W_OK);
      }
      // Stage beside each destination so renames stay on the same filesystem, including symlink targets.
      const dir = await mkdtemp(join(dirname(path),".pocket-pol-"));
      const file = {path,dir,previous,staged:join(dir,"new"),backup:join(dir,"previous")};
      files.push(file);
      await writeFile(file.staged,data);
      if (previous) {
        await chmod(file.staged,previous.mode & 0o777);
        // Keep the old file in place until its replacement is ready, including on volumes without hard links.
        try {await link(path,file.backup);}
        catch {await copyFile(path,file.backup,constants.COPYFILE_FICLONE);}
      }
    }
    for (const file of files) {
      if (interrupted) throw interrupted;
      await rename(file.staged,file.path);
      file.installed = true;
    }
    if (interrupted) throw interrupted;
  } catch (error) {
    const failures = [];
    for (const file of files.reverse()) {
      if (!file.installed) continue;
      try {
        if (file.previous) await rename(file.backup,file.path);
        else await unlink(file.path);
      } catch (restoreError) {
        file.keepBackup = true;
        failures.push(restoreError.message+" (recovery directory: "+file.dir+")");
      }
    }
    if (failures.length) throw new Error(error.message+"\nRollback failed: "+failures.join("\n"));
    throw error;
  } finally {
    try {
      for (const file of files) if (!file.keepBackup) await rm(file.dir,{recursive:true,force:true});
    } finally {
      try {await rmdir(lock);}
      finally {
        process.off("SIGINT",interrupt);
        process.off("SIGTERM",interrupt);
      }
    }
  }
}

async function main() {
  const {values} = parseArgs({options:{
    help:{type:"boolean",short:"h"},
    scene:{type:"string",default:"cornell"},
    size:{type:"string",default:"512"},
    channels:{type:"string",default:"rgb"},
    spp:{type:"string",default:"256"},
    seed:{type:"string",default:"0"},
    out:{type:"string",default:"pocket-pol-cornell"},
    backend:{type:"string",default:"auto"},
    workers:{type:"string"},
    filter:{type:"string"},
    channel:{type:"string",default:"red"},
    exposure:{type:"string",default:"0"},
    analyzer:{type:"string",default:"0"},
  }});
  if (values.help) {console.log(usage); return;}
  if (values.scene!=="cornell") throw new Error("Only the cornell preset is available");
  if (!["128","256","512"].includes(values.size)) throw new Error("--size must be 128, 256, or 512");
  if (!["rgb","mono"].includes(values.channels)) throw new Error("--channels must be rgb or mono");
  const filter = values.filter ?? (values.channels==="rgb" ? "rgbIntensity" : "intensity");
  if (!Object.hasOwn(filters,filter) || (filters[filter].rgb && values.channels==="mono")) throw new Error("Filter is unavailable for these channels");
  const channel = ["red","green","blue"].indexOf(values.channel);
  if (channel<0) throw new Error("--channel must be red, green or blue");
  if (!values.out.trim()) throw new Error("--out requires a file prefix");
  if (!["auto","cpu","webgpu"].includes(values.backend)) throw new Error("--backend must be auto, cpu, or webgpu");
  const display = {...displayDefaults(filter),channel,exposure:number(values.exposure,"exposure",-8,8),
    angle:number(values.analyzer,"analyzer",-90,90)};
  const target = int(values.spp,"spp",1,0xffffffff);
  const seed = int(values.seed,"seed",0,0xffffffff);
  const workers = values.workers === undefined ? defaultWorkers : int(values.workers,"workers",1,32);
  const settings = {...defaultScene,size:Number(values.size),channels:values.channels};
  const onProgress = samples => console.error(samples+" / "+target+" SPP");
  let frame;
  if (values.backend !== "cpu") {
    try {
      frame = await renderHeadlessGpu(settings,seed,target,onProgress);
    } catch (error) {
      if (values.backend === "webgpu") throw error;
      console.error("WebGPU unavailable. Using CPU workers.",error.message);
    }
    if (!frame && values.backend === "webgpu") throw new Error("Install the optional webgpu package to use --backend webgpu");
  }
  frame ??= await renderHeadless(settings,seed,target,workers,onProgress);
  const {bytes,metadata} = exportChannels(frame);
  const png = encodePng(frame.size,displayPixels(frame,display));
  await writeOutputs(values.out,[
    [".png",png],
    [".f32",new Uint8Array(bytes)],
    [".f32.json",JSON.stringify(metadata,null,2)+"\n"],
  ]);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode ??= 1;
});
