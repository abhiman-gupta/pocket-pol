# Pocket Pol

Pocket Polarization is a lightweight, physically based renderer for exploring polarized light in your browser, with no software to install. In the Cornell box, you can change the source polarization, rotate a virtual analyzer, and inspect intensity and the Stokes channels to see how light and surfaces affect the result.

The interface follows Pollia's Swift window and Cornell box. The renderer uses Pollia's Jarecki material parameters, Mueller transport, display filters, and color maps. A WebGPU compute shader accelerates rendering, with a JavaScript CPU fallback. [Pollia source, revision `a8c7d7ea`](https://github.com/cmtribble3/pollia/tree/a8c7d7eaa55c20473a20f63de5986fc7f29e77d7)

## Interactive window

Serve this directory from the repository root and open http://127.0.0.1:8000.

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory web
```

The browser always renders RGB polarized channels at 512 × 512 pixels and defaults to 64 samples per pixel, or 8 when it falls back to the CPU renderer; the headless renderer also accepts 128 × 128 and 256 × 256 and monochrome channels. Every scene change starts a fresh render as soon as it is let go: the light and camera distance sliders, orbiting, arrow keys, the max path depth − and + buttons, and the sample count. While a slider moves or the camera orbits, the viewport shows smoothed four-sample previews at quarter resolution on WebGPU, or at most 64 × 64 on CPU. **Stop** keeps the partial estimate. If a scene change is still queued, Stop restores the settings of the retained image so Export renders the same view. At close range, the camera moves toward its target to clear a solid block or avoid a view filled by the back of the lamp or the underside of a block. A Drag to orbit overlay with four arrows covers the image on load and fades at the first interaction. The RGB / R / G / B switches in the image's top-right corner and in Image Filters stay in sync and choose the displayed channel without re-rendering. Image Filters lists every filter; picking a single-channel filter (Intensity, Analyzer, DoP, AoLP, ellipticity, Q-, U-, or V-Stokes) in RGB switches to the green channel, and picking RGB Intensity or RGB Analyzer switches back to RGB. Display filters, the analyzer angle (−90° to +90°), color map, log scale (with power-of-ten colorbar ticks), and range operate on the accumulated result. The (?) buttons beside Light Source and Image Filters open a dialog explaining each term. The light source's degree of polarization, angle of polarization, and ellipticity sliders are always shown, starting unpolarized (0% DoP). When most of the image has a low degree of polarization, Image Filters suggests log scale. Below the image, **Export** opens an export window that re-renders the current view at a higher sample count in its own worker and downloads a PNG of the current filter or the float32 Stokes channels with JSON metadata as a zip, and **Reset camera** restores the default view. The camera distance slider sits right under those buttons.

The viewer commits a combined orbit and slider gesture when the last input ends. If the sample count is invalid, it restores the scene of the retained image. Switching to RGB and back preserves the color map, log scale and range. Back and Forward restore the scene and display settings even when the browser has to rebuild the page.

If an export fails after delivering a partial image, that image and its Stokes data remain available. The export dialog warns when the scene has changed since the retained render. An invalid display range disables PNG downloads until it is corrected. Stokes downloads remain available.

If WebGPU becomes unavailable after the viewer has accumulated at least 8 samples per pixel, it keeps all completed samples. Earlier failures use the CPU to finish up to 8 samples per pixel. Background exports retain their full target. Timing estimates use measurements for the selected scene and renderer.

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

Run `node --test` from the repository root. The GPU tests use the optional Dawn binding. The browser regression tests use Google Chrome and the optional `playwright` package. They serve local files through Playwright and use the CPU renderer to check history restoration and phone and desktop layouts.

## Hosting

GitHub Pages serves the public app at [pocket-pol.abhimangupta.com](https://pocket-pol.abhimangupta.com) with HTTPS enforced. Every push to `main` that touches `web/` runs `.github/workflows/deploy.yml`, which publishes `web/` without the Node-only `render.mjs`, `headless.mjs`, and this README, and retries the Pages deploy step if GitHub reports a transient failure. The custom domain lives in the repository's Pages settings, so no `CNAME` file is needed.

Every relative module import, the worker and shader URLs, and the stylesheet and script links in `index.html` and `credits.html` share one `?v=` cache-busting number. Raise it everywhere at once before publishing a change:

```sh
perl -pi -e 's/\?v=\d+/?v=63/g' web/*.mjs web/*.html
```

Both pages carry a Content Security Policy that allows only the site's own scripts, workers, and shader fetches, plus Google Fonts for the stylesheet and font files. Update it if the app starts loading anything from another origin.

## Credits and citation

- **Mitsuba 3** provides the upstream source history and Cornell box scene. Wenzel Jakob created Mitsuba at EPFL's Realistic Graphics Lab. Its software citation credits Wenzel Jakob, Sébastien Speierer, Nicolas Roussel, Merlin Nimier-David, Delio Vicini, Tizian Zeltner, Baptiste Nicolet, Miguel Crespo, Vincent Leroy, and Ziyi Zhang. Thank you to the wider Mitsuba community for its contributions. [Upstream project and citation](https://github.com/mitsuba-renderer/mitsuba3#about) · [Contributors](https://github.com/mitsuba-renderer/mitsuba3/graphs/contributors)
- **Pollia** is developed by `cmtribble3`, `abhiman-gupta`, and `kupinski` on GitHub. It is the direct reference for the Swift window and for the Jarecki materials, polarized light source, and Mueller transport adapted to JavaScript. Its nylon parameters and color tables come from **PolRay**. [Pollia source, revision `a8c7d7ea`](https://github.com/cmtribble3/pollia/tree/a8c7d7eaa55c20473a20f63de5986fc7f29e77d7)
- **Quinn Jarecki and Meredith Kupinski** developed the depolarizing Mueller BRDF model used in Pocket Pol. [Efficient Modeling of Depolarizing Mueller BRDFs](https://arxiv.org/abs/2307.11976)

For research that uses Mitsuba 3, see the [upstream software citation in BibTeX](./mitsuba3.bib). The [full upstream license](./LICENSE) ships with the browser distribution.
