/**
 * Create mode on a call: the agent directs shots, the generator renders them on the call's stage,
 * the recorder cuts each into a clip, and the workspace keeps the clips, the program, the overlays
 * and the exports. The page shows the workspace as a strip under the stage; every change sends it a
 * full `timeline` snapshot, and it asks for a clip's or an export's bytes (`create-play`) when it
 * wants to play or download one. See `../bridge-audio.ts` for the frames.
 */
import * as fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { composeExport, type OverlayPlace, overlaySceneProblem, renderExport, textOverlayScene } from "./export";
import { LtxScenesGenerator, type ScenePatch } from "./generator";
import { ShotRecorder } from "./recorder";
import { type Aspect, type Clip, type EditOp, type EditResult, type ExportJob, programSeconds, Workspace, type WorkspaceData } from "./workspace";

/**
 * The call host's socket may take no frame over 256 KiB from the bot (a larger one closes the bridge), so
 * every Create frame stays under it: `clip-data` carries this many bytes before base64 (213 KiB
 * after), and a timeline inlines thumbs, the newest clips' first, only while it stays under
 * TIMELINE_BUDGET.
 */
const CLIP_DATA_CHUNK = 160 * 1024;
const CLIP_DATA_GAP_MS = 50;
const TIMELINE_BUDGET = 224 * 1024;
/** LTX realtime's PCM: mono s16le. */
const PCM_RATE = 24_000;

/** The page's view of the workspace: all of it, each ready clip's thumb inline as a data URL. */
export type TimelineFrame = { type: "timeline"; on: boolean; seconds: number; clips: (Clip & { thumb?: string })[] } & Omit<WorkspaceData, "clips">;

/** What Create mode sends the page (`../bridge-audio.ts` documents them). */
export type CreateFrame =
	| TimelineFrame
	| { type: "clip-data"; id: string; kind: "clip" | "export"; seq: number; last: boolean; b64: string }
	/** `id`: the clip or export a refused `create-play` named. */
	| { type: "create-refused"; version: number; reason: string; id?: string };

export interface CreateHost {
	/** Writes a patch to the generator session's controls. */
	writeControls(patch: ScenePatch): void;
	/** Sends a frame to the call page (dropped when no page is attached). */
	send(frame: CreateFrame): void;
	/** A clip or export finished or failed: one line for the voice and the agent. */
	note(text: string): void;
}

export interface OverlaySpec {
	id?: string;
	label: string;
	start: number;
	seconds: number;
	/** A text overlay: these words, in the house style. */
	text?: string;
	place?: OverlayPlace;
	/** Or a whole HyperFrames scene file (a `<template>`) the agent wrote. */
	html?: string;
}

export class CreateSession {
	readonly workspace: Workspace;
	readonly generator: LtxScenesGenerator;
	readonly recorder: ShotRecorder;
	#host: CreateHost;
	#stopped = false;

	constructor(dir: string, title: string, host: CreateHost) {
		this.#host = host;
		this.workspace = Workspace.open(dir, title);
		this.generator = new LtxScenesGenerator(patch => host.writeControls(patch), {
			onStreaming: (id, at) => this.recorder.shotStreaming(id, at),
		});
		const caps = this.generator.caps;
		this.recorder = new ShotRecorder({
			fps: caps.fps,
			shotSeconds: caps.shotSeconds,
			sampleRate: PCM_RATE,
			clipFile: id => this.workspace.clipFile(id),
			thumbFile: id => this.workspace.thumbFile(id),
			onReady: (id, seconds) => {
				this.workspace.clipReady(id, seconds);
				const clip = this.workspace.data.clips.find(c => c.id === id);
				this.#host.note(`Clip ${id} "${clip?.label ?? ""}" is recorded (${seconds.toFixed(1)} s); the program runs ${programSeconds(this.workspace.data).toFixed(1)} s.`);
				this.sendTimeline();
			},
			onFailed: (id, error) => this.#clipFailed(id, error),
		});
	}

	/** Queues one shot: a clip in the workspace that records once the generator streams it. */
	shot(prompt: string, label: string): string {
		const id = this.workspace.nextId("clip");
		this.workspace.addClip({ id, label, prompt, generator: this.generator.id });
		this.generator.shot({ id, prompt });
		this.sendTimeline();
		return id;
	}

	edit(op: EditOp, version?: number): EditResult {
		const result = this.workspace.edit(op, version);
		if (!result.ok) this.#host.send({ type: "create-refused", version: this.workspace.version, reason: result.reason });
		this.sendTimeline();
		return result;
	}

	/** Adds or replaces an overlay; throws when the scene is not one HyperFrames can mount. */
	setOverlay(spec: OverlaySpec): string {
		const id = spec.id ?? this.workspace.nextId("overlay");
		if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error(`overlay id ${id}: lowercase letters, digits and dashes`);
		const html = spec.html ?? (spec.text ? textOverlayScene(id, spec.text, spec.place) : undefined);
		if (!html) throw new Error("an overlay needs text or html");
		const problem = overlaySceneProblem(id, html);
		if (problem) throw new Error(`overlay ${id}: ${problem}`);
		if (!(spec.seconds > 0) || !(spec.start >= 0)) throw new Error("an overlay needs start >= 0 and seconds > 0");
		fs.writeFileSync(this.workspace.overlayFile(id), html);
		this.workspace.setOverlay({ id, label: spec.label, start: spec.start, seconds: spec.seconds });
		this.sendTimeline();
		return id;
	}

