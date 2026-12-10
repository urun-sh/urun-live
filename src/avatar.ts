/**
 * The bot's video avatar: the LTX playground's avatar setup (`./ltxDirector.ts`, speaker "avatar")
 * driven by the voice session's own
 * speech instead of a text-only voice line. The realtime session keeps speaking with its own voice;
 * its output transcript becomes the avatar's SAY, a clip's worth of words at a time, on the LTX
 * runtime's chunk clock. No React, no SDK, no clock of its own: the caller feeds transcript deltas
 * and the runtime's `status` doc, and writes the returned patches to its `controls` doc.
 *
 * Runtime contract (the ltx-realtime runtime's Live semantics):
 *   - each clip is `frames` frames at 24 fps (65 = 2.7 s or 121 = 5.04 s); `controls` is read at the
 *     top of each clip. A shorter clip renders sooner, so the avatar starts speaking sooner.
 *   - `ref: "avatar"` + `mode: "loop"`: every clip starts and ends on the avatar's still
 *   - `cut` (integer): a writer that sends it cuts only when it bumps it; without it every prompt
 *     change is a cut (a new still: a new face). Sent once at the baseline, bumped on a new look.
 *   - `turn` (integer, caps "turn"): a bump abandons the clip in flight, so a reply starts at once
 */

import { composeLtxPrompt, LTX_AVATAR_LISTENING, LTX_AVATAR_START } from "./ltxDirector";

/** The look the avatar starts with until `/urun-live avatar <prompt>` sets one: the playground's Avatar preset's
 *  "Who is on screen" (ltxPlaygroundPresets AVATAR_PROMPT). */
export const DEFAULT_AVATAR_LOOK = [
	LTX_AVATAR_START.subject,
	LTX_AVATAR_START.scene,
	LTX_AVATAR_START.camera,
].join(", ");

/** The avatar while it speaks a clip of the reply. */
export const AVATAR_SPEAKING = "talking warmly to the viewer with small natural nods and hand gestures";

/** Clip lengths the avatar runs at: 65 frames (2.7 s, the default) or 121 (5.04 s). */
export const CLIP_FRAMES = [65, 121] as const;
export type ClipFrames = (typeof CLIP_FRAMES)[number];
export const DEFAULT_CLIP_FRAMES: ClipFrames = 65;

/** Words one clip can say: about 2.4 words a second at 24 fps (ltxDirector LTX_WORDS_PER_CHUNK, 12 per 121 frames). */
export function wordsPerClip(frames: ClipFrames): number {
	return Math.floor((frames / 24) * 2.4);
}

/**
 * From the runtime counting a reply's first clip denoised (its status doc) to that clip's mouth moving in
 * the frames the tap delivers: the clip ahead of it plays out first, then WebRTC and decode. Measured
 * 1.0-2.0 s over six replies against the LTX pool (2026-12-09, 65 and 121 frames).
 */
export const LIPS_AFTER_CLIP_OUT_MS = 1700;

/** The still an avatar's clips start and end on. */
const AVATAR_REF = "avatar";

export type ControlsPatch = Record<string, unknown>;

/** One clip's prompt, as the playground composes it (ltxDirector composeLtxPrompt, speaker avatar). */
export function avatarPrompt(look: string, action: string, say: string): string {
	return composeLtxPrompt({ style: "", subject: look, scene: "", camera: "", action, say, sound: "" }, "avatar")
		.prompt;
}

export class AvatarDirector {
	#look: string;
	#frames: ClipFrames;
	/** Reply words not yet given to a clip, oldest first. */
	#queue: string[] = [];
	/** Words of the clip the next write lands on (the one after the clip denoising now). */
	#landing: string[] = [];
	/** The chunk the runtime last announced it is denoising; null until the first. */
	#chunk: number | null = null;
	#speaking = false;
	#turnPending = false;
	#cutPending = true;
	#cut = 0;
	#turn = 0;
	#lastPrompt = "";
	/** The prompts written for the current reply's words: a clip still playing an earlier reply is not one. */
	#replyPrompts = new Set<string>();
	/** Prompts the runtime may begin a chunk on, with how many of the landing words each carries. */
	#written = new Map<string, number>();
	/** A trailing partial word of the transcript, held until its delimiter arrives. */
	#partial = "";

	constructor(look: string = DEFAULT_AVATAR_LOOK, frames: ClipFrames = DEFAULT_CLIP_FRAMES) {
		this.#look = look;
		this.#frames = frames;
	}

	get look(): string {
		return this.#look;
	}

	get speaking(): boolean {
		return this.#speaking;
	}

	/** Whether a clip's prompt (the runtime's status `prompt`) speaks the current reply's words. */
	speaksReply(prompt: string): boolean {
		return this.#replyPrompts.has(prompt);
	}

