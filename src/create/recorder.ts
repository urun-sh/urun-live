/**
 * Records Create mode's shots out of the generator's live stream. The stream is one continuous run
 * of H.264 access units and PCM (the frames the caller sees), so the recorder keeps the last
 * BUFFER_MS of both with their arrival times and cuts each shot out once it has fully streamed:
 *
 *   - start: the scene cut. Every shot is a new scene (the generator bumps `cut`), so ffmpeg's scene
 *     score finds its first frame within CUT_SEARCH_MS of the shot's `streaming` status. With no cut
 *     there (the stream was idle, or the scenes look alike) it is the first frame after a gap, else
 *     the keyframe nearest the status plus FALLBACK_LAG_MS (frames trail the status by 0.7-1.1 s).
 *   - end: the shot's frame count (121) later, or the next scene cut if that comes first (the runtime
 *     starts the next shot as soon as it is denoised, which can cut this one short).
 *
 * Arrival times only find the start. The span itself is counted in frames and the audio in samples
 * from the start: the stream arrives unevenly (bursts faster than 24 fps, stalls of seconds), so a
 * span of arrival time holds too many frames or too few. A frame the tap lost on the way is just
 * missing; the clip is the frames received, each one output frame. ffmpeg re-encodes the span from
 * the keyframe before the start with its audio into an mp4 with a keyframe every second, so the page
 * and the export can seek it.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "./run";

/** How much of the stream is kept: the longest a shot can wait to be cut, with room. */
const BUFFER_MS = 45_000;
/** A shot's first frame arrives this long after its `streaming` status, at most. */
const CUT_SEARCH_MS = 2_500;
const FALLBACK_LAG_MS = 900;
/** A stream silent this long before the status was idle: the shot's first frame starts it. */
const IDLE_GAP_MS = 1_000;
/** ffmpeg's scene score above which two frames are different shots. */
const SCENE_THRESHOLD = 0.3;
/** Waited past the shot's end before cutting it, for late frames. */
const SETTLE_MS = 1_000;

interface Frame {
	t: number;
	au: Buffer;
	key: boolean;
}

interface Pcm {
	t: number;
	pcm: Buffer;
}

export interface RecorderOptions {
	fps: number;
	/** Each shot's length, seconds. */
	shotSeconds: number;
	/** The PCM's sample rate (mono s16le). */
	sampleRate: number;
	clipFile(id: string): string;
	thumbFile(id: string): string;
	onReady(id: string, seconds: number): void;
	onFailed(id: string, error: string): void;
}

/** Whether an Annex-B access unit holds an IDR slice (NAL type 5). */
export function isKeyframe(au: Uint8Array): boolean {
	for (let i = 0; i + 3 < au.length; i++) {
		if (au[i] !== 0 || au[i + 1] !== 0) continue;
		const nal = au[i + 2] === 1 ? au[i + 3] : au[i + 2] === 0 && au[i + 3] === 1 ? au[i + 4] : undefined;
		if (nal !== undefined && (nal & 0x1f) === 5) return true;
	}
	return false;
}

/**
 * Where a shot starts and ends, as indexes into `frames` (end exclusive), from its `streaming` status
 * time and the decoded-frame offsets (from `frames[from]`) ffmpeg scored as scene cuts. Pure, so the
 * rule is testable without ffmpeg.
 */
export function shotSpan(
	frames: readonly { t: number; key: boolean }[],
	at: number,
	from: number,
	cuts: readonly number[],
	shotMs: number,
	fps: number,
): { start: number; end: number } | undefined {
	let start = -1;
	for (const offset of cuts) {
		const i = from + offset;
		if (i < frames.length && frames[i].t >= at && frames[i].t <= at + CUT_SEARCH_MS) {
			start = i;
			break;
		}
	}
	if (start < 0) {
		const first = frames.findIndex(f => f.t >= at);
		if (first < 0) return undefined;
		const idle = first === 0 || frames[first].t - frames[first - 1].t >= IDLE_GAP_MS;
		if (idle) start = first;
		else {
			let best = -1;
			for (let i = first; i < frames.length && frames[i].t <= at + CUT_SEARCH_MS; i++) {
				if (frames[i].key && (best < 0 || Math.abs(frames[i].t - at - FALLBACK_LAG_MS) < Math.abs(frames[best].t - at - FALLBACK_LAG_MS))) best = i;
			}
			if (best < 0) return undefined;
			start = best;
		}
	}
	// The next shot's cut ends this one; one within the first half second is the same cut seen twice.
	const next = cuts.map(offset => from + offset).find(i => i > start + fps / 2);
	const end = Math.min(start + Math.round((shotMs * fps) / 1000), next ?? frames.length, frames.length);
	return { start, end };
}

export class ShotRecorder {
	#options: RecorderOptions;
	#frames: Frame[] = [];
	#pcm: Pcm[] = [];
	#timers = new Map<string, NodeJS.Timeout>();
	#stopped = false;

	constructor(options: RecorderOptions) {
		this.#options = options;
	}

	pushH264(au: Uint8Array, t = Date.now()): void {
		this.#frames.push({ t, au: Buffer.from(au), key: isKeyframe(au) });
		this.#trim(t);
	}

	pushAudio(pcm: Uint8Array, t = Date.now()): void {
		this.#pcm.push({ t, pcm: Buffer.from(pcm) });
	}

	/** Shots the recorder still has to cut. */
	get pending(): number {
		return this.#timers.size;
	}

