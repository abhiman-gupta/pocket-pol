import assert from "node:assert/strict";
import test from "node:test";
import {fileURLToPath} from "node:url";

// The browser owns form restoration and CSS layout. Exercise both with local
// assets and the real CPU worker, without needing a server or a GPU.
async function openViewer(t,{cache = false,fallback = false} = {}) {
  let chromium;
  try {
    ({chromium} = await import("playwright"));
  } catch (error) {
    if (error.code==="ERR_MODULE_NOT_FOUND" && error.message.includes("package 'playwright'")) {
      return t.skip("requires Playwright and Chrome");
    }
    throw error;
  }
  const browser = await chromium.launch({channel:"chrome",ignoreDefaultArgs:cache ? ["--disable-back-forward-cache"] : []});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:1000,height:600}});
  const errors = [];
  page.on("pageerror",error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors,[]));
  const origin = "https://pocket-pol.test";
  await page.context().route("**/*",route => {
    const url = new URL(route.request().url());
    const name = url.pathname.slice(1) || "index.html";
    if (url.origin!==origin || !/^[\w-]+\.(html|css|mjs|png)$/.test(name)) return route.abort();
    return route.fulfill({path:fileURLToPath(new URL("../web/"+name,import.meta.url))});
  });
  const field = id => page.locator("#"+id);
  const ready = () => page.waitForFunction(() => document.getElementById("status")?.textContent==="Ready · 1 SPP");
  // The local routes above deliberately exclude the WebGPU shader.
  await page.goto(origin+(fallback ? "/" : "/?backend=cpu"));
  if (fallback) {
    await page.waitForFunction(() => document.getElementById("spp").value==="8");
    return {page,field,ready};
  }
  await field("spp").fill("1");
  await field("spp").press("Enter");
  await ready();
  return {page,field,ready};
}

