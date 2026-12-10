/**
 * Create mode's video generators. A generator turns shots (a prompt each) into video on the call's
 * stage and says when each shot's video starts to stream, so the recorder can cut it out of the
 * stream. The workspace, recorder and page never see which model made a clip beyond its `generator`
 * id; adding a model (a batch one, a portrait one) means one more `Generator`.
 */

export interface GeneratorCaps {
	/** Stream size, pixels. */
	width: number;
	height: number;
	fps: number;
	/** Every shot runs this long, seconds. */
	shotSeconds: number;
	/** The stream carries the shot's own audio (speech in the prompt is voiced). */
	audio: boolean;
}

export interface Shot {
	/** The workspace clip this shot records into. */
	id: string;
	prompt: string;
}

export interface ShotEvents {
	/** The shot's first chunk is streaming now (`at`: Date.now()); its frames follow within ~1.5 s. */
	onStreaming(id: string, at: number): void;
}

export interface Generator {
	readonly id: string;
	readonly caps: GeneratorCaps;
	/** Queues a shot; shots render in the order they are queued. */
	shot(shot: Shot): void;
	/** Shots queued or rendering that have not streamed yet. */
	readonly pending: number;
}

/** The LTX realtime model's fixed chunk: 121 frames at 24 fps (5.04 s), 960x544, with audio. */
export const LTX_REALTIME_CAPS: GeneratorCaps = { width: 960, height: 544, fps: 24, shotSeconds: 121 / 24, audio: true };

/** The controls patch one shot writes (the runtime's `scenes` mode: a still per cut, one clip per chunk). */
export interface ScenePatch {
	prompt: string;
	cut: number;
	frames: number;
	ref: "scene";
	mode: "clips";
}

/**
 * Shots on an LTX realtime session, one 121-frame chunk each. The runtime renders the prompt in the
 * controls, chunk after chunk, and streams each chunk as soon as it is denoised, cutting the one on
 * screen short. So a shot is written only once the shot before it is streaming: the chunk denoising
 * then continues that shot (same prompt, no cut), and the next shot lands a chunk later, a full shot
 * length or more after the last one went out. Each write bumps `cut` (a fresh scene, not a
 * continuation of the last frame). The runtime's status names the prompt of every chunk it denoises
 * and streams: the first `streaming` of a written shot's prompt is that shot going out.
 */
export class LtxScenesGenerator implements Generator {
	readonly id = "ltx-realtime";
	readonly caps = LTX_REALTIME_CAPS;
	#write: (patch: ScenePatch) => void;
	#events: ShotEvents;
	#queue: Shot[] = [];
	/** Written to the controls, not yet streaming. */
	#written: Shot | undefined;
	#cut = 0;
	#turn = 0;
	#chunk: number | undefined;
	#phase: string | undefined;

	constructor(write: (patch: ScenePatch) => void, events: ShotEvents) {
		this.#write = write;
		this.#events = events;
	}

	get pending(): number {
		return this.#queue.length + (this.#written ? 1 : 0);
	}

	/** The counters a director taking the session back starts from. */
	get counters(): { cut: number; turn: number } {
		return { cut: this.#cut, turn: this.#turn };
	}

	/** The session's controls doc (on attach and after each write): the counters to bump from. */
	setControls(controls: Record<string, unknown>): void {
		if (typeof controls.cut === "number") this.#cut = Math.max(this.#cut, controls.cut);
		if (typeof controls.turn === "number") this.#turn = Math.max(this.#turn, controls.turn);
	}

	shot(shot: Shot): void {
		this.#queue.push(shot);
		// Nothing written is still waiting to go out: the session's next chunk is free to take this one.
		if (!this.#written) this.#next();
	}

	status(status: Record<string, unknown>): void {
		const prompt = typeof status.prompt === "string" ? status.prompt : undefined;
		const chunk = typeof status.chunk === "number" ? status.chunk : undefined;
		const phase = typeof status.phase === "string" ? status.phase : undefined;
		const fresh = chunk !== this.#chunk || phase !== this.#phase;
		this.#chunk = chunk;
		this.#phase = phase;
		if (!fresh || phase !== "streaming" || !this.#written || prompt !== this.#written.prompt) return;
		this.#events.onStreaming(this.#written.id, Date.now());
		this.#written = undefined;
		this.#next();
	}

	#next(): void {
		const shot = this.#queue.shift();
		if (!shot) return;
		this.#cut += 1;
		this.#written = shot;
		this.#write({ prompt: shot.prompt, cut: this.#cut, frames: 121, ref: "scene", mode: "clips" });
	}
}
