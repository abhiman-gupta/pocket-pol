import {parseArgs} from "node:util";
import {constants} from "node:fs";
import {access,chmod,copyFile,link,lstat,mkdir,mkdtemp,readdir,readlink,realpath,rename,rm,rmdir,stat,unlink,writeFile} from "node:fs/promises";
import {basename,dirname,isAbsolute,join,sep} from "node:path";
import {deflateSync} from "node:zlib";
import {defaultScene} from "./scene.mjs?v=59";
import {exportChannels} from "./renderer.mjs?v=59";
import {defaultWorkers,renderHeadless,renderHeadlessGpu} from "./headless.mjs?v=59";
import {displayDefaults,displayPixels,filters} from "./display.mjs?v=59";
import {crc32} from "./files.mjs?v=59";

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
  // Resolve the parent through the filesystem before joining its final name. A symlink
  // followed by ".." can lead somewhere different from a lexical path normalization.
  const parent = await realpath(dirname(path));
  const entry = join(parent,basename(path));
  try {
    return await realpath(entry);
  } catch (error) {
    if (error.code!=="ENOENT") throw error;
  }
  let target;
  try {
    target = await readlink(entry);
  } catch (error) {
    if (error.code==="ENOENT") return entry;
    throw error;
  }
  return outputPath(isAbsolute(target) ? target : parent+sep+target);
}

const suffixes = [".png",".f32",".f32.json"];

async function withOutputFiles(prefix,publish) {
  const prefixLock = prefix+".export-lock";
  const claims = new Map();
  const locks = [];
  let prefixLocked = false;
  let interrupted;
  const interrupt = signal => {
    process.exitCode = signal==="SIGINT" ? 130 : 143;
    interrupted = new Error("Export interrupted by "+signal);
  };
  const checkInterrupt = () => {if (interrupted) throw interrupted;};
  process.on("SIGINT",interrupt);
  process.on("SIGTERM",interrupt);
  try {
    try {
      await mkdir(prefixLock);
      prefixLocked = true;
    } catch (error) {
      if (error.code==="EEXIST") throw new Error("Output prefix is locked: "+prefixLock);
      throw error;
    }
    const files = [];
    for (const suffix of suffixes) {
      checkInterrupt();
      const path = await outputPath(prefix+suffix);
      await access(dirname(path),constants.W_OK|constants.X_OK);
      const parent = dirname(path);
      let claim = claims.get(parent);
      if (!claim) {
        const dir = await mkdtemp(join(parent,".pocket-pol-claim-"));
        claim = {dir,names:[]};
        claims.set(parent,claim);
        await mkdir(join(dir,"targets"));
      }
      // The filesystem compares complete filenames, including names not created yet.
      const name = basename(path);
      try {await mkdir(join(claim.dir,"targets",name));}
      catch (error) {
        if (error.code==="EEXIST") throw new Error("Two outputs share a destination: "+path);
        throw error;
      }
      claim.names.push(name);
      // The adjacent lock lets ordinary exports avoid listing the output directory.
      // A long basename or an occupied sidecar uses the native-name claims instead.
      const lock = path+".pocket-pol-lock";
      try {await mkdir(lock); locks.push(lock);}
      catch (error) {
        if (error.code!=="ENAMETOOLONG" && error.code!=="EEXIST") throw error;
        claim.scan = true;
      }
      files.push({path});
    }
    // Keep the slow path visible for its entire transaction, including to an alias
    // whose shorter spelling fits in an adjacent lock name. Never remove an unowned lock.
    for (const [parent,claim] of claims) {
      claim.scanLock = join(parent,".pocket-pol-scan-lock");
      if (!claim.scan) continue;
      try {await mkdir(claim.scanLock); locks.push(claim.scanLock);}
      catch (error) {
        if (error.code==="EEXIST") throw new Error("Output directory has an active scan lock: "+claim.scanLock);
        throw error;
      }
    }
    // Register every destination before checking other writers. If a peer starts
    // after our check, its check sees our claims until publication or rollback finishes.
    for (const [parent,claim] of claims) {
      if (!claim.scan) {
        const slowWriter = await lstat(claim.scanLock).catch(error => {
          if (error.code!=="ENOENT") throw error;
        });
        if (!slowWriter) continue;
      }
      const entries = await readdir(parent,{withFileTypes:true});
      for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.startsWith(".pocket-pol-claim-") || entry.name===basename(claim.dir)) continue;
        for (const name of claim.names) {
          const other = await lstat(join(parent,entry.name,"targets",name)).catch(error => {
            if (error.code!=="ENOENT" && error.code!=="ENOTDIR") throw error;
          });
          if (other) throw new Error("Output destination is locked: "+join(parent,name));
        }
      }
    }
    // Snapshot previous files only after excluding competing writers.
    for (const file of files) {
      file.previous = await stat(file.path).catch(error => {
        if (error.code!=="ENOENT") throw error;
      });
      if (file.previous && !file.previous.isFile()) throw new Error("Output is not a regular file: "+file.path);
      if (file.previous) await access(file.path,constants.W_OK);
    }
    checkInterrupt();
    if (publish) await publish(files,checkInterrupt);
  } finally {
    try {
      for (const claim of claims.values()) await rm(claim.dir,{recursive:true,force:true});
      for (const lock of locks.reverse()) await rmdir(lock);
    } finally {
      try {if (prefixLocked) await rmdir(prefixLock);}
      finally {
        process.off("SIGINT",interrupt);
        process.off("SIGTERM",interrupt);
      }
    }
  }
  checkInterrupt();
}

async function writeOutputs(files,outputs,checkInterrupt) {
  try {
    for (const [i,file] of files.entries()) {
      checkInterrupt();
      // Stage beside each destination so renames stay on the same filesystem, including symlink targets.
      file.dir = await mkdtemp(join(dirname(file.path),".pocket-pol-"));
      file.staged = join(file.dir,"new");
      file.backup = join(file.dir,"previous");
      await writeFile(file.staged,outputs[i]);
      if (file.previous) {
        await chmod(file.staged,file.previous.mode & 0o777);
        // Keep the old file in place until its replacement is ready, including on volumes without hard links.
        try {await link(file.path,file.backup);}
        catch {await copyFile(file.path,file.backup,constants.COPYFILE_FICLONE);}
      }
    }
    for (const file of files) {
      checkInterrupt();
      await rename(file.staged,file.path);
      file.installed = true;
    }
    checkInterrupt();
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
    for (const file of files) if (file.dir && !file.keepBackup) await rm(file.dir,{recursive:true,force:true});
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
  await withOutputFiles(values.out);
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
  const outputs = [png,new Uint8Array(bytes),JSON.stringify(metadata,null,2)+"\n"];
  await withOutputFiles(values.out,(files,checkInterrupt) => writeOutputs(files,outputs,checkInterrupt));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode ??= 1;
});
