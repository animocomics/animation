# Tasko — how the store images get made

This is the answer to "the live site cannot be opened from here, so there are no real screenshots".
That is true of *this* machine. It is not true of the browser on the desk of whoever owns the site,
and the kit does not need anything more than that browser.

Short version, for a developer:

```sh
git clone https://github.com/animocomics/animation
cd animation && npm i --no-save playwright          # one download, ~120 MB

node tools/store-kit/capture.cjs \
  --profile tools/store-kit/profiles/tasko.json \
  --out ~/Downloads/tasko-run
# a real browser opens on https://tasko.arounidea.com — log in yourself,
# open the first screen you want, press Enter; repeat per screen; type q to stop

node tools/store-kit/build.cjs \
  --run ~/Downloads/tasko-run \
  --profile tools/store-kit/profiles/tasko.json
```

Result, in `~/Downloads/tasko-run/store-out/`:

```
google/01-google-1080x1920.png …    Google Play
bazaar/01-bazaar-1080x1920.png …    Café Bazaar
myket/01-myket-1080x1920.png …      Myket
preview-google.png …                the whole set side by side
manifest.json                       which capture became which file
```

Every file is verified to be exactly 1080×1920 before the build reports success.

## What "the same thing as Nomreh" actually means

For Nomreh the work was capture → frame → check. The kit keeps that order and takes the product out
of the code:

| Was hard-coded for Nomreh | Now comes from a profile |
| --- | --- |
| name, tagline, mark letter | `profiles/tasko.json` → `brand` |
| the four colours of the frame | same file |
| which page gets which Persian title | `titles`, in order |
| how tall the headline panel is | `presets`, merged over the defaults |

`profiles/nomreh.json` and `profiles/tasko.json` sit side by side, so the two products are built by
the same command with a different `--profile`.

## The titles

`profiles/tasko.json` ships with placeholders written for a city-services product: ورود، داشبورد،
ثبت درخواست، پیگیری، نقشه، پرداخت, and so on. They are placeholders in one specific sense — nobody
has looked at Tasko's screens yet. The build does not care; it only needs a string.

So there are two ways to get real titles, and both take minutes:

1. **Write them from what you know.** Open the file, replace each pair. Re-run the build. The images
   are rebuilt from the same captures — no re-shooting.
2. **Let the capture name them.** `capture.cjs` fills `run.json` with the title list in order; if
   the order you photographed differs, edit `run.json` (plain JSON) instead of the profile.

A title that is wrong is a two-second fix, not a reshoot. That is the whole reason the text lives in
a file and not in the picture.

## The brand

`profiles/tasko.json` currently uses `#0d322d` (deep green) with a lime accent — the Nomreh palette,
chosen because it is known to read well on a phone and it does not fight the screenshots. The real
Tasko palette is one edit away:

```json
"brand": { "dark": "#14243a", "lime": "#7cc4ff", "ink": "#f4f8ff", "sub": "#cfe0f2" }
```

`dark` fills the panel and the bottom strip, `lime` the small accents (the pill, the mark, the frame
line), `ink` the headline, `sub` the description. Nothing else in the frame is coloured.

## If the first command complains

- **`executable doesn't exist`** — `npx playwright install chromium`, then run again.
- **`libnspr4.so: cannot open shared object file`** — a bare Linux image without NSS. Build the
  stand-ins in this repo (`node tools/nss-stub/build.cjs /tmp/nss-stub`) and pass
  `CHROME_LIB_PATH=/tmp/nss-stub`; the kit forwards it into the browser's own environment, which is
  the part that usually gets missed.
- **login page never finishes loading** — the network blocks the site. Capture on a machine that can
  reach it; nothing in the kit will get around a firewall.

## What not to do

- Do not paste captures sent through a chat window into a phone screenshot. The images need to be the
  raw files, at their original size.
- Do not add a second headline in an image editor. The frame already carries one; two headlines is
  the fastest way to make a listing look homemade.
- Do not write "بهترین" or "۱۰۰٪". The build prints a warning for those words because review teams
  reject listings that make claims they cannot verify.
