import assert from "node:assert/strict";
import {execFile,fork} from "node:child_process";
import {once} from "node:events";
import {chmod,mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,symlink,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../web/render.mjs",import.meta.url));
const suffixes = [".png",".f32",".f32.json"];

const cliArgs = (prefix,seed=0) => ["--backend","cpu","--size","128","--workers","1","--spp","1",
  "--out",prefix,"--seed",String(seed)];
const renderAt = (prefix,seed,nodeArgs=[]) => run(process.execPath,[...nodeArgs,cli,...cliArgs(prefix,seed)]);

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(),"pocket-pol-output-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  return dir;
}

async function fixture(t) {
  const dir = await tempDir(t);
  const prefix = join(dir,"cornell");
  const render = (seed,nodeArgs) => renderAt(prefix,seed,nodeArgs);
  const snapshot = () => Promise.all(suffixes.map(suffix => readFile(prefix+suffix)));
  await render(0);
  return {dir,prefix,render,snapshot};
}

test("a read-only film preserves the complete previous export",{
  skip:process.getuid?.()===0 && "root can write read-only files",
},async t => {
  const {dir,prefix,render,snapshot} = await fixture(t);
  const before = await snapshot();
  await chmod(prefix+".f32",0o444);
  try {
    await assert.rejects(render(123),error => {
      assert.match(error.stderr,/EACCES|EPERM/);
      assert.doesNotMatch(error.stderr,/SPP/);
      return true;
    });
    assert.deepEqual(await snapshot(),before);
    assert.deepEqual((await readdir(dir)).sort(),suffixes.map(suffix => "cornell"+suffix).sort());
  } finally {
    await chmod(prefix+".f32",0o644);
  }
});

test("parent aliases to the same missing destination are rejected before rendering",async t => {
  const dir = await tempDir(t);
  await mkdir(join(dir,"real"));
  await symlink("real",join(dir,"alias"),"dir");
  const prefix = join(dir,"render");
  await symlink("real/film",prefix+".png");
  await symlink("alias/film",prefix+".f32");
  await assert.rejects(renderAt(prefix),error => {
    assert.match(error.stderr,/share a destination/);
    assert.doesNotMatch(error.stderr,/SPP/);
    return true;
  });
  assert.deepEqual(await readdir(join(dir,"real")),[]);
});

test("case-equivalent missing filenames collide on a case-insensitive filesystem",async t => {
  const dir = await tempDir(t);
  await writeFile(join(dir,"probe"),"probe");
  if (!await readFile(join(dir,"PROBE")).then(() => true,() => false)) {
    t.skip("case-sensitive filesystem"); return;
  }
  const prefix = join(dir,"render");
  await symlink("MyFilm",prefix+".png");
  await symlink("myfilm",prefix+".f32");
  await assert.rejects(renderAt(prefix),/share a destination/);
  await assert.rejects(readFile(join(dir,"MyFilm")),{code:"ENOENT"});
});

test("dot-dot follows directory symlinks in prefixes and dangling output targets",async t => {
  const dir = await tempDir(t);
  const target = join(dir,"real");
  await mkdir(join(target,"inner"),{recursive:true});
  await symlink("real/inner",join(dir,"via"),"dir");
  await symlink("../via/../image",join(target,"render.png"));
  await renderAt(dir+"/via/../render");
  assert.equal((await readFile(join(target,"image"))).subarray(0,8).toString("hex"),"89504e470d0a1a0a");
  assert.equal(JSON.parse(await readFile(join(target,"render.f32.json"))).sample_count,1);
  assert.deepEqual((await readdir(dir)).sort(),["real","via"]);
});

test("missing parents and existing locks fail before tracing",async t => {
  const dir = await tempDir(t);
  const prefix = join(dir,"render");
  await mkdir(prefix+".export-lock");
  for (const [path,reason] of [[join(dir,"missing","render"),/ENOENT/],[prefix,/locked/]]) {
    await assert.rejects(renderAt(path),error => {
      assert.match(error.stderr,reason);
      assert.doesNotMatch(error.stderr,/SPP/);
      return true;
    });
  }
});

