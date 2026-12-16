// The agent's marks on the call page, in headless Chromium: the real CallRoom and call.css, on a call
// whose host is fakeHost.ts, showing a canvas stream as the bot's shared screen. Checks that a mark
// drawn at frame pixel (x, y) lands on that pixel of the letterboxed video, landscape (the computer's
// 1920x1080) and portrait (a browser frame shaped to a phone), at two window sizes; that the cursor's
// trail lands on its spot; and that clicks on a mark reach the stage under it, both watching and
// driving. Screenshots go to $OVERLAY_SHOTS (default: a temp directory).
//     CHROMIUM=/path/to/chrome node test/browser/overlay.mjs
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";
import { chromium } from "playwright-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const shots = process.env.OVERLAY_SHOTS ?? path.join(os.tmpdir(), "urun-live-overlay-shots");
/** How far, in CSS pixels, a mark may land from where the frame says it is. */
const TOLERANCE_PX = 1.5;

let dir;
let browser;
let page;

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "urun-live-overlay-"));
  await mkdir(shots, { recursive: true });
  // CallRoom's "./callHost" is fakeHost.ts; fakeHost's own import of the real module goes through.
  const fakeHost = path.join(here, "fakeHost.ts");
  await build({
    entryPoints: { harness: path.join(here, "harness.tsx") },
    bundle: true,
    // A classic script: Chromium loads no module scripts from file:// pages.
    format: "iife",
    jsx: "automatic",
    outdir: dir,
    logLevel: "warning",
    plugins: [
      {
        name: "fake-host",
        setup(b) {
          b.onResolve({ filter: /^\.\/callHost$/ }, (args) => (args.importer === fakeHost ? undefined : { path: fakeHost }));
        },
      },
    ],
  });
  await writeFile(
    path.join(dir, "index.html"),
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="harness.css"></head>' +
      '<body><div id="call"></div><script src="harness.js"></script></body></html>',
  );
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || undefined,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
  page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on("pageerror", (error) => console.error("page error:", error.message));
  page.on("console", (message) => message.type() === "error" && console.error("page console:", message.text()));
  await page.goto(pathToFileURL(path.join(dir, "index.html")).href);
  await page.waitForFunction(() => typeof window.notice === "function");
  await page.evaluate(() => {
    window.notice({ type: "ready" });
    window.notice({ type: "share", browser: true, computer: true });
    // What each press and click on the page lands on. The press is the element under the pointer;
    // the stage captures the pointer on a press, so the click that follows is the stage's.
    window.clicks = [];
    for (const type of ["pointerdown", "click"]) document.addEventListener(type, (event) => window.clicks.push([type, event.target]), true);
  });
});

