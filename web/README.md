# Pocket Pol

Pocket Polarization is a lightweight, physically based renderer for exploring polarized light in your browser, with no software to install. In the Cornell box, you can change the source polarization, rotate a virtual analyzer, and inspect intensity and the Stokes channels to see how light and surfaces affect the result.

The interface follows Pollia's Swift window and Cornell box. The renderer uses Pollia's Jarecki material parameters, Mueller transport, display filters, and color maps. A WebGPU compute shader accelerates rendering, with a JavaScript CPU fallback. [Pollia source, revision `a8c7d7ea`](https://github.com/cmtribble3/pollia/tree/a8c7d7eaa55c20473a20f63de5986fc7f29e77d7)

## Interactive window

Serve this directory from the repository root and open http://127.0.0.1:8000.

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory web
```

The browser renders RGB polarized channels at 512 × 512 pixels. The default is 64 samples per pixel (SPP) on WebGPU and 8 on the CPU. The headless renderer also supports 128 × 128, 256 × 256 and monochrome channels.

**Scene controls.** Drag the image or use the arrow keys to orbit. Adjust camera distance below the image. **Reset camera** restores the default view. At close range, the camera moves toward its target to clear solid blocks and avoid views filled by the back of the lamp or the underside of a block. The drag hint fades at the first interaction. The (?) buttons explain lighting, filters and path depth.

The light starts unpolarized. At 0% degree of polarization (DoP), you can set the angle and ellipticity for later without interrupting the render. At either circular endpoint, the angle has no effect. The two angle endpoints (−90° and +90°) describe the same polarization axis.

You can orbit with one finger and drag a slider with another, in either order. While you drag, the viewer shows smoothed four-sample previews at quarter resolution on WebGPU or up to 64 × 64 on CPU. Changes that affect the scene start a new render when you release the last control. You can also change max path depth or the sample count. **Stop** keeps the partial image. Cancelling a pending change restores the retained scene and its sample target. If the sample field is invalid, scene edits leave the active render running.

**Display controls.** The RGB / R / G / B switches on the image and in Image Filters stay in sync. Choosing a single-channel filter from RGB selects green. RGB Intensity and RGB Analyzer switch back to RGB. Changing the filter, analyzer angle (−90° to +90°), color map, range or log scale updates the accumulated image without rendering again. Switching to RGB and back preserves the scalar display adjustments. The viewer saves the latest scene and display settings for Back and Forward.

The colorbar moves below the image when the viewer is narrow. Log scales label powers of ten and narrow ranges retain their endpoint precision. For DoP on the default linear grayscale range, the viewer suggests log scale if most of the image has low polarization.

**Export.** Start a separate render with its own sample count and close the dialog to keep exploring. The export has its own **Stop** button. Download a PNG of the current filter or a ZIP containing float32 Stokes channels and JSON metadata. While a render is running or its result has yet to be downloaded, Pocket Pol asks the browser to warn before leaving the page. Keep the tab open until you have the files you need.

If you stop a replacement while the dialog still reports zero completed samples, the previous result remains available even if a batch is finishing. You also keep that result if the replacement fails before its first frame. After the first frame, a stopped or failed export retains its partial image and Stokes data. The dialog describes the available result and warns when the scene has changed. Invalid ranges stay visible when switching color channels and block only PNG downloads. If creating the PNG or Stokes ZIP fails, you can retry without another render.

If WebGPU becomes unavailable after the viewer has accumulated at least 8 samples per pixel, it keeps all completed samples. Earlier failures normally use the CPU to finish up to 8 samples per pixel. Back and Forward preserve sample counts you chose while using the CPU, even if the browser reloads the viewer and checks for WebGPU again. Background exports retain their full target. Timing estimates use measurements for the selected scene and renderer.

The browser selects hardware WebGPU automatically. Append `?stats` to the app URL to show the active renderer, timings, and any GPU fallback note. The CPU fallback runs in a worker. To compare on the same device, append `?backend=cpu` to the app URL.

The headless renderer exports PNGs, raw Stokes channels, and their JSON metadata.

## Headless rendering

Run from the repository root with Node.js 20 or newer.

```sh
node web/render.mjs --scene cornell --size 512 --channels rgb --spp 256 --out cornell
```

The command resolves the three output paths before rendering, then stages `cornell.png`, `cornell.f32`, and `cornell.f32.json` before replacing an existing export. It locks each destination during publication, including targets reached through symlinks, and rolls back the set if a replacement fails. The CLI keeps publishing to the same directory if it moves during replacement on macOS volumes supporting file IDs and Linux systems with accessible directory descriptors in procfs. If a rollback fails, the error includes the recovery directory. Up to 16 writers can check or publish outputs in one directory at once. On macOS, replacing an existing output requires access to read its Finder tags so they can be preserved. CPU renders use up to eight workers by default. Use `--backend cpu --workers 1` to run a single CPU thread, or `--help` for other options.

For hardware acceleration in Node.js, install the optional Dawn binding and select WebGPU. The CLI uses it automatically when it is installed and a hardware adapter is available. [Dawn’s Node WebGPU documentation](https://github.com/dawn-gpu/node-webgpu)

```sh
npm install --no-save --package-lock=false webgpu@0.6.2
node web/render.mjs --backend webgpu --scene cornell --size 512 --spp 256 --out cornell
```

To check that the WebGPU and CPU renderers agree, run `node bench/agreement.mjs` from the repository root with the same package installed. It renders the default and a polarized-light Cornell box on both backends with the same seed and reports per-pixel Stokes differences next to the Monte Carlo noise.

The headless JavaScript APIs await progress callbacks in order on both backends. Throwing or rejecting from a callback rejects the render.

The GPU and CPU paths use the same sampling sequence and film format. Floating-point rounding can differ across GPU and CPU renders.

## Tests

Run `node --test` from the repository root. The GPU tests use the optional Dawn binding. The browser tests use Google Chrome and the optional `playwright` package. They serve local files through Playwright and exercise history restoration, phone and desktop layouts, export controls, navigation warnings and PNG downloads with the CPU renderer.

## Hosting

GitHub Pages serves the public app at [pocket-pol.abhimangupta.com](https://pocket-pol.abhimangupta.com) with HTTPS enforced. Every push to `main` that touches `web/` runs `.github/workflows/deploy.yml`, which publishes `web/` without the Node-only `render.mjs`, `headless.mjs`, and this README, and retries the Pages deploy step if GitHub reports a transient failure. The custom domain lives in the repository's Pages settings, so no `CNAME` file is needed.

Every relative module import, the worker and shader URLs, and the stylesheet and script links in `index.html` and `credits.html` share one `?v=` cache-busting number. Raise it everywhere at once before publishing a change:

```sh
perl -pi -e 's/\?v=\d+/?v=65/g' web/*.mjs web/*.html
```

Both pages carry a Content Security Policy that allows only the site's own scripts, workers, and shader fetches, plus Google Fonts for the stylesheet and font files. Update it if the app starts loading anything from another origin.

## Credits and citation

- **Mitsuba 3** provides the upstream source history and Cornell box scene. Wenzel Jakob created Mitsuba at EPFL's Realistic Graphics Lab. Its software citation credits Wenzel Jakob, Sébastien Speierer, Nicolas Roussel, Merlin Nimier-David, Delio Vicini, Tizian Zeltner, Baptiste Nicolet, Miguel Crespo, Vincent Leroy, and Ziyi Zhang. Thank you to the wider Mitsuba community for its contributions. [Upstream project and citation](https://github.com/mitsuba-renderer/mitsuba3#about) · [Contributors](https://github.com/mitsuba-renderer/mitsuba3/graphs/contributors)
- **Pollia** is developed by `cmtribble3`, `abhiman-gupta`, and `kupinski` on GitHub. It is the direct reference for the Swift window and for the Jarecki materials, polarized light source, and Mueller transport adapted to JavaScript. Its nylon parameters and color tables come from **PolRay**. [Pollia source, revision `a8c7d7ea`](https://github.com/cmtribble3/pollia/tree/a8c7d7eaa55c20473a20f63de5986fc7f29e77d7)
- **Quinn Jarecki and Meredith Kupinski** developed the depolarizing Mueller BRDF model used in Pocket Pol. [Efficient Modeling of Depolarizing Mueller BRDFs](https://arxiv.org/abs/2307.11976)

For research that uses Mitsuba 3, see the [upstream software citation in BibTeX](./mitsuba3.bib). The [full upstream license](./LICENSE) ships with the browser distribution.