test("an existing user directory and occupied lock sidecar survive publication",async t => {
  const dir = await tempDir(t);
  const prefix = join(dir,"render");
  await mkdir(join(dir,".pocket-pol-locks"));
  await writeFile(prefix+".png.pocket-pol-lock","existing user file");
  await renderAt(prefix);
  assert.deepEqual(await readdir(join(dir,".pocket-pol-locks")),[]);
  assert.equal(await readFile(prefix+".png.pocket-pol-lock","utf8"),"existing user file");
});

test("full-length symlink destinations and a file named .pocket-pol-locks are valid outputs",async t => {
  const dir = await tempDir(t);
  const prefix = join(dir,"render");
  const long = "x".repeat(255);
  await symlink(long,prefix+".png");
  await symlink(".pocket-pol-locks",prefix+".f32");
  await renderAt(prefix);
  assert.equal((await readFile(join(dir,long))).subarray(0,8).toString("hex"),"89504e470d0a1a0a");
  assert.equal((await readFile(join(dir,".pocket-pol-locks"))).length,128*128*15*4);
});

async function duringPublication(prefix,callback) {
  const pause = `
    import fs from "node:fs/promises";
    import {syncBuiltinESMExports} from "node:module";
    import {basename} from "node:path";
    const rename = fs.rename;
    let paused = false;
    fs.rename = async (from,to) => {
      await rename(from,to);
      if (!paused && basename(from)==="new") {
        paused = true;
        const proceed = new Promise(resolve => process.once("message",resolve));
        process.send("published PNG");
        await proceed;
      }
    };
    syncBuiltinESMExports();
  `;
  const writer = fork(cli,cliArgs(prefix,123),{silent:true,execArgv:["--import","data:text/javascript,"+encodeURIComponent(pause)]});
  const exited = once(writer,"exit");
  try {
    await Promise.race([once(writer,"message"),exited.then(() => {throw new Error("Writer exited before publishing");})]);
    await callback();
  } finally {
    if (writer.connected) writer.send("continue");
    const [code] = await exited;
    assert.equal(code,0);
  }
}

test("overlapping destinations lock across prefixes while disjoint exports can publish",{
  timeout:15000,
},async t => {
  const {dir,prefix} = await fixture(t);
  const alias = join(dir,"other");
  await symlink("cornell.f32",alias+".f32");
  await duringPublication(prefix,async () => {
    await assert.rejects(renderAt(alias),error => {
      assert.match(error.stderr,/locked/);
      assert.doesNotMatch(error.stderr,/SPP/);
      return true;
    });
    await renderAt(join(dir,"independent"));
  });
  assert.equal(JSON.parse(await readFile(prefix+".f32.json")).seed,123);
  await assert.rejects(readFile(alias+".png"),{code:"ENOENT"});
});

test("a 246-character output prefix can create its 255-character metadata name",async t => {
  const dir = await tempDir(t);
  const prefix = join(dir,"x".repeat(246));
  await renderAt(prefix);
  assert.equal(JSON.parse(await readFile(prefix+".f32.json")).sample_count,1);
  assert.equal((await readdir(dir)).length,3);
});

test("a trailing slash keeps the empty filename prefix in the requested directory",async t => {
  const root = await tempDir(t);
  const dir = join(root,"results");
  await mkdir(dir);
  await renderAt(dir+"/");
  assert.deepEqual((await readdir(dir)).sort(),suffixes.slice().sort());
  assert.deepEqual(await readdir(root),["results"]);
});

test("a dangling symlink to a directory cannot be published as a regular file",async t => {
  const dir = await tempDir(t);
  const prefix = join(dir,"render");
  await symlink("nested",prefix+".png");
  await symlink("missing/",join(dir,"nested"));
  await assert.rejects(renderAt(prefix),error => {
    assert.match(error.stderr,/requires a directory/);
    assert.doesNotMatch(error.stderr,/SPP/);
    return true;
  });
  assert.deepEqual((await readdir(dir)).sort(),["nested","render.png"]);
});