	/** The runtime's controls when the room is joined: `cut` and `turn` continue from its counters. */
	setControls(controls: Record<string, unknown>): void {
		this.#cut = typeof controls.cut === "number" ? controls.cut : 0;
		this.#turn = typeof controls.turn === "number" ? controls.turn : 0;
	}

	/** The counters last written: a writer taking the session over (Create mode) continues from them. */
	get counters(): { cut: number; turn: number } {
		return { cut: this.#cut, turn: this.#turn };
	}

	/** The first write: the avatar in its look (the runtime renders nothing before the viewer's first prompt). */
	baseline(): ControlsPatch {
		return this.#patch(this.#prompt());
	}

	/** A new look is a cut: the runtime draws a new still from it. */
	setLook(look: string): ControlsPatch {
		this.#look = look;
		this.#cutPending = true;
		return this.#patch(this.#prompt());
	}

	/** A new clip length: the next clip runs at it and takes that many words. */
	setFrames(frames: ClipFrames): ControlsPatch {
		this.#frames = frames;
		return this.#patch(this.#prompt());
	}

	/** A delta of the bot's output transcript: its words become the avatar's SAY. */
	botSpeech(delta: string): ControlsPatch | undefined {
		const text = this.#partial + delta;
		const words = text.split(/\s+/);
		this.#partial = /\s$/.test(text) ? "" : (words.pop() ?? "");
		const complete = words.filter(Boolean);
		if (!complete.length) return undefined;
		this.#queue.push(...complete);
		if (!this.#speaking) {
			// A reply starts: bump `turn` so the listening clip in flight gives way at once.
			this.#speaking = true;
			this.#turnPending = true;
			this.#replyPrompts.clear();
		}
		this.#fill();
		return this.#write();
	}

	/** The user spoke: drop what the avatar has not said yet and go back to listening. */
	userSpeech(): ControlsPatch | undefined {
		if (!this.#speaking && !this.#queue.length) return undefined;
		this.#queue = [];
		this.#landing = [];
		this.#partial = "";
		this.#speaking = false;
		this.#replyPrompts.clear();
		this.#written.clear();
		this.#turnPending = true;
		return this.#write();
	}

	/**
	 * The runtime's status doc changed: a new chunk took the prompt it reports, and with it that prompt's
	 * landing words; the next clip gets the rest. A chunk that began on an older prompt (a reply's first
	 * words written as it started) leaves them for the next clip.
	 */
	status(status: Record<string, unknown>): ControlsPatch | undefined {
		if (status.phase !== "denoising" || typeof status.chunk !== "number" || status.chunk === this.#chunk) return undefined;
		this.#chunk = status.chunk;
		const taken = typeof status.prompt === "string" ? this.#written.get(status.prompt) : undefined;
		const n = taken ?? this.#landing.length;
		this.#landing.splice(0, n);
		for (const [prompt, count] of this.#written) {
			if (count > n) this.#written.set(prompt, count - n);
			else this.#written.delete(prompt);
		}
		// The live prompt stays known: a chunk that begins on it again takes none of the words left.
		if (!this.#written.has(this.#lastPrompt)) this.#written.set(this.#lastPrompt, 0);
		// The transcript's last word has no trailing space: once the queue is drained it is complete.
		if (this.#partial && !this.#queue.length) {
			this.#queue.push(this.#partial);
			this.#partial = "";
		}
		if (!this.#landing.length && !this.#queue.length && this.#speaking) this.#speaking = false;
		this.#fill();
		return this.#write();
	}

	#fill(): void {
		const words = wordsPerClip(this.#frames);
		while (this.#landing.length < words && this.#queue.length) this.#landing.push(this.#queue.shift() as string);
	}

	#prompt(): string {
		const say = this.#landing.join(" ");
		return avatarPrompt(this.#look, say ? AVATAR_SPEAKING : LTX_AVATAR_LISTENING, say);
	}

	#write(): ControlsPatch | undefined {
		const prompt = this.#prompt();
		if (prompt === this.#lastPrompt && !this.#turnPending && !this.#cutPending) return undefined;
		return this.#patch(prompt);
	}

	#patch(prompt: string): ControlsPatch {
		this.#lastPrompt = prompt;
		this.#written.set(prompt, this.#landing.length);
		if (this.#landing.length) this.#replyPrompts.add(prompt);
		const patch: ControlsPatch = { prompt, ref: AVATAR_REF, mode: "loop", frames: this.#frames };
		if (this.#cutPending) {
			this.#cut += 1;
			patch.cut = this.#cut;
			this.#cutPending = false;
		}
		if (this.#turnPending) {
			this.#turn += 1;
			patch.turn = this.#turn;
			this.#turnPending = false;
		}
		return patch;
	}
}
