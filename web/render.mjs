import {parseArgs,promisify} from "node:util";
import {execFile} from "node:child_process";
import {constants} from "node:fs";
import {access,chmod,copyFile,link,lstat,mkdir,mkdtemp,open,readlink,realpath,rename,rm,rmdir,unlink,writeFile} from "node:fs/promises";
import {basename,dirname,isAbsolute,join,sep} from "node:path";
import {deflateSync} from "node:zlib";
import {defaultScene} from "./scene.mjs?v=61";
import {exportChannels} from "./renderer.mjs?v=61";
import {defaultWorkers,renderHeadless,renderHeadlessGpu} from "./headless.mjs?v=61";
import {displayDefaults,displayPixels,filters} from "./display.mjs?v=61";
import {crc32} from "./files.mjs?v=61";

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
  // basename would strip a trailing separator and create an unreachable regular file.
  if (target.endsWith(sep) || (process.platform==="win32" && target.endsWith("/"))) {
    throw new Error("Output symlink requires a directory: "+entry+" -> "+target);
  }
  return outputPath(isAbsolute(target) ? target : parent+sep+target);
}

const suffixes = [".png",".f32",".f32.json"];

const run = promisify(execFile);
const finderTagAttribute = "com.apple.metadata:_kMDItemUserTags";

async function readFinderTags(source) {
  if (process.platform!=="darwin") return;
  if (!isAbsolute(source)) source = "."+sep+source;
  const {stdout:names} = await run("/usr/bin/xattr",[source]);
  if (!names.split("\n").includes(finderTagAttribute)) return;
  // Finder stores its tag names and colors together in a binary property list.
  const {stdout:hex} = await run("/usr/bin/xattr",["-px",finderTagAttribute,source]);
  return hex.replace(/\s/g,"");
}

async function writeFinderTags(destination,hex) {
  if (hex!==undefined) await run("/usr/bin/xattr",["-wx",finderTagAttribute,hex,destination]);
}

async function outputPlan(prefix) {
  const first = prefix+suffixes[0];
  const parent = await realpath(dirname(first));
  const name = basename(first).slice(0,-suffixes[0].length);
  const paths = await Promise.all(suffixes.map(suffix => outputPath(join(parent,name+suffix))));
  const directories = [...new Set([parent,...paths.map(path => dirname(path))])];
  const identities = await Promise.all(directories.map(async dir => [dir,await directoryId(dir)]));
  return {prefixLock:join(parent,name+".export-lock"),paths,identities};
}

// Every writer registers under a short, predictable name so even a write/search-only
// directory supports conflict checks. The filenames are compared by the destination
// filesystem inside each claim, including its native case and normalization rules.
const slotNames = Array.from({length:16},(_,i) => ".pocket-pol-writer-"+i);

async function absentOnMissing(path) {
  try {return await lstat(path);}
  catch (error) {
    if (error.code!=="ENOENT" && error.code!=="ENOTDIR") throw error;
  }
}

async function directoryId(path) {
  const info = await lstat(path,{bigint:true});
  return info.dev+":"+info.ino;
}

// Keep every cleanup independent. A failed unlink must never hide rollback instructions
// or prevent the remaining backups, locks and directory handles from being released.
async function withCleanup(work) {
  const cleanup = [];
  let failure;
  try {await work(action => cleanup.push(action));}
  catch (error) {failure = error;}
  const errors = [];
  for (const action of cleanup.reverse()) {
    try {await action();}
    catch (error) {errors.push(error.message);}
  }
  if (errors.length) {
    const detail = "Export cleanup failed: "+errors.join("\n");
    throw new Error(failure ? failure.message+"\n"+detail : detail,{cause:failure});
  }
  if (failure) throw failure;
}

