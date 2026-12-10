/**
 * Create mode's export: the workspace's program and overlays as a HyperFrames project, rendered to
 * an mp4 at one of the three ad shapes. The project is derived, never edited: `exports/<id>/` gets a
 * root `index.html` (each program clip a `<video>` at its program time, cropped to the canvas, each
 * overlay a sub-composition above them) plus copies of the clips and overlay scenes, and the
 * HyperFrames CLI renders it. workspace.json stays the one edit model; a later export of the same
 * program builds a fresh project.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { findChromium } from "../screen";
import { run } from "./run";
import { ASPECTS, type Aspect, programClips, type Workspace } from "./workspace";

/** The HyperFrames CLI release renders run with; an unattended render pins it. */
export const HYPERFRAMES_VERSION = "0.10.32";
const RENDER_TIMEOUT_MS = 20 * 60_000;

export type OverlayPlace = "top" | "center" | "bottom";

function escapeHtml(text: string): string {
	return text.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);
}

/**
 * A text overlay's scene file: bold centered type that rises in over its first 0.4 s. Sized in
 * `vmin`, so the same file reads at every aspect.
 */
export function textOverlayScene(id: string, text: string, place: OverlayPlace = "bottom"): string {
	const position = { top: "top: 10%;", center: "top: 50%; transform: translateY(-50%);", bottom: "bottom: 12%;" }[place];
	return `<template>
  <style>
    #${id}-text {
      position: absolute; left: 8%; right: 8%; ${position}
      color: #fff; font-family: Inter, "Helvetica Neue", Arial, sans-serif; font-weight: 900;
      font-size: 7vmin; line-height: 1.08; text-align: center; letter-spacing: -0.01em;
      text-shadow: 0 0.4vmin 2.4vmin rgba(0, 0, 0, 0.65);
    }
  </style>
  <div id="${id}-root" data-composition-id="${id}" data-width="1920" data-height="1080">
    <div id="${id}-text">${escapeHtml(text)}</div>
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.fromTo("#${id}-text", { opacity: 0, y: 40 }, { opacity: 1, y: 0, duration: 0.4, ease: "power3.out" }, 0);
    window.__timelines["${id}"] = tl;
  </script>
</template>
`;
}

/** Why an agent-written scene file cannot be an overlay, or undefined when it can. */
export function overlaySceneProblem(id: string, html: string): string | undefined {
	if (!/^\s*<template[\s>]/i.test(html)) return "a scene file is wrapped in <template>";
	if (!html.includes(`data-composition-id="${id}"`)) return `its root needs data-composition-id="${id}"`;
	if (!html.includes(`window.__timelines["${id}"]`)) return `it registers its timeline as window.__timelines["${id}"]`;
	return undefined;
}

/** The scene file with its root sized to the export's canvas. */
function sizedScene(id: string, html: string, width: number, height: number): string {
	const root = new RegExp(`<[a-z]+[^>]*data-composition-id="${id}"[^>]*>`, "i");
	return html.replace(root, tag =>
		tag
			.replace(/\sdata-(width|height)="[^"]*"/g, "")
			.replace(`data-composition-id="${id}"`, `data-composition-id="${id}" data-width="${width}" data-height="${height}"`),
	);
}

export interface ComposedExport {
	dir: string;
	/** The program's running time, seconds. */
	seconds: number;
	width: number;
	height: number;
}

