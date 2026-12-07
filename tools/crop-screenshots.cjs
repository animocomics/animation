/**
 * Cuts the very tall pages down to the part worth showing.
 *
 * `/reports` renders a full class report — nearly twice the screen height. A full-page capture of it
 * is mostly whitespace at presentation scale, so the deck shows the first screen and this script
 * keeps the rest available as `-full` files.
 *
 *   node tools/crop-screenshots.cjs
 */
const fs = require("node:fs");
const path = require("node:path");
const { chromium: browser } = require("playwright-core");
const { default: chromium } = require("@sparticuz/chromium");

const DIR = path.join(__dirname, "..", "presentation", "screenshots");
const LIB_PATH = process.env.CHROME_LIB_PATH || "";
/* name → how much of the page to keep, in CSS pixels, measured from the top. */
const LIMITS = { "05-reports": 900 };

(async () => {
  const instance = await browser.launch({
    executablePath: await chromium.executablePath(),
    args: chromium.args,
    headless: true,
    env: LIB_PATH ? { ...process.env, LD_LIBRARY_PATH: LIB_PATH } : process.env,
  });
  const page = await instance.newPage({ viewport: { width: 2880, height: 1800 } });

  for (const [name, height] of Object.entries(LIMITS)) {
    const file = path.join(DIR, `${name}.png`);
    if (!fs.existsSync(file)) continue;
    const full = path.join(DIR, `${name}-full.png`);
    if (!fs.existsSync(full)) fs.copyFileSync(file, full);
    const dataUrl = `data:image/png;base64,${fs.readFileSync(full).toString("base64")}`;
    await page.setContent(
      `<style>html,body{margin:0;background:#f5f7f4}#c{display:block;width:2880px;height:${height * 2}px;overflow:hidden}
       #c img{display:block;width:2880px}</style><div id="c"><img src="${dataUrl}"></div>`,
      { waitUntil: "load" },
    );
    await page.evaluate(() => document.fonts.ready);
    /* Screenshot the trimmed PNG itself: element screenshots of a data-URL image were coming back
     * with the element's own box but the page's background filling the rest. */
    await page.setViewportSize({ width: 2880, height: height * 2 });
    await page.screenshot({ path: file, fullPage: false });
    console.log(`${name}.png → 2880×${height * 2} (full page kept as ${path.basename(full)})`);
  }

  await instance.close();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