// Node's rename and unlink take paths. Use short, stable directory references for
// staging, publication AND rollback, even when the original pathname gets reused.
async function anchorOutputs(plan,defer) {
  const anchors = new Map();
  let usingCwd = false;
  for (const [dir,id] of plan.identities) {
    if (await directoryId(dir)!==id) throw new Error("Output directory changed since preflight: "+dir);
    let anchor;
    if (process.platform==="darwin") {
      // macOS volume IDs address a directory by device and inode on supporting volumes.
      anchor = "/.vol/"+id.replace(":","/");
    } else if (process.platform==="linux") {
      const handle = await open(dir,constants.O_DIRECTORY|constants.O_RDONLY).catch(error => {
        if (error.code!=="EACCES") throw error;
      });
      if (handle) {
        defer(() => handle.close());
        anchor = "/proc/self/fd/"+handle.fd;
      }
    }
    // "/." follows the procfs descriptor link before the lstat identity check.
    if (anchor && await directoryId(anchor+"/.").catch(() => null)===id) {
      anchors.set(dir,anchor);
    } else if (!usingCwd) {
      // The CLI can also pin one search-only directory as its working directory.
      const cwd = process.cwd();
      process.chdir(dir);
      if (cwd!==dir) defer(() => process.chdir(cwd));
      if (await directoryId(".")!==id) throw new Error("Output directory changed: "+dir);
      anchors.set(dir,".");
      usingCwd = true;
    } else {
      anchors.set(dir,dir);
    }
  }
  const anchored = path => join(anchors.get(dirname(path)),basename(path));
  return {prefixLock:anchored(plan.prefixLock),paths:plan.paths.map(anchored)};
}

async function peerClaim(path) {
  try {return await absentOnMissing(path);}
  catch (error) {
    // A user-owned entry can occupy a slot name. Registered claims are searchable.
    if (error.code!=="EACCES" && error.code!=="EPERM") throw error;
  }
}

async function reserveSlot(parent,targets,checkInterrupt) {
  const deadline = performance.now()+2000;
  for (;;) {
    let active = false;
    for (const slot of slotNames) {
      // A legitimate output can use a coordination name; select another free slot.
      if (await absentOnMissing(join(targets,slot))) continue;
      const dir = join(parent,slot);
      try {await mkdir(dir); return dir;}
      catch (error) {
        if (error.code!=="EEXIST") throw error;
        if (await peerClaim(join(dir,"claims"))) active = true;
      }
    }
    if (!active || performance.now()>=deadline) throw new Error("No free output claim directory in "+parent);
    await new Promise(resolve => setTimeout(resolve,10));
    checkInterrupt();
  }
}

