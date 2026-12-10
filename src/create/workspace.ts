/**
 * Create mode's workspace: the clips a call has recorded, the program (the cut, in order, each clip
 * with its in and out points), the overlays the agent wrote and the exports rendered from them. One
 * directory per workspace (`<cwd>/create/<slug>/`): `workspace.json` is the state, `clips/` the
 * recorded mp4s and their thumbs, `overlays/` HyperFrames scene files, `exports/` the renders.
 *
 * omp is the only writer. Every change, the agent's tools or a caller's edit, is one op applied here
 * and bumps `version`; an edit naming an older version is refused, so two editors never overwrite
 * each other unseen. Each change is saved before it is announced (write to a temp file, rename).
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** Export canvases: the three ad shapes. */
export const ASPECTS = {
	"16:9": { width: 1920, height: 1080 },
	"1:1": { width: 1080, height: 1080 },
	"9:16": { width: 1080, height: 1920 },
} as const;
export type Aspect = keyof typeof ASPECTS;

export function isAspect(value: unknown): value is Aspect {
	return typeof value === "string" && Object.hasOwn(ASPECTS, value);
}

export type ClipState = "recording" | "ready" | "failed";

export interface Clip {
	id: string;
	/** A short name the strip shows ("Scene 2: the cafe"). */
	label: string;
	/** The prompt the generator rendered it from. */
	prompt: string;
	/** The generator that made it (`ltx-realtime`). */
	generator: string;
	state: ClipState;
	/** The recorded length, seconds (0 while recording). */
	seconds: number;
	/** The program's in and out points within the clip, seconds. */
	in: number;
	out: number;
	error?: string;
}

export interface Overlay {
	id: string;
	label: string;
	/** Program time it shows from, and for how long, seconds. */
	start: number;
	seconds: number;
}

export type ExportState = "rendering" | "ready" | "failed";

export interface ExportJob {
	id: string;
	aspect: Aspect;
	state: ExportState;
	/** The rendered length, seconds, and the file's size. */
	seconds?: number;
	bytes?: number;
	error?: string;
}

export interface WorkspaceData {
	version: number;
	title: string;
	clips: Clip[];
	/** Clip ids in program order: the cut an export renders. */
	program: string[];
	overlays: Overlay[];
	exports: ExportJob[];
}

export type EditOp =
	| { kind: "move"; clip: string; to: number }
	| { kind: "trim"; clip: string; in: number; out: number }
	| { kind: "delete"; clip: string };

export type EditResult = { ok: true } | { ok: false; reason: string };

/** Shortest a trimmed clip may run: one frame at 24 fps is not a shot. */
export const MIN_CLIP_SECONDS = 0.5;

/** Parses an edit op from a page frame or a tool call; undefined for anything malformed. */
export function parseEditOp(value: unknown): EditOp | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const op = value as Record<string, unknown>;
	if (typeof op.clip !== "string") return undefined;
	if (op.kind === "move" && Number.isInteger(op.to)) return { kind: "move", clip: op.clip, to: op.to as number };
	if (op.kind === "trim" && typeof op.in === "number" && typeof op.out === "number") {
		return { kind: "trim", clip: op.clip, in: op.in, out: op.out };
	}
	if (op.kind === "delete") return { kind: "delete", clip: op.clip };
	return undefined;
}

/** Applies one edit to `data` in place, or says why it cannot. Does not bump the version. */
export function applyEdit(data: WorkspaceData, op: EditOp): EditResult {
	const clip = data.clips.find(c => c.id === op.clip);
	if (!clip) return { ok: false, reason: `no clip ${op.clip}` };
	switch (op.kind) {
		case "move": {
			const from = data.program.indexOf(op.clip);
			if (from < 0) return { ok: false, reason: `clip ${op.clip} is not in the program` };
			const to = Math.max(0, Math.min(op.to, data.program.length - 1));
			data.program.splice(from, 1);
			data.program.splice(to, 0, op.clip);
			return { ok: true };
		}
		case "trim": {
			if (clip.state !== "ready") return { ok: false, reason: `clip ${op.clip} is ${clip.state}` };
			const start = Math.max(0, op.in);
			const end = Math.min(clip.seconds, op.out);
			if (end - start < MIN_CLIP_SECONDS) return { ok: false, reason: `a clip keeps at least ${MIN_CLIP_SECONDS} s` };
			clip.in = round(start);
			clip.out = round(end);
			return { ok: true };
		}
		case "delete":
			data.clips = data.clips.filter(c => c.id !== op.clip);
			data.program = data.program.filter(id => id !== op.clip);
			return { ok: true };
	}
}

/** The program's clips, in order, ready ones only (a recording or failed clip renders nothing). */
export function programClips(data: WorkspaceData): Clip[] {
	const byId = new Map(data.clips.map(c => [c.id, c]));
	return data.program.flatMap(id => {
		const clip = byId.get(id);
		return clip?.state === "ready" ? [clip] : [];
	});
}

