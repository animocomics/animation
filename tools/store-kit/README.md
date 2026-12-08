# Store screenshot kit

Four scripts that turn a running site into a ready-to-upload store listing, without anyone touching
an image editor. It was written for the Nomreh app, but nothing in it is specific to that app: the
captures, the titles and the three store framings are all data.

| File | What it does |
| --- | --- |
| `capture.cjs` | Opens a real browser on **your** machine, you log in and press Enter per screen; writes captures + `run.json`. |
| `capture-phone.cjs` | Unattended variant: walks a list of routes with a phone viewport and pixel ratio. |
| `capture-runner.cjs` | The unattended variant: signs in from `SHOT_USER`/`SHOT_PASSWORD`, walks the profile's routes, writes the same run folder. Used by `.github/workflows/tasko-store-shots.yml`. |
| `build.cjs` | Turns a run folder into 1080×1920 images for Google Play, Bazaar and Myket. |
| `chromium.cjs` | Finds a Chromium this machine can start (Playwright → `@sparticuz/chromium`) and reports why it failed if it cannot. |
| `profiles/` | One JSON per product: name, colours, mark, the Persian titles, optional framing tweaks. `nomreh.json` and `tasko.json` are the two in use. |
| `TASKO.md` | The hand-over note for the Tasko listing: commands, what the titles are, what to fix first. |

## The three steps

```sh
# 1 — the browser. Any of these works; the first is the smallest.
npm i --no-save playwright            # or: npx playwright install chromium
npm i --no-save playwright-core @sparticuz/chromium

# 2 — capture. Log in yourself in the window that opens.
node tools/store-kit/capture.cjs --profile tools/store-kit/profiles/tasko.json --out ~/Downloads/tasko-run

# 3 — build. Three sizes of the same run, one folder per store.
node tools/store-kit/build.cjs --run ~/Downloads/tasko-run --profile tools/store-kit/profiles/tasko.json
```

Output:

```
tasko-run/store-out/
  google/01-google-1080x1920.png …     1080×1920, Google Play
  bazaar/01-bazaar-1080x1920.png …     1080×1920, Bazaar
  myket/01-myket-1080x1920.png …       1080×1920, Myket
  preview-google.png …                 the whole set side by side, for a quick look
  manifest.json                        file → page → title → size
```

`--preset google` (or `bazaar`, `myket`) builds one store only, `--preset all` is the default.
`--profile <file>` picks the product; without it the Nomreh profile is used.

Already have a handful of PNGs and nothing else? Hand the folder straight to the builder — it writes
a `run.json` next to itself, you put a title on each line, run it again:

```sh
node tools/store-kit/build.cjs --in ~/Downloads/tasko-shots --profile tools/store-kit/profiles/tasko.json
```

## Where the text comes from

A capture run writes `run.json` next to the images:

```json
{
  "app": "tasko.arounidea.com",
  "viewport": { "width": 412, "height": 915 },
  "scale": 2,
  "shots": [
    { "file": "raw/00-shot.png", "url": "https://…/", "route": "/",
      "title": "داشبورد", "body": "کارهای امروز، آزمون‌های در جریان و میان‌برهای هر روز." }
  ]
}
```

That file is the edit point: rewrite `title` and `body` in any text editor and re-run `build.cjs`.
No capture has to be retaken to change a headline.

`capture.cjs` fills the titles from a fixed list, in order. If the order does not match what you
photographed, edit `run.json` — it is plain JSON, and the build only reads it.

## Sizes and why these ones

| Thing | Value | Why |
| --- | --- | --- |
| Output | 1080×1920 | The slot Google Play, Bazaar and Myket all accept for a phone screenshot. |
| Capture | 412×915 css at scale 2 → 824×1830 px | 412 is the most common Android width; ×2 is the minimum that survives an upscale to 1080 without softening. |
| Frame | headline panel on top, product picture below, brand strip at the bottom | Text that explains, picture that proves, brand that signs. |

The headline panel is opaque for the first ~470 px, then fades into the capture. That is deliberate:
the app draws its own title bar at the very top, and two titles in the same band read as a collage.
Putting the panel over it hides that band and leaves the first real content (a search field, a list,
a form) visible.

## Rules the build already checks

- **Every output is 1080×1920** — the script reads back each PNG's header and fails if any file is off.
- **No empty cards** — a missing capture stops the build with the path it expected.
- **Claim words** — `بهترین`, `اولین`, `تضمینی`, `۱۰۰٪` and similar words are reported as warnings,
  because review teams reject listings that make unverifiable claims.
- **Only crop from the top** — the bottom is the only edge that is cut, so a tap target or a button
  is never sliced in half.

## When the browser will not start

`chromium.cjs` prints what it tried:

```
! playwright-core could not start: executable doesn't exist at …/chrome-linux64/chrome
browser: @sparticuz/chromium
```

That line is normal on a container. On a bare Linux image the next failure is a missing shared
library; `CHROME_LIB_PATH=<dir with libnss3.so>` is passed into the browser's own environment (not
just the shell), which is the part that usually goes wrong. The Nomreh repo carries working
stand-ins in `tools/nss-stub/` — build them with `node tools/nss-stub/build.cjs /tmp/nss-stub` and
point `CHROME_LIB_PATH` at the result.

## Honest limits

This kit does not take screenshots of a site it cannot reach. It photographs the site from a machine
that can reach it — which is normally the developer's laptop or the person's own browser. The value
it adds is everything after that: numbering, titles, the 1080×1920 frame for three stores, and the
check that no image is the wrong size.
