import assert from "node:assert/strict";
import test from "node:test";
import {fileURLToPath} from "node:url";

// The browser owns form restoration and CSS layout. Exercise both with local
// assets and the real CPU worker, without needing a server or a GPU.
test("Chrome viewer history and layout",async t => {
  let chromium;
  try {
    ({chromium} = await import("playwright"));
  } catch (error) {
    if (error.code==="ERR_MODULE_NOT_FOUND" && error.message.includes("package 'playwright'")) {
      return t.skip("requires Playwright and Chrome");
    }
    throw error;
  }
  const browser = await chromium.launch({channel:"chrome",args:["--disable-back-forward-cache"]});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:1000,height:600}});
  const errors = [];
  page.on("pageerror",error => errors.push(error.message));
  const origin = "https://pocket-pol.test";
  await page.context().route("**/*",route => {
    const url = new URL(route.request().url());
    const name = url.pathname.slice(1) || "index.html";
    if (url.origin!==origin || !/^[\w-]+\.(html|css|mjs|png)$/.test(name)) return route.abort();
    return route.fulfill({path:fileURLToPath(new URL("../web/"+name,import.meta.url))});
  });
  const field = id => page.locator("#"+id);
  const ready = () => page.waitForFunction(() => document.getElementById("status")?.textContent==="Ready · 1 SPP");
  await page.goto(origin+"/?backend=cpu");
  await field("spp").fill("1");
  await field("spp").press("Enter");
  await ready();
  await field("filter").selectOption("dop");

  await t.test("an uncached Back restores the renderer, filter, labels and selected channel",async () => {
    await field("source_dop").press("End");
    await field("map").selectOption("turbo");
    await field("log").check();
    await field("maximum").fill("0.11");
    await ready();
    const pixels = () => field("image").evaluate(canvas => canvas.toDataURL());
    const before = await pixels();
    await page.locator(".page-footer a").click();
    await page.waitForURL("**/credits.html");
    await page.goBack();
    await ready();
    assert.equal(await page.evaluate(() => performance.getEntriesByType("navigation")[0].type),"back_forward");
    assert.equal(await page.locator("#sourceControls output").first().textContent(),"100%");
    assert.equal(await field("filter").inputValue(),"dop");
    assert.equal(await field("map").inputValue(),"turbo");
    assert.ok(await field("log").isChecked());
    assert.equal(await field("maximum").inputValue(),"0.11");
    assert.match(await field("barTitle").textContent(),/Green Channel/);
    assert.ok(await pixels()===before);
  });

  await t.test("hidden tick labels do not shrink the desktop image",async () => {
    const width = async () => (await field("stage").boundingBox()).width;
    await field("log").uncheck();
    await field("maximum").fill("1");
    const original = await width();
    await field("minimum").fill("0.51001");
    await field("maximum").fill("0.51004");
    await field("showColorbar").uncheck();
    assert.equal(await width(),original);
    await field("showColorbar").check();
    await page.locator("#cardSwitch label").first().click();
    assert.equal(await width(),original);
  });

  await t.test("the phone Export button stays put until the next frame arrives",async () => {
    await page.setViewportSize({width:390,height:844});
    await field("filter").selectOption("dop");
    await page.evaluate(() => scrollTo(0,0));
    const position = () => field("exportOpen").evaluate(el => el.getBoundingClientRect().top+scrollY);
    const before = await position();
    await field("distance").press("ArrowRight");
    await page.waitForFunction(() => document.getElementById("status").textContent==="Rendering · 0 / 1 SPP");
    assert.equal(await position(),before);
    await ready();
    assert.equal(await position(),before);
  });
  assert.deepEqual(errors,[]);
});