test("deep macOS output paths leave no writer slots behind",{
  skip:process.platform!=="darwin",
},async t => {
  let dir = await realpath(await tempDir(t));
  // The final filename fits in PATH_MAX, while a nested claim would exceed it.
  while (Buffer.byteLength(dir)<700) dir = join(dir,"d".repeat(180));
  dir = join(dir,"d".repeat(923-Buffer.byteLength(dir)));
  await mkdir(dir,{recursive:true});
  const name = "n".repeat(62);
  for (const seed of [1,2]) {
    await renderAt(join(dir,name),seed);
    assert.deepEqual((await readdir(dir)).sort(),suffixes.map(suffix => name+suffix).sort());
  }
});

test("unrelated protected directories in the publication namespace are left alone",{
  skip:process.platform==="win32" || process.getuid?.()===0,
},async t => {
  const dir = await tempDir(t);
  const protectedDir = join(dir,".pocket-pol-writer-0");
  await mkdir(protectedDir);
  await writeFile(join(protectedDir,"keep"),"user data");
  await chmod(protectedDir,0);
  try {
    await renderAt(join(dir,"render"));
  } finally {
    await chmod(protectedDir,0o700);
  }
  assert.equal(await readFile(join(protectedDir,"keep"),"utf8"),"user data");
});

test("exhausted stale publication slots return an error without rendering or deleting them",{
  timeout:10000,
},async t => {
  const dir = await tempDir(t);
  for (let i=0; i<16; i++) await mkdir(join(dir,".pocket-pol-writer-"+i,"claims"),{recursive:true});
  await assert.rejects(renderAt(join(dir,"render")),error => {
    assert.match(error.stderr,/No free output claim/);
    assert.doesNotMatch(error.stderr,/SPP/);
    return true;
  });
  assert.equal((await readdir(dir)).length,16);
});

async function rotatingDirectory(t) {
  const dir = await tempDir(t);
  const first = join(dir,"first"),second = join(dir,"second");
  const current = join(dir,"current"),next = join(dir,"next");
  await mkdir(first);
  await mkdir(second);
  await symlink(first,current,"dir");
  await symlink(second,next,"dir");
  return {first,second,current,next,prefix:join(current,"render")};
}

test("rotating the output directory symlink during tracing preserves the original destination",async t => {
  const {first,second,current,next,prefix} = await rotatingDirectory(t);
  await writeFile(join(second,"render.png"),"other run");
  const rotate = `
    import {renameSync} from "node:fs";
    const log = console.error;
    console.error = (...args) => {
      if (String(args[0]).endsWith(" SPP")) renameSync(${JSON.stringify(next)},${JSON.stringify(current)});
      log(...args);
    };
  `;
  await renderAt(prefix,12,["--import","data:text/javascript,"+encodeURIComponent(rotate)]);
  assert.equal(JSON.parse(await readFile(join(first,"render.f32.json"))).seed,12);
  assert.equal(await readFile(join(second,"render.png"),"utf8"),"other run");
  assert.deepEqual(await readdir(second),["render.png"]);
});

test("rotating the directory during publication leaves a different writer's prefix lock alone",{
  timeout:15000,
},async t => {
  const {first,second,current,next,prefix} = await rotatingDirectory(t);
  await mkdir(join(second,"render.export-lock"));
  await duringPublication(prefix,() => rename(next,current));
  assert.deepEqual(await readdir(second),["render.export-lock"]);
  assert.deepEqual((await readdir(first)).sort(),suffixes.map(suffix => "render"+suffix).sort());
});

test("moving the real parent after the PNG preserves one complete set and releases its locks",{
  timeout:15000,
},async t => {
  const root = await tempDir(t);
  const original = join(root,"current"),moved = join(root,"moved");
  await mkdir(original);
  const prefix = join(original,"render"),reference = join(root,"reference");
  await renderAt(prefix,0);
  await renderAt(reference,123);
  await duringPublication(prefix,async () => {
    await rename(original,moved);
    await mkdir(original);
    await writeFile(prefix+".f32","unrelated");
    await mkdir(prefix+".export-lock");
    await assert.rejects(renderAt(join(moved,"render")),/locked/);
  });
  for (const suffix of suffixes) {
    assert.deepEqual(await readFile(join(moved,"render"+suffix)),await readFile(reference+suffix));
  }
  assert.deepEqual((await readdir(moved)).sort(),suffixes.map(suffix => "render"+suffix).sort());
  assert.deepEqual((await readdir(original)).sort(),["render.export-lock","render.f32"]);
  assert.equal(await readFile(prefix+".f32","utf8"),"unrelated");
});