test("Chrome viewer history and layout",async t => {
  const viewer = await openViewer(t);
  if (!viewer) return;
  const {page,field,ready} = viewer;
  await t.test("short desktops keep the distance slider in view with and without a legend",async () => {
    for (const [width,height] of [[1000,600],[1366,768],[1366,780],[1366,781]]) {
      await page.setViewportSize({width,height});
      for (const filter of ["rgbIntensity","dop"]) {
        await field("filter").selectOption(filter);
        await page.evaluate(() => scrollTo(0,0));
        const slider = await field("distance").boundingBox();
        const stage = await field("stage").boundingBox();
        assert.ok(slider.y+slider.height<=height,`${width}×${height} ${filter}`);
        assert.equal(slider.width,stage.width);
        assert.equal(stage.width,stage.height);
      }
    }
  });
  await field("filter").selectOption("dop");

  await t.test("the DoP hint follows the map and range and never displaces depth controls",async () => {
    await page.setViewportSize({width:1366,height:920});
    assert.ok(await field("logSuggestion").isVisible());
    await field("maximum").fill("0.001");
    assert.ok(await field("logSuggestion").isHidden());
    await field("maximum").fill("1");
    assert.ok(await field("logSuggestion").isVisible());
    await field("map").selectOption("turbo");
    assert.ok(await field("logSuggestion").isHidden());
    await field("map").selectOption("grayscale");
    await page.evaluate(() => scrollTo(0,0));
    const before = await field("depthUp").boundingBox();
    const click = () => page.mouse.click(before.x+before.width/2,before.y+before.height/2);
    await click();
    await page.waitForFunction(() => document.getElementById("status").textContent==="Rendering · 0 / 1 SPP");
    assert.deepEqual(await field("depthUp").boundingBox(),before);
    await click();
    assert.equal(await field("depthValue").textContent(),"6");
    assert.equal(await field("spp").inputValue(),"1");
    await page.waitForFunction(() => document.getElementById("backend").textContent==="CPU" &&
      document.getElementById("stopRender").hidden);
    assert.deepEqual(await field("depthUp").boundingBox(),before);
  });

  await t.test("changing the filter before the next frame cannot relabel the old pixels",async () => {
    await field("filter").selectOption("rgbIntensity");
    const blank = () => field("image").evaluate(canvas => {
      const bytes = canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height).data;
      return bytes.every((v,i) => i%4===3 || v===0);
    });
    assert.equal(await blank(),false);
    await field("depthDown").click();
    await field("depthDown").click();
    await page.waitForFunction(() => document.getElementById("status").textContent==="Rendering · 0 / 1 SPP");
    await field("filter").selectOption("v");
    assert.match(await field("barTitle").textContent(),/V-Stokes/);
    assert.equal(await blank(),true);
    await ready();
    assert.equal(await blank(),false);
    await field("filter").selectOption("dop");
  });

  await t.test("a landscape viewer keeps its channel switch and long legend inside the figure",async () => {
    await page.setViewportSize({width:844,height:390});
    await field("minimum").fill("0.123456789123456");
    await field("maximum").fill("0.123456789123466");
    const stage = await field("stage").boundingBox();
    const bar = await field("colorbar").boundingBox();
    assert.ok(bar.y>=stage.y+stage.height);
    assert.equal(bar.width,stage.width);
    assert.match(await field("barGradient").evaluate(el => getComputedStyle(el).backgroundImage),/to right/);
    for (const id of ["viewSwitch","channelHint"]) {
      const rect = await field(id).boundingBox();
      assert.ok(rect.x>=stage.x && rect.x+rect.width<=stage.x+stage.width,id);
    }
    await field("minimum").fill("0");
    await field("maximum").fill("1");
    await page.setViewportSize({width:1000,height:600});
  });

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
    await page.setViewportSize({width:1366,height:920});
    const width = async () => (await field("stage").boundingBox()).width;
    await field("log").uncheck();
    await field("maximum").fill("1");
    const original = await width();
    await field("minimum").fill("0.51001");
    await field("maximum").fill("0.51004");
    assert.ok(await width()<original);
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

  await t.test("a click at Stop after completion cannot download or restart a render",async () => {
    await page.setViewportSize({width:1366,height:920});
    await field("exportOpen").click();
    await field("exportSpp").fill("1");
    await field("exportStart").click();
    const stop = await field("exportStop").boundingBox();
    assert.ok(await field("exportStop").isEnabled());
    await page.waitForFunction(() => document.getElementById("exportBadge").textContent==="Ready");
    assert.ok(await field("downloadPng").isEnabled());
    assert.ok(await field("exportStop").isDisabled());
    assert.deepEqual(await field("exportStop").boundingBox(),stop);
    assert.equal(await page.evaluate(({x,y,width,height}) =>
      document.elementFromPoint(x+width/2,y+height/2).id,stop),"exportStop");
    await page.mouse.click(stop.x+stop.width/2,stop.y+stop.height/2);
    assert.match(await field("exportStatus").textContent(),/^Done · 1 SPP/);
    await field("exportClose").click();
  });

  await t.test("invalid scalar ranges survive channel switches and still block PNGs",async () => {
    await field("filter").selectOption("dop");
    await field("minimum").fill("2");
    await field("maximum").fill("3");
    await field("maximum").fill("1");
    for (const selector of ["#viewSwitch label:nth-child(2)","#cardSwitch label:first-child","#cardSwitch label:last-child"]) {
      await page.locator(selector).click();
      if (await field("filter").inputValue()==="rgbIntensity") continue;
      assert.equal(await field("minimum").inputValue(),"2");
      assert.equal(await field("maximum").inputValue(),"1");
      assert.ok(await field("rangeError").isVisible());
      await field("exportOpen").click();
      assert.ok(await field("downloadPng").isDisabled());
      assert.ok(await field("downloadStokes").isEnabled());
      await field("exportClose").click();
    }
    await field("minimum").fill("0");
    await field("exportOpen").click();
    assert.ok(await field("downloadPng").isEnabled());
    await field("exportClose").click();
  });

  await t.test("equivalent numeric inputs highlight the same viewer and export presets",async () => {
    for (const value of ["064","64.0","6.4e1"]) {
      await field("spp").fill(value);
      assert.equal(await page.locator("[data-spp='64']").getAttribute("aria-pressed"),"true");
    }
    await field("spp").fill("1");
    await field("exportOpen").click();
    for (const value of ["01024","1024.0","1.024e3"]) {
      await field("exportSpp").fill(value);
      assert.equal(await page.locator("[data-export-spp='1024']").getAttribute("aria-pressed"),"true");
    }
    await field("exportClose").click();
  });

  await t.test("leaving warns about an active export and its unsaved result",async () => {
    const stay = async () => {
      const prompt = page.waitForEvent("dialog",{timeout:5000}).then(async dialog => {
        const type = dialog.type();
        await dialog.dismiss();
        return type;
      });
      await page.locator(".page-footer a").click({noWaitAfter:true});
      assert.equal(await prompt,"beforeunload");
    };
    await field("exportOpen").click();
    await field("exportSpp").fill("2");
    await field("exportStart").click();
    await field("exportClose").click();
    await stay();
    await page.waitForFunction(() => document.getElementById("exportBadge").textContent==="Ready");
    await stay();
    await field("exportOpen").click();
    const downloaded = page.waitForEvent("download");
    await field("downloadPng").click();
    assert.equal(await (await downloaded).failure(),null);
    await field("exportClose").click();
    await page.locator(".page-footer a").click();
    await page.waitForURL("**/credits.html");
  });
});