after(async () => {
  await browser?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** Shares a `width` x `height` canvas as the bot's `source` screen, a "Send" button drawn at frame pixel (bx, by). */
async function share(source, width, height, bx, by) {
  await page.evaluate(
    ({ source, width, height, bx, by }) => {
      clearInterval(window.painter);
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const g = canvas.getContext("2d");
      const paint = () => {
        g.fillStyle = "#f1f5f9";
        g.fillRect(0, 0, width, height);
        g.fillStyle = "#0f172a";
        g.font = "600 48px sans-serif";
        g.fillText(source === "desktop" ? "The call's computer" : "The call's browser", 48, 96);
        g.fillStyle = "#2563eb";
        g.fillRect(bx - 110, by - 40, 220, 80);
        g.fillStyle = "#fff";
        g.textAlign = "center";
        g.fillText("Send", bx, by + 16);
        g.textAlign = "start";
      };
      paint();
      // A canvas stream sends a frame only when the canvas is drawn.
      window.painter = setInterval(paint, 100);
      window.notice({ type: "screen", on: true, source, title: source });
      window.notice({ type: "screen-stream", stream: canvas.captureStream(10) });
    },
    { source, width, height, bx, by },
  );
  await page.waitForFunction(
    ({ width, height }) => {
      const video = document.querySelector("video.oc-screen");
      return video?.videoWidth === width && video.videoHeight === height;
    },
    { width, height },
  );
}

/** Where frame pixel (x, y) shows on the page: the video's own letterboxed picture (object-fit: contain). */
async function onVideo(x, y) {
  return page.evaluate(
    ({ x, y }) => {
      const video = document.querySelector("video.oc-screen");
      const box = video.getBoundingClientRect();
      const scale = Math.min(box.width / video.videoWidth, box.height / video.videoHeight);
      const left = box.left + (box.width - video.videoWidth * scale) / 2;
      const top = box.top + (box.height - video.videoHeight * scale) / 2;
      return { x: left + x * scale, y: top + y * scale, scale };
    },
    { x, y },
  );
}

/** The centre and size of the first `selector` on the page. */
async function rectOf(selector) {
  return page.evaluate((selector) => {
    const r = document.querySelector(selector)?.getBoundingClientRect();
    return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, width: r.width, height: r.height } : null;
  }, selector);
}

function near(actual, expected, what) {
  assert.ok(Math.abs(actual - expected) <= TOLERANCE_PX, `${what}: ${actual.toFixed(2)} is not ${expected.toFixed(2)}`);
}

/** Circles frame pixel (x, y) and captions it, as the overlay tool does; checks it lands there and scales. */
async function circleLandsOn(x, y, diameter) {
  await page.evaluate(
    ({ x, y, diameter }) =>
      window.notice({
        type: "overlay",
        id: "send",
        overlay: { id: "send", shape: "circle", x, y, w: diameter, text: "Press Send", by: "agent" },
      }),
    { x, y, diameter },
  );
  await page.waitForSelector(".oc-mark[data-shape='circle'] circle");
  const want = await onVideo(x, y);
  const circle = await rectOf(".oc-mark[data-shape='circle'] circle");
  near(circle.x, want.x, "circle centre x");
  near(circle.y, want.y, "circle centre y");
  near(circle.width, diameter * want.scale, "circle diameter");
  const caption = await rectOf(".oc-pill[data-shape='circle']");
  const bottom = circle.top + circle.height;
  assert.ok(caption.top > bottom - TOLERANCE_PX, `the caption (top ${caption.top.toFixed(1)}) sits under the circle (bottom ${bottom.toFixed(1)})`);
  near(caption.x, want.x, "caption centred under the circle");
  return want;
}

/** Clicks the page at (x, y): the press must land on the shared screen's video, never on a mark, and the click on its stage. */
async function clickThrough(at) {
  const under = await page.evaluate(({ x, y }) => {
    const hit = document.elementFromPoint(x, y);
    return { overlay: !!hit?.closest(".oc-screenmap"), video: hit?.matches("video.oc-screen") ?? false };
  }, at);
  assert.deepEqual(under, { overlay: false, video: true }, "the top element under the mark is the video");
  await page.evaluate(() => (window.clicks.length = 0));
  // Two presses within the stage's double-tap window (300 ms) would zoom it.
  await page.waitForTimeout(350);
  await page.mouse.click(at.x, at.y);
  const landed = await page.evaluate(() => window.clicks.map(([type, target]) => `${type} ${target.className}`));
  assert.deepEqual(landed, ["pointerdown oc-screen", "click oc-stage oc-screenstage"], "the press reached the video, the click its stage");
}

describe("the agent's marks on the call page", () => {
  test("the computer (1920x1080): the circle and caption land on the button, and clicks pass through", async () => {
    await share("desktop", 1920, 1080, 1440, 810);
    const at = await circleLandsOn(1440, 810, 240);
    await clickThrough(at);

    // The trail: a dot glides to the spot about to be clicked, a ring closes on it, and both go.
    await page.evaluate(() => window.notice({ type: "trail", x: 0.75, y: 0.75 }));
    await page.waitForSelector(".oc-trail-dot");
    await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(shots, "computer-circle-caption-trail.png") });
    const dot = await rectOf(".oc-trail-dot");
    near(dot.x, at.x, "trail dot x");
    near(dot.y, at.y, "trail dot y");
    await clickThrough(at);
    await page.waitForTimeout(900);
    assert.equal(await page.locator(".oc-trail-dot, .oc-aim, .oc-trail").count(), 0, "nothing of the trail stays");

    // A smaller window: the video shrinks, and the mark with it.
    await page.setViewportSize({ width: 900, height: 900 });
    await page.waitForTimeout(100);
    const small = await onVideo(1440, 810);
    assert.ok(small.scale < at.scale, `the video is smaller (${small.scale} vs ${at.scale})`);
    const circle = await rectOf(".oc-mark[data-shape='circle'] circle");
    near(circle.x, small.x, "circle centre x after resize");
    near(circle.y, small.y, "circle centre y after resize");
    near(circle.width, 240 * small.scale, "circle diameter after resize");
    await page.screenshot({ path: path.join(shots, "computer-small-window.png") });
    await page.setViewportSize({ width: 1280, height: 800 });

    // ⚡'s next step: a trail and a ring on the control, the "Next" pill beside it. The ring fades within
    // 600 ms; the pill stays until the step clears it.
    await page.evaluate(() => {
      window.notice({ type: "overlay", id: "send", overlay: null });
      window.notice({ type: "trail", x: 0.75, y: 0.75 });
      window.notice({ type: "overlay", id: "fast-next", overlay: { id: "fast-next", shape: "circle", x: 1440, y: 810, w: 64, text: "Next: Send" } });
    });
    await page.waitForSelector(".oc-pill");
    await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(shots, "computer-fast-next.png") });
    const ring = await rectOf(".oc-mark[data-fleeting='true'] circle");
    const pill = await rectOf(".oc-pill");
    assert.ok(pill.top >= ring.top + ring.height, "the Next pill sits beside the ring, not over it");
    await page.waitForTimeout(400);
    const opacity = await page.evaluate(() => Number(getComputedStyle(document.querySelector(".oc-mark[data-fleeting='true']")).opacity));
    assert.ok(opacity < 0.05, `the ring is gone within 600 ms (opacity ${opacity})`);
    await page.evaluate(() => window.notice({ type: "overlay", id: "fast-next", overlay: null }));
    assert.equal(await page.locator(".oc-mark, .oc-pill").count(), 0, "nothing stays after the step");
  });

  test("the browser shaped to the caller's phone (720x1280): the circle and caption land on the button, and clicks pass through", async () => {
    // The browser's frame follows the caller's shape: a phone's window.
    await page.setViewportSize({ width: 390, height: 844 });
    await share("browser", 720, 1280, 360, 900);
    // A new source drops the last one's marks.
    assert.equal(await page.locator(".oc-mark").count(), 0);
    const at = await circleLandsOn(360, 900, 200);
    await clickThrough(at);

    // A caption that would run off the frame's bottom goes over its shape.
    await page.evaluate(() =>
      window.notice({ type: "overlay", id: "low", overlay: { id: "low", shape: "circle", x: 360, y: 1210, w: 100, text: "Menu", by: "agent" } }),
    );
    await page.waitForSelector(".oc-pill[data-place='above']");
    const ring = await rectOf(".oc-mark:nth-child(2) circle");
    const over = await rectOf(".oc-pill[data-place='above']");
    assert.ok(over.top + over.height <= ring.top + TOLERANCE_PX, "the caption sits over the circle");
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(shots, "browser-phone-circle-caption.png") });
    await page.evaluate(() => window.notice({ type: "overlay", id: "low", overlay: null }));
  });

  test("while the caller drives, a click on a mark goes to the bot's screen at that frame point", async () => {
    await page.evaluate(() => window.notice({ type: "control", human: true, source: "browser" }));
    const at = await onVideo(360, 900);
    await page.evaluate(() => (window.hostCalls.length = 0));
    await page.mouse.click(at.x, at.y);
    const downs = await page.evaluate(() =>
      window.hostCalls.filter(([name, [input]]) => name === "sendInput" && input.kind === "pointer" && input.action === "down").map(([, [input]]) => input),
    );
    assert.equal(downs.length, 1, "one press reached the bot");
    assert.ok(Math.abs(downs[0].x - 0.5) < 0.005 && Math.abs(downs[0].y - 900 / 1280) < 0.005, `pressed at ${downs[0].x}, ${downs[0].y}`);
    assert.equal(await page.locator(".oc-mark").count(), 1, "the mark stays while the caller drives");
    await page.evaluate(() => window.notice({ type: "control", human: false, source: "browser" }));
  });

  test("the caller's mark style menu", async () => {
    await page.click(".oc-mark-style");
    await page.click("[aria-label='Rose']");
    await page.click("[aria-label='Text size L']");
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".oc-mark")).color), "rgb(253, 164, 175)");
    await page.screenshot({ path: path.join(shots, "mark-style-menu.png") });
  });

  test("the share chrome: presenting with the agent working and its log at the bottom left, then the caller driving", async () => {
    await page.click("[aria-label='Agent\\'s colours']");
    await page.click("[aria-label='Text size M']");
    await page.click(".oc-mark-style");
    await page.setViewportSize({ width: 1280, height: 800 });
    await share("desktop", 1920, 1080, 1440, 810);
    await page.evaluate(() => {
      window.notice({ type: "agent", state: "working" });
      window.notice({ type: "activity", kind: "step", text: "Opening the compose window" });
      window.notice({ type: "activity", kind: "step", text: "Next: Compose" });
    });
    await page.waitForSelector(".oc-agent");
    await page.waitForTimeout(300);
    // The log, ⚡'s Next line last, keeps off the top of the shared page.
    const log = await rectOf(".oc-log");
    const stage = await rectOf(".oc-screenstage");
    assert.ok(log.top > stage.top + stage.height / 2, `the log (top ${log.top.toFixed(1)}) sits in the stage's lower half`);
    await page.screenshot({ path: path.join(shots, "chrome-presenting-working.png") });
    await page.evaluate(() => {
      window.notice({ type: "agent", state: "idle" });
      window.notice({ type: "control", human: true, source: "desktop" });
    });
    await page.waitForSelector(".oc-take-control[data-driving='true']");
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(shots, "chrome-driving.png") });
    await page.evaluate(() => window.notice({ type: "control", human: false, source: "desktop" }));
  });
});