test("a separate symlink target directory stays pinned even when moved outside its parent",{
  skip:!["darwin","linux"].includes(process.platform),timeout:15000,
},async t => {
  const dir = await tempDir(t);
  const other = await tempDir(t);
  const prefix = join(dir,"render");
  const target = join(dir,"channels"),moved = join(other,"moved");
  await mkdir(target);
  for (const suffix of [".f32",".f32.json"]) await symlink("channels/data"+suffix,prefix+suffix);
  await renderAt(prefix,0);
  await duringPublication(prefix,async () => {
    await rename(target,moved);
    await mkdir(target);
    await writeFile(join(target,"data.f32"),"different file");
  });
  assert.equal(await readFile(join(target,"data.f32"),"utf8"),"different file");
  assert.deepEqual(await readdir(target),["data.f32"]);
  assert.deepEqual((await readdir(moved)).sort(),["data.f32","data.f32.json"]);
  assert.equal(JSON.parse(await readFile(join(moved,"data.f32.json"))).seed,123);
  await renderAt(join(other,"reference"),123);
  assert.deepEqual(await readFile(join(moved,"data.f32")),await readFile(join(other,"reference.f32")));
});

test("rollback still reaches a renamed directory when the final install fails",async t => {
  const root = await tempDir(t);
  const dir = join(root,"current"),moved = join(root,"moved");
  await mkdir(dir);
  const prefix = join(dir,"render");
  await renderAt(prefix,0);
  const snapshot = parent => Promise.all(suffixes.map(suffix => readFile(join(parent,"render"+suffix))));
  const before = await snapshot(dir);
  const fault = `
    import fs from "node:fs/promises";
    import {syncBuiltinESMExports} from "node:module";
    import {basename} from "node:path";
    const rename = fs.rename;
    fs.rename = async (from,to) => {
      if (basename(from)==="new" && to.endsWith(".f32.json")) throw new Error("metadata failed");
      await rename(from,to);
      if (basename(from)==="new" && to.endsWith(".png")) await rename(${JSON.stringify(dir)},${JSON.stringify(moved)});
    };
    syncBuiltinESMExports();
  `;
  await assert.rejects(renderAt(prefix,42,["--import","data:text/javascript,"+encodeURIComponent(fault)]),/metadata failed/);
  assert.deepEqual(await snapshot(moved),before);
  assert.deepEqual((await readdir(moved)).sort(),suffixes.map(suffix => "render"+suffix).sort());
});

test("cleanup errors preserve the primary failure, rollback message and recoverable backup",async t => {
  const {dir,render,snapshot} = await fixture(t);
  const [png] = await snapshot();
  let recovery;
  const fault = `
    import fs from "node:fs/promises";
    import {syncBuiltinESMExports} from "node:module";
    import {basename} from "node:path";
    const rename = fs.rename,rmdir = fs.rmdir;
    let failed = false;
    fs.rename = async (from,to) => {
      if (basename(from)==="new" && to.endsWith(".f32")) {failed = true; throw new Error("film failed");}
      if (basename(from)==="previous") throw new Error("PNG restore failed");
      await rename(from,to);
    };
    fs.rmdir = async path => {
      await rmdir(path);
      if (failed) throw new Error("lock cleanup failed");
    };
    syncBuiltinESMExports();
  `;
  await assert.rejects(render(123,["--import","data:text/javascript,"+encodeURIComponent(fault)]),error => {
    assert.match(error.stderr,/film failed/);
    assert.match(error.stderr,/Rollback failed: PNG restore failed/);
    recovery = error.stderr.match(/recovery directory: (.*)\)/)?.[1];
    assert.ok(recovery);
    assert.match(error.stderr,/lock cleanup failed/);
    return true;
  });
  const backups = (await readdir(dir)).filter(name => name.startsWith(".pocket-pol-"));
  assert.equal(backups.length,1);
  assert.deepEqual(await readFile(join(recovery,"previous")),png);
});