/** The program's running time, seconds. */
export function programSeconds(data: WorkspaceData): number {
	return round(programClips(data).reduce((sum, c) => sum + (c.out - c.in), 0));
}

function round(seconds: number): number {
	return Math.round(seconds * 1000) / 1000;
}

/** A filesystem-safe slug of a title. */
export function slugify(title: string): string {
	return (
		title
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 48) || "untitled"
	);
}

export class Workspace {
	readonly dir: string;
	#data: WorkspaceData;
	#seq: number;

	private constructor(dir: string, data: WorkspaceData) {
		this.dir = dir;
		this.#data = data;
		const ids = [...data.clips.map(c => c.id), ...data.overlays.map(o => o.id), ...data.exports.map(e => e.id)];
		this.#seq = Math.max(0, ...ids.map(id => Number(id.replace(/^\D+/, "")) || 0));
	}

	/** Opens the workspace in `dir`, or starts an empty one titled `title` there. */
	static open(dir: string, title: string): Workspace {
		fs.mkdirSync(path.join(dir, "clips"), { recursive: true });
		fs.mkdirSync(path.join(dir, "overlays"), { recursive: true });
		fs.mkdirSync(path.join(dir, "exports"), { recursive: true });
		const file = path.join(dir, "workspace.json");
		if (fs.existsSync(file)) {
			const data = JSON.parse(fs.readFileSync(file, "utf8")) as WorkspaceData;
			// A clip that was recording when omp stopped will never finish.
			for (const clip of data.clips) {
				if (clip.state === "recording") Object.assign(clip, { state: "failed", error: "recording interrupted" });
			}
			for (const job of data.exports) {
				if (job.state === "rendering") Object.assign(job, { state: "failed", error: "render interrupted" });
			}
			return new Workspace(dir, data);
		}
		const workspace = new Workspace(dir, { version: 0, title, clips: [], program: [], overlays: [], exports: [] });
		workspace.#save();
		return workspace;
	}

	get data(): Readonly<WorkspaceData> {
		return this.#data;
	}

	get version(): number {
		return this.#data.version;
	}

	clipFile(id: string): string {
		return path.join(this.dir, "clips", `${id}.mp4`);
	}

	thumbFile(id: string): string {
		return path.join(this.dir, "clips", `${id}.jpg`);
	}

	overlayFile(id: string): string {
		return path.join(this.dir, "overlays", `${id}.html`);
	}

	exportDir(id: string): string {
		return path.join(this.dir, "exports", id);
	}

	exportFile(id: string): string {
		return path.join(this.dir, "exports", `${id}.mp4`);
	}

	/** A new id with `prefix` (`clip`, `overlay`, `export`), unique in this workspace. */
	nextId(prefix: string): string {
		this.#seq += 1;
		return `${prefix}${this.#seq}`;
	}

	/** One caller or agent edit; `version`, when given, must be the current one. */
	edit(op: EditOp, version?: number): EditResult {
		if (version !== undefined && version !== this.#data.version) {
			return { ok: false, reason: `stale version ${version}, now ${this.#data.version}` };
		}
		const result = applyEdit(this.#data, op);
		if (result.ok) this.#commit();
		return result;
	}

	/** A clip starts recording; it joins the program's end once it is ready. */
	addClip(clip: Pick<Clip, "id" | "label" | "prompt" | "generator">): void {
		this.#data.clips.push({ ...clip, state: "recording", seconds: 0, in: 0, out: 0 });
		this.#commit();
	}

	clipReady(id: string, seconds: number): void {
		const clip = this.#data.clips.find(c => c.id === id);
		if (!clip) return;
		Object.assign(clip, { state: "ready", seconds: round(seconds), in: 0, out: round(seconds) });
		delete clip.error;
		if (!this.#data.program.includes(id)) this.#data.program.push(id);
		this.#commit();
	}

	clipFailed(id: string, error: string): void {
		const clip = this.#data.clips.find(c => c.id === id);
		if (!clip) return;
		Object.assign(clip, { state: "failed", error });
		this.#commit();
	}

	/** Adds or replaces an overlay's timing (its scene file is written by the caller of this). */
	setOverlay(overlay: Overlay): void {
		const i = this.#data.overlays.findIndex(o => o.id === overlay.id);
		if (i >= 0) this.#data.overlays[i] = overlay;
		else this.#data.overlays.push(overlay);
		this.#commit();
	}

	removeOverlay(id: string): boolean {
		const before = this.#data.overlays.length;
		this.#data.overlays = this.#data.overlays.filter(o => o.id !== id);
		if (this.#data.overlays.length === before) return false;
		this.#commit();
		return true;
	}

	setExport(job: ExportJob): void {
		const i = this.#data.exports.findIndex(e => e.id === job.id);
		if (i >= 0) this.#data.exports[i] = job;
		else this.#data.exports.push(job);
		this.#commit();
	}

	#commit(): void {
		this.#data.version += 1;
		this.#save();
	}

	#save(): void {
		const file = path.join(this.dir, "workspace.json");
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(this.#data, null, "\t")}\n`);
		fs.renameSync(tmp, file);
	}
}