/** Writes the HyperFrames project for the workspace's program at `aspect` into `exports/<jobId>/`. */
export function composeExport(workspace: Workspace, aspect: Aspect, jobId: string): ComposedExport {
	const { width, height } = ASPECTS[aspect];
	const clips = programClips(workspace.data);
	if (!clips.length) throw new Error("the program has no ready clips");
	const dir = workspace.exportDir(jobId);
	fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
	fs.mkdirSync(path.join(dir, "compositions"), { recursive: true });

	const layers: string[] = [];
	let at = 0;
	clips.forEach((clip, i) => {
		fs.copyFileSync(workspace.clipFile(clip.id), path.join(dir, "assets", `${clip.id}.mp4`));
		const seconds = clip.out - clip.in;
		layers.push(
			`      <video id="${clip.id}" class="clip shot" src="assets/${clip.id}.mp4" data-start="${at.toFixed(3)}" data-duration="${seconds.toFixed(3)}" data-media-start="${clip.in.toFixed(3)}" data-track-index="0" data-has-audio="true" playsinline style="z-index: ${i + 1}"></video>`,
		);
		at += seconds;
	});
	const total = at;
	for (const overlay of workspace.data.overlays) {
		const start = Math.min(overlay.start, total);
		const seconds = Math.min(overlay.seconds, total - start);
		const scene = workspace.overlayFile(overlay.id);
		if (seconds <= 0 || !fs.existsSync(scene)) continue;
		fs.writeFileSync(path.join(dir, "compositions", `${overlay.id}.html`), sizedScene(overlay.id, fs.readFileSync(scene, "utf8"), width, height));
		layers.push(
			`      <div id="${overlay.id}" data-composition-id="${overlay.id}" data-composition-src="compositions/${overlay.id}.html" data-start="${start.toFixed(3)}" data-duration="${seconds.toFixed(3)}" data-track-index="1" data-track-kind="graphics" data-width="${width}" data-height="${height}" style="z-index: 1000"></div>`,
		);
	}

	fs.writeFileSync(
		path.join(dir, "index.html"),
		`<!doctype html>
<html>
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${width}, height=${height}" />
    <title>${escapeHtml(workspace.data.title)}</title>
    <script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>
    <style>
      * { margin: 0; padding: 0; box-sizing: border-box; }
      html, body { width: ${width}px; height: ${height}px; overflow: hidden; background: #000; }
      #root { position: relative; width: 100%; height: 100%; }
      .shot { position: absolute; left: 0; top: 0; width: ${width}px; height: ${height}px; object-fit: cover; object-position: 50% 50%; }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="${total.toFixed(3)}" data-width="${width}" data-height="${height}">
${layers.join("\n")}
    </div>
    <script>
      const tl = gsap.timeline({ paused: true });
      window.__timelines["main"] = tl;
    </script>
  </body>
</html>
`,
	);
	return { dir, seconds: total, width, height };
}

/** Renders a composed project to `out` and checks the file is the canvas and length it should be. */
export async function renderExport(project: ComposedExport, out: string): Promise<void> {
	const tmp = `${out}.tmp.mp4`;
	// HyperFrames refuses its own Chrome download under a home other accounts can write, so it renders
	// with the Chromium the call's browser share uses.
	const chrome = process.env.HYPERFRAMES_BROWSER_PATH || findChromium();
	await run("npx", ["--yes", `hyperframes@${HYPERFRAMES_VERSION}`, "render", "--quality", "delivery", "-o", tmp], {
		cwd: project.dir,
		env: chrome ? { ...process.env, HYPERFRAMES_BROWSER_PATH: chrome } : undefined,
		timeoutMs: RENDER_TIMEOUT_MS,
	});
	const probe = JSON.parse(
		await run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "json", tmp], { timeoutMs: 30_000 }),
	) as { streams?: { codec_type?: string; width?: number; height?: number }[]; format?: { duration?: string } };
	const video = probe.streams?.find(s => s.codec_type === "video");
	const seconds = Number(probe.format?.duration);
	if (video?.width !== project.width || video?.height !== project.height) {
		throw new Error(`render is ${video?.width}x${video?.height}, not ${project.width}x${project.height}`);
	}
	if (!(Math.abs(seconds - project.seconds) < 0.5)) throw new Error(`render runs ${seconds} s, not ${project.seconds.toFixed(2)} s`);
	if (!probe.streams?.some(s => s.codec_type === "audio")) throw new Error("render has no audio");
	fs.renameSync(tmp, out);
}