test("disjoint long targets can publish concurrently, including a real scan-lock filename",{
  timeout:15000,
},async t => {
  const dir = await tempDir(t);
  const first = join(dir,"first"),second = join(dir,"second");
  await symlink("a".repeat(255),first+".png");
  await symlink("b".repeat(255),second+".png");
  await symlink(".pocket-pol-scan-lock",first+".f32");
  await duringPublication(first,() => renderAt(second,77));
  assert.equal(JSON.parse(await readFile(first+".f32.json")).seed,123);
  assert.equal(JSON.parse(await readFile(second+".f32.json")).seed,77);
  assert.equal((await readFile(join(dir,".pocket-pol-scan-lock"))).length,128*128*15*4);
});

test("known outputs can be published without permission to list the destination directory",{
  skip:process.platform==="win32" || process.getuid?.()===0,
},async t => {
  const dir = await tempDir(t);
  const prefix = join(dir,"render");
  await chmod(dir,0o333);
  try {
    await assert.rejects(readdir(dir),{code:"EACCES"});
    await renderAt(prefix,31);
    assert.equal(JSON.parse(await readFile(prefix+".f32.json")).seed,31);
  } finally {
    await chmod(dir,0o700);
  }
});

test("a failure publishing metadata rolls back the film and PNG and allows a retry",async t => {
  const {prefix,render,snapshot} = await fixture(t);
  const before = await snapshot();
  const fault = `
    import fs from "node:fs/promises";
    import {syncBuiltinESMExports} from "node:module";
    import {basename} from "node:path";
    const rename = fs.rename;
    fs.rename = async (from,to) => {
      if (basename(from)==="new" && to.endsWith(".f32.json")) throw new Error("metadata rename failed");
      return rename(from,to);
    };
    syncBuiltinESMExports();
  `;
  await assert.rejects(render(123,["--import","data:text/javascript,"+encodeURIComponent(fault)]),/metadata rename failed/);
  assert.deepEqual(await snapshot(),before);
  await render(123);
  assert.equal(JSON.parse(await readFile(prefix+".f32.json","utf8")).seed,123);
  assert.notDeepEqual(await readFile(prefix+".f32"),before[1]);
});

test("macOS Finder tags survive successful replacement and rollback from a copied backup",{
  skip:process.platform!=="darwin",
},async t => {
  const {dir,prefix,render,snapshot} = await fixture(t);
  const png = prefix+".png";
  const attribute = "com.apple.metadata:_kMDItemUserTags";
  const plist = join(dir,"tags.plist");
  await writeFile(plist,'<plist version="1.0"><array><string>Cornell\n6</string><string>Optics</string></array></plist>');
  await run("/usr/bin/plutil",["-convert","binary1",plist]);
  const tags = (await readFile(plist)).toString("hex");
  await run("/usr/bin/xattr",["-wx",attribute,tags,png]);
  const readTags = async () => {
    const {stdout} = await run("/usr/bin/xattr",["-px",attribute,png]);
    return Buffer.from(stdout.replace(/\s/g,""),"hex");
  };

  await render(1);
  assert.deepEqual(await readTags(),Buffer.from(tags,"hex"));
  const previous = await snapshot();
  const fault = `
    import fs from "node:fs/promises";
    import {syncBuiltinESMExports} from "node:module";
    const rename = fs.rename;
    fs.link = async () => {throw new Error("hard links unavailable");};
    fs.rename = async (from,to) => {
      if (to.endsWith(".f32.json")) throw new Error("metadata rename failed");
      return rename(from,to);
    };
    syncBuiltinESMExports();
  `;
  await assert.rejects(render(2,["--import","data:text/javascript,"+encodeURIComponent(fault)]),/metadata rename failed/);
  assert.deepEqual(await snapshot(),previous);
  assert.deepEqual(await readTags(),Buffer.from(tags,"hex"));
  if (process.getuid()!==0) {
    await chmod(png,0o200);
    try {
      await assert.rejects(render(3),error => {
        assert.match(error.stderr,/denied|not permitted/i);
        assert.doesNotMatch(error.stderr,/SPP/);
        return true;
      });
    } finally {
      await chmod(png,0o600);
    }
    assert.deepEqual(await snapshot(),previous);
    assert.deepEqual(await readTags(),Buffer.from(tags,"hex"));
  }
});
