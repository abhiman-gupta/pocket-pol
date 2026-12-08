import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {chmod,mkdtemp,readFile,readdir,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../web/render.mjs",import.meta.url));
const suffixes = [".png",".f32",".f32.json"];

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(),"pocket-pol-output-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const prefix = join(dir,"cornell");
  const render = (seed,nodeArgs=[]) => run(process.execPath,[...nodeArgs,cli,"--backend","cpu","--size","128",
    "--workers","1","--spp","1","--out",prefix,"--seed",String(seed)]);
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
    await assert.rejects(render(123),/EACCES|EPERM/);
    assert.deepEqual(await snapshot(),before);
    assert.deepEqual((await readdir(dir)).sort(),suffixes.map(suffix => "cornell"+suffix).sort());
  } finally {
    await chmod(prefix+".f32",0o644);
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