	removeOverlay(id: string): boolean {
		const removed = this.workspace.removeOverlay(id);
		if (removed) this.sendTimeline();
		return removed;
	}

	/** Renders the program at `aspect`; resolves with the finished (or failed) export. */
	async export(aspect: Aspect): Promise<ExportJob> {
		const id = this.workspace.nextId("export");
		const job: ExportJob = { id, aspect, state: "rendering" };
		this.workspace.setExport(job);
		this.sendTimeline();
		try {
			const project = composeExport(this.workspace, aspect, id);
			const file = this.workspace.exportFile(id);
			await renderExport(project, file);
			Object.assign(job, { state: "ready", seconds: project.seconds, bytes: fs.statSync(file).size });
			this.#host.note(`Export ${id} (${aspect}, ${project.seconds.toFixed(1)} s) is ready to download on the call.`);
		} catch (error) {
			Object.assign(job, { state: "failed", error: error instanceof Error ? error.message : String(error) });
			this.#host.note(`Export ${id} (${aspect}) failed: ${job.error}`);
		}
		this.workspace.setExport(job);
		this.sendTimeline();
		return job;
	}

	/**
	 * The page wants a clip's or an export's bytes: `clip-data` frames, `last` on the final one, one
	 * per CLIP_DATA_GAP_MS so the call's control frames on the same socket are not held behind them.
	 */
	async play(id: string): Promise<void> {
		const clip = this.workspace.data.clips.find(c => c.id === id && c.state === "ready");
		const job = this.workspace.data.exports.find(e => e.id === id && e.state === "ready");
		const file = clip ? this.workspace.clipFile(id) : job ? this.workspace.exportFile(id) : undefined;
		if (!file || !fs.existsSync(file)) {
			this.#host.send({ type: "create-refused", version: this.workspace.version, reason: `no ready clip or export ${id}`, id });
			return;
		}
		const bytes = fs.readFileSync(file);
		const kind = clip ? "clip" : "export";
		const count = Math.max(1, Math.ceil(bytes.length / CLIP_DATA_CHUNK));
		for (let seq = 0; seq < count && !this.#stopped; seq++) {
			if (seq) await sleep(CLIP_DATA_GAP_MS);
			const b64 = bytes.subarray(seq * CLIP_DATA_CHUNK, (seq + 1) * CLIP_DATA_CHUNK).toString("base64");
			this.#host.send({ type: "clip-data", id, kind, seq, last: seq === count - 1, b64 });
		}
	}

	/** The whole workspace for the page, thumbs inline while they fit (the newest clips' first). */
	timeline(): TimelineFrame {
		const data = this.workspace.data;
		const frame: TimelineFrame = { type: "timeline", on: !this.#stopped, ...data, seconds: programSeconds(data) };
		let budget = TIMELINE_BUDGET - Buffer.byteLength(JSON.stringify(frame));
		frame.clips = data.clips
			.toReversed()
			.map(clip => {
				const file = this.workspace.thumbFile(clip.id);
				if (clip.state !== "ready" || !fs.existsSync(file)) return clip;
				const thumb = `data:image/jpeg;base64,${fs.readFileSync(file).toString("base64")}`;
				if (thumb.length + 12 > budget) return clip;
				budget -= thumb.length + 12;
				return { ...clip, thumb };
			})
			.toReversed();
		return frame;
	}

	sendTimeline(): void {
		this.#host.send(this.timeline());
	}

	/** The workspace in a few lines, for the agent's tool results. */
	describe(): string {
		const data = this.workspace.data;
		const byId = new Map(data.clips.map(c => [c.id, c]));
		const program = data.program.flatMap((id, i) => {
			const c = byId.get(id);
			return c ? [`  ${i + 1}. ${id} "${c.label}" ${c.state}, ${c.in.toFixed(2)}-${c.out.toFixed(2)} of ${c.seconds.toFixed(2)} s`] : [];
		});
		const others = data.clips.filter(c => !data.program.includes(c.id)).map(c => `  ${c.id} "${c.label}" ${c.state}${c.error ? ` (${c.error})` : ""}`);
		const overlays = data.overlays.map(o => `  ${o.id} "${o.label}" at ${o.start} s for ${o.seconds} s`);
		const exports = data.exports.map(e => `  ${e.id} ${e.aspect} ${e.state}${e.error ? ` (${e.error})` : ""}`);
		return [
			`Workspace "${data.title}" (${this.workspace.dir}), version ${data.version}, program ${programSeconds(data).toFixed(1)} s, ${this.generator.pending} shot(s) waiting to render.`,
			`Program:${program.length ? `\n${program.join("\n")}` : " empty"}`,
			...(others.length ? [`Not in the program:\n${others.join("\n")}`] : []),
			...(overlays.length ? [`Overlays:\n${overlays.join("\n")}`] : []),
			...(exports.length ? [`Exports:\n${exports.join("\n")}`] : []),
		].join("\n");
	}

	/** Create mode ends: shots still recording are dropped (the workspace keeps them as failed). */
	stop(): void {
		if (this.#stopped) return;
		this.#stopped = true;
		this.recorder.stop();
		for (const clip of this.workspace.data.clips) {
			if (clip.state === "recording") this.workspace.clipFailed(clip.id, "create mode ended before it recorded");
		}
		this.sendTimeline();
	}

	#clipFailed(id: string, error: string): void {
		this.workspace.clipFailed(id, error);
		this.#host.note(`Clip ${id} failed: ${error}`);
		this.sendTimeline();
	}
}