	/** The generator says shot `id` started streaming at `at`; it is cut once it has all arrived. */
	shotStreaming(id: string, at: number): void {
		const wait = at + CUT_SEARCH_MS + this.#options.shotSeconds * 1000 + SETTLE_MS - Date.now();
		this.#timers.set(
			id,
			setTimeout(() => {
				void this.cut(id, at).finally(() => this.#timers.delete(id));
			}, Math.max(0, wait)),
		);
	}

	/** Cuts shot `id` (streaming since `at`) out of the buffer into its clip file and thumb. */
	async cut(id: string, at: number): Promise<void> {
		const frames = this.#frames;
		try {
			// Decode from the keyframe before the status, so the first frames scored are whole.
			let from = frames.findIndex(f => f.t >= at);
			if (from < 0) throw new Error("no video arrived for the shot");
			while (from > 0 && !frames[from].key) from--;
			// Scored through the shot's end too: the next shot's cut can come before its length is up.
			let to = from;
			while (to < frames.length && frames[to].t <= at + CUT_SEARCH_MS + this.#options.shotSeconds * 1000) to++;
			const cuts = await this.#sceneCuts(frames.slice(from, to));
			const span = shotSpan(frames, at, from, cuts, this.#options.shotSeconds * 1000, this.#options.fps);
			if (!span) throw new Error("the shot's frames did not arrive");
			let key = span.start;
			while (key > 0 && !frames[key].key) key--;
			if (!frames[key].key) throw new Error("no keyframe before the shot");
			const count = span.end - span.start;
			const seconds = count / this.#options.fps;
			// The shot's audio is the PCM from its first frame on, as many samples as its frames last.
			const t0 = frames[span.start].t;
			const audio = Buffer.concat(this.#pcm.filter(p => p.t >= t0).map(p => p.pcm)).subarray(0, Math.round(seconds * this.#options.sampleRate) * 2);
			await this.#mux(id, frames.slice(key, span.end), span.start - key, audio);
			if (!this.#stopped) this.#options.onReady(id, seconds);
		} catch (error) {
			if (!this.#stopped) this.#options.onFailed(id, error instanceof Error ? error.message : String(error));
		}
	}

	/** Shots still waiting are dropped; nothing is reported after this. */
	stop(): void {
		this.#stopped = true;
		for (const timer of this.#timers.values()) clearTimeout(timer);
		this.#timers.clear();
		this.#frames = [];
		this.#pcm = [];
	}

	#trim(now: number): void {
		const keep = now - BUFFER_MS;
		if (!this.#frames.length || this.#frames[0].t >= keep - 5_000) return;
		this.#frames = this.#frames.filter(f => f.t >= keep);
		this.#pcm = this.#pcm.filter(p => p.t >= keep);
	}

	/** Decoded-frame offsets in `frames` (from a keyframe) ffmpeg scores as the start of a new scene. */
	async #sceneCuts(frames: Frame[]): Promise<number[]> {
		if (!frames.length) return [];
		const out = await run(
			"ffmpeg",
			[
				"-hide_banner", "-loglevel", "error", "-f", "h264", "-i", "pipe:0",
				// Timestamps from the frame count: pts_time * fps is then the frame's index in `frames`.
				"-vf", `setpts=N/(${this.#options.fps}*TB),select='gt(scene,${SCENE_THRESHOLD})',metadata=print:file=-`, "-an", "-f", "null", "-",
			],
			{ input: Buffer.concat(frames.map(f => f.au)), timeoutMs: 60_000 },
		);
		return [...out.matchAll(/\bpts_time:([\d.]+)/g)].map(m => Math.round(Number(m[1]) * this.#options.fps));
	}

	/** Muxes `frames` minus the first `skip` (decoded only to reach the shot's first frame), one output frame each. */
	async #mux(id: string, frames: Frame[], skip: number, audio: Buffer): Promise<void> {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "urun-create-"));
		try {
			const pcm = path.join(dir, "audio.pcm");
			fs.writeFileSync(pcm, audio);
			const file = this.#options.clipFile(id);
			const tmp = `${file}.tmp.mp4`;
			const fps = String(this.#options.fps);
			const count = frames.length - skip;
			const seconds = count / this.#options.fps;
			const rate = String(this.#options.sampleRate);
			// Every clip carries an audio track (silence when the generator sent none), so clips concatenate.
			const audioIn = audio.length ? ["-f", "s16le", "-ar", rate, "-ac", "1", "-i", pcm] : ["-f", "lavfi", "-i", `anullsrc=r=${rate}:cl=mono`];
			await run(
				"ffmpeg",
				[
					"-hide_banner", "-loglevel", "error", "-y",
					"-f", "h264", "-i", "pipe:0",
					...audioIn,
					"-vf", `trim=start_frame=${skip}:end_frame=${skip + count},setpts='N/(${fps}*TB)',fps=${fps}`,
					"-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-g", fps, "-pix_fmt", "yuv420p",
					"-af", "apad", "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
					"-t", seconds.toFixed(3), "-movflags", "+faststart", tmp,
				],
				{ input: Buffer.concat(frames.map(f => f.au)), timeoutMs: 120_000 },
			);
			fs.renameSync(tmp, file);
			const thumbAt = Math.min(1, count / this.#options.fps / 2).toFixed(3);
			await run(
				"ffmpeg",
				["-hide_banner", "-loglevel", "error", "-y", "-ss", thumbAt, "-i", file, "-frames:v", "1", "-vf", "scale=240:-2", "-q:v", "5", this.#options.thumbFile(id)],
				{ timeoutMs: 30_000 },
			);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
}
