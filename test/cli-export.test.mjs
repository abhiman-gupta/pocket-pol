import assert from "node:assert/strict";
import {execFile,fork} from "node:child_process";
import {once} from "node:events";
import {chmod,mkdir,mkdtemp,readFile,readdir,rm,symlink,writeFile} from "node:fs/promises";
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

test("overlapping destinations lock across prefixes while disjoint exports can publish",{
  timeout:15000,
},async t => {
  const {dir,prefix} = await fixture(t);
  const alias = join(dir,"other");
  await symlink("cornell.f32",alias+".f32");
  const pause = `
    import fs from "node:fs/promises";
    import {syncBuiltinESMExports} from "node:module";
    const rename = fs.rename;
    fs.rename = async (from,to) => {
      await rename(from,to);
      if (to.endsWith(".png")) {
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
    await assert.rejects(renderAt(alias),error => {
      assert.match(error.stderr,/locked/);
      assert.doesNotMatch(error.stderr,/SPP/);
      return true;
    });
    await renderAt(join(dir,"independent"));
  } finally {
    if (writer.connected) writer.send("continue");
    const [code] = await exited;
    assert.equal(code,0);
  }
  assert.equal(JSON.parse(await readFile(prefix+".f32.json")).seed,123);
  await assert.rejects(readFile(alias+".png"),{code:"ENOENT"});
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