async function withOutputFiles(plan,outputs) {
  const claims = [];
  let interrupted;
  const interrupt = signal => {
    process.exitCode = signal==="SIGINT" ? 130 : 143;
    interrupted = new Error("Export interrupted by "+signal);
  };
  const checkInterrupt = () => {if (interrupted) throw interrupted;};
  await withCleanup(async defer => {
    process.on("SIGINT",interrupt);
    process.on("SIGTERM",interrupt);
    defer(() => {
      process.off("SIGINT",interrupt);
      process.off("SIGTERM",interrupt);
    });
    const {prefixLock,paths} = await anchorOutputs(plan,defer);
    try {
      await mkdir(prefixLock);
      const prefixId = await directoryId(prefixLock);
      defer(async () => {
        if (await directoryId(prefixLock)===prefixId) await rmdir(prefixLock);
      });
    } catch (error) {
      if (error.code==="EEXIST") throw new Error("Output prefix is locked: "+plan.prefixLock);
      // This compatibility lock can exceed NAME_MAX even when all three output names fit.
      if (error.code!=="ENAMETOOLONG") throw error;
    }
    const groups = new Map();
    for (const [index,path] of paths.entries()) {
      const original = dirname(plan.paths[index]);
      if (!groups.has(original)) groups.set(original,{parent:dirname(path),names:[]});
      groups.get(original).names.push(basename(path));
    }
    // Sort by canonical names because descriptor numbers differ between writers.
    for (const original of [...groups.keys()].sort()) {
      checkInterrupt();
      const {parent,names} = groups.get(original);
      // Include room for the longest final slot name and "/claims" before registering.
      // Otherwise a rename can create a path too long for recursive removal.
      const temp = await mkdtemp(join(parent,".pocket-pol-claim-set-"));
      const claim = {temp,parent,names,original};
      claims.push(claim);
      defer(async () => {
        if (claim.temp) await rm(claim.temp,{recursive:true,force:true});
      });
      for (const name of names) {
        try {await mkdir(join(temp,name));}
        catch (error) {
          if (error.code==="EEXIST") throw new Error("Two outputs share a destination: "+join(original,name));
          throw error;
        }
      }
      claim.dir = await reserveSlot(parent,temp,checkInterrupt);
      claim.id = await directoryId(claim.dir);
      defer(async () => {
        if (await directoryId(claim.dir)===claim.id) await rm(claim.dir,{recursive:true,force:true});
      });
      await chmod(claim.dir,0o711);
      await chmod(temp,0o711);
      await rename(temp,join(claim.dir,"claims"));
      claim.temp = undefined;
    }
    // Register all names before checking peers. A later writer must see this claim
    // until the replacement set is complete or its rollback has finished.
    for (const claim of claims) {
      for (const slot of slotNames) {
        const dir = join(claim.parent,slot);
        if (dir===claim.dir) continue;
        for (const name of claim.names) {
          if (await peerClaim(join(dir,"claims",name))) throw new Error("Output destination is locked: "+join(claim.original,name));
        }
      }
    }
    const files = [];
    for (const [index,path] of paths.entries()) {
      // A destination resolved at preflight must not become a new symlink during rendering.
      const previous = await absentOnMissing(path);
      if (previous && !previous.isFile()) throw new Error("Output is not a regular file: "+plan.paths[index]);
      const file = {path,previous,original:plan.paths[index]};
      if (previous) {
        await access(path,constants.W_OK);
        file.finderTags = await readFinderTags(path);
      }
      files.push(file);
    }
    checkInterrupt();
    if (outputs) await writeOutputs(files,outputs,checkInterrupt,defer);
  });
  checkInterrupt();
}

async function recoveryDirectory(file) {
  // Prefer a familiar path, but never point at a replacement directory. Resolve
  // descriptor paths while their handles are still open.
  const original = join(dirname(file.original),basename(file.dir));
  try {
    if (await directoryId(original)===await directoryId(file.dir)) return original;
  } catch {
    // The original parent may have moved.
  }
  return realpath(file.dir).catch(() => file.dir);
}

async function writeOutputs(files,outputs,checkInterrupt,defer) {
  try {
    for (const [i,file] of files.entries()) {
      checkInterrupt();
      // Stage beside each destination so renames stay on the same filesystem, including symlink targets.
      file.dir = await mkdtemp(join(dirname(file.path),".pocket-pol-"));
      defer(async () => {
        if (!file.keepBackup) await rm(file.dir,{recursive:true,force:true});
      });
      file.staged = join(file.dir,"new");
      file.backup = join(file.dir,"previous");
      await writeFile(file.staged,outputs[i]);
      if (file.previous) {
        await writeFinderTags(file.staged,file.finderTags);
        await chmod(file.staged,file.previous.mode & 0o777);
        // Keep the old file in place until its replacement is ready, including on volumes without hard links.
        try {await link(file.path,file.backup);}
        catch {
          await copyFile(file.path,file.backup,constants.COPYFILE_FICLONE);
          await writeFinderTags(file.backup,file.finderTags);
        }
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
        const recovery = await recoveryDirectory(file);
        failures.push(restoreError.message+" (output: "+file.original+", recovery directory: "+recovery+")");
      }
    }
    if (failures.length) throw new Error(error.message+"\nRollback failed: "+failures.join("\n"));
    throw error;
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
  const plan = await outputPlan(values.out);
  await withOutputFiles(plan);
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
  await withOutputFiles(plan,outputs);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode ??= 1;
});
