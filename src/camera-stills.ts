/**
 * The caller's camera as stills for the voice session: the call host forwards the camera's WebRTC track as
 * H.264 access units, one ffmpeg decodes them, and every decoded frame comes back as a JPEG. The
 * controller keeps the newest and sends one at most every CAMERA_STILL_MS.
 */
import { type ChildProcess, spawn } from "node:child_process";

/** A still from the caller's camera: base64 JPEG; `ts` is when it was decoded (ms since the epoch). */
export interface CameraStill {
	mime: "image/jpeg";
	ts: number;
	data: string;
}

/** The model reads a still well at this width; a larger camera is scaled down to it. */
const STILL_WIDTH = 640;

/** ffmpeg arguments: Annex-B H.264 in on stdin, one JPEG per decoded frame out on stdout. */
export function decoderArgs(): string[] {
	// No probing: the input is known, and probing would hold the first frames for seconds.
	return [
		"-loglevel", "error", "-probesize", "32", "-analyzeduration", "0",
		"-f", "h264", "-i", "-",
		"-vf", `scale='min(${STILL_WIDTH},iw)':-2`, "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "5", "pipe:1",
	];
}

/** Splits a stream of concatenated JPEGs at their end-of-image markers. */
export class JpegSplitter {
	#pending: Buffer[] = [];
	#lastByte = -1;

	push(chunk: Buffer): Buffer[] {
		const images: Buffer[] = [];
		let start = 0;
		for (let i = 0; i < chunk.length; i++) {
			// JPEG entropy data stuffs 0xFF with 0x00, so FF D9 only ever is the end-of-image marker.
			if (chunk[i] !== 0xd9 || (i === 0 ? this.#lastByte : chunk[i - 1]) !== 0xff) continue;
			this.#pending.push(chunk.subarray(start, i + 1));
			images.push(Buffer.concat(this.#pending));
			this.#pending = [];
			start = i + 1;
		}
		if (start < chunk.length) this.#pending.push(Buffer.from(chunk.subarray(start)));
		if (chunk.length) this.#lastByte = chunk[chunk.length - 1];
		return images;
	}
}

export class CameraStills {
	#decoder: ChildProcess | undefined;
	#onStill: (still: CameraStill) => void;

	constructor(onStill: (still: CameraStill) => void) {
		this.#onStill = onStill;
	}

	/** One access unit of the camera; the decoder starts on the first. */
	push(accessUnit: Uint8Array): void {
		this.#start().stdin?.write(accessUnit);
	}

	stop(): void {
		this.#decoder?.stdin?.end();
		this.#decoder?.kill();
		this.#decoder = undefined;
	}

	#start(): ChildProcess {
		if (this.#decoder) return this.#decoder;
		const decoder = spawn("ffmpeg", decoderArgs(), { stdio: ["pipe", "pipe", "pipe"] });
		const splitter = new JpegSplitter();
		decoder.stdout?.on("data", (chunk: Buffer) => {
			for (const image of splitter.push(chunk)) this.#onStill({ mime: "image/jpeg", ts: Date.now(), data: image.toString("base64") });
		});
		decoder.stderr?.on("data", () => {});
		decoder.stdin?.on("error", () => {});
		// A decoder that died (or no ffmpeg) starts again on the next access unit, from a keyframe.
		const gone = () => {
			if (this.#decoder === decoder) this.#decoder = undefined;
		};
		decoder.on("error", gone);
		decoder.on("exit", gone);
		this.#decoder = decoder;
		return decoder;
	}
}