test("a second history traversal uses edits made after returning to the viewer",async t => {
  const viewer = await openViewer(t,{cache:true});
  if (!viewer) return;
  const {page,field,ready} = viewer;
  const viewerURL = page.url();
  const back = async () => {
    await page.evaluate(() => history.back());
    await page.waitForURL(viewerURL,{waitUntil:"commit"});
    await ready();
  };
  await field("source_dop").press("End");
  await field("filter").selectOption("q");
  await ready();
  await page.locator(".page-footer a").click();
  await page.waitForURL("**/credits.html");
  await back();
  await field("source_dop").press("Home");
  await field("filter").selectOption("v");
  await field("stage").press("ArrowRight");
  await ready();
  const saved = await page.evaluate(() => history.state.pocketPol);
  assert.equal(saved.display.filter,"v");
  assert.equal(saved.scene.source_dop,0);
  assert.equal(saved.scene.yaw,-4.8);
  const pixels = () => field("image").evaluate(canvas => canvas.toDataURL());
  const edited = await pixels();
  // A message to a cached document evicts it in Chrome. Exercise a rebuild
  // after the first return, even on devices that cache both navigations.
  await page.evaluate(() => {
    window.channel = new BroadcastChannel("viewer-history-test");
    window.channel.onmessage = () => {};
  });
  await page.evaluate(() => history.forward());
  await page.waitForURL("**/credits.html",{waitUntil:"commit"});
  await page.evaluate(() => {
    const channel = new BroadcastChannel("viewer-history-test");
    channel.postMessage("evict");
    channel.close();
  });
  await back();
  assert.equal(await field("filter").inputValue(),"v");
  assert.equal(await field("source_dop").inputValue(),"0");
  assert.ok(await field("reset").isEnabled());
  assert.ok(await pixels()===edited);
});

test("automatic CPU fallback respects a user-selected count on uncached Back",async t => {
  const viewer = await openViewer(t,{fallback:true});
  if (!viewer) return;
  const {page,field} = viewer;
  await field("spp").fill("16");
  await field("spp").press("Enter");
  await page.waitForFunction(() => document.getElementById("status").textContent.includes("/ 16 SPP"));
  await page.locator(".page-footer a").click();
  await page.waitForURL("**/credits.html");
  await page.goBack();
  await page.waitForFunction(() => document.getElementById("backend").textContent==="CPU");
  assert.equal(await field("spp").inputValue(),"16");
  assert.match(await field("status").textContent(),/\/ 16 SPP/);
  assert.equal(await page.evaluate(() => history.state.pocketPol.samples),16);
});
