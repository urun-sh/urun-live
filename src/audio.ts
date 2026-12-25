/**
 * Microphone and speaker for a live call, through the platform's own audio CLIs so the same
 * code runs on omp (Bun) and Pi (Node) with no native module: sox (`rec`/`play`), ALSA
 * (`arecord`/`aplay`), PulseAudio (`paplay`) or ffmpeg/ffplay. Everything is mono PCM16 at 24 kHz.
 */
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { REPLY_GAP_MS, voiced } from "./audio-sync";
import { SAMPLE_RATE } from "./protocol";

/** One microphone chunk is 100 ms of audio, the cadence the uRun voice agent expects. */
export const CHUNK_BYTES = (SAMPLE_RATE / 10) * 2;

interface Command {
	bin: string;
	args: string[];
}

function onPath(bin: string): string | undefined {
	const exts = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
	for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
		for (const ext of exts) {
			const candidate = path.join(dir, bin + ext);
			try {
				fs.accessSync(candidate, fs.constants.X_OK);
				return candidate;
			} catch {
				// Not here; try the next PATH entry.
			}
		}
	}
	return undefined;
}

const RATE = String(SAMPLE_RATE);

/**
 * PulseAudio holds 2 s by default: the mic then arrives in 2 s bursts, whose gaps the server takes
 * for pauses and answers mid-sentence, and the agent's voice lags the echo gate. Other backends
 * ignore it, and a value already in the environment wins.
 */
const AUDIO_ENV = { PULSE_LATENCY_MSEC: "100" };

/** First available microphone capture command writing raw PCM16 to stdout. */
export function findRecorder(): Command | undefined {
	if (onPath("rec")) {
		return { bin: "rec", args: ["-q", "-t", "raw", "-r", RATE, "-c", "1", "-b", "16", "-e", "signed-integer", "-"] };
	}
	if (onPath("arecord")) {
		return { bin: "arecord", args: ["-q", "-t", "raw", "-f", "S16_LE", "-r", RATE, "-c", "1"] };
	}
	if (onPath("ffmpeg")) {
		const input =
			process.platform === "darwin"
				? ["-f", "avfoundation", "-i", ":default"]
				: process.platform === "win32"
					? ["-f", "dshow", "-i", "audio=default"]
					: ["-f", "pulse", "-i", "default"];
		return {
			bin: "ffmpeg",
			args: ["-loglevel", "error", ...input, "-f", "s16le", "-ar", RATE, "-ac", "1", "pipe:1"],
		};
	}
	return undefined;
}

/** First available playback command reading raw PCM16 on stdin. */
export function findPlayer(): Command | undefined {
	if (onPath("play")) {
		return { bin: "play", args: ["-q", "-t", "raw", "-r", RATE, "-c", "1", "-b", "16", "-e", "signed-integer", "-"] };
	}
	if (onPath("aplay")) {
		return { bin: "aplay", args: ["-q", "-t", "raw", "-f", "S16_LE", "-r", RATE, "-c", "1"] };
	}
	if (onPath("paplay")) {
		return { bin: "paplay", args: ["--raw", `--rate=${RATE}`, "--channels=1", "--format=s16le"] };
	}
	if (onPath("ffplay")) {
		return {
			bin: "ffplay",
			args: ["-loglevel", "quiet", "-nodisp", "-autoexit", "-f", "s16le", "-ar", RATE, "-ac", "1", "-i", "pipe:0"],
		};
	}
	return undefined;
}

/** Why live audio is unavailable on this machine, or `undefined` when both directions work. */
export function audioSetupProblem(): string | undefined {
	const missing: string[] = [];
	if (!findRecorder()) missing.push("a recorder (sox `rec`, `arecord` or `ffmpeg`)");
	if (!findPlayer()) missing.push("a player (sox `play`, `aplay`, `paplay` or `ffplay`)");
	if (missing.length === 0) return undefined;
	return `No audio tool found: need ${missing.join(" and ")}. Install sox (apt install sox / brew install sox).`;
}

/** Captures the microphone as 100 ms PCM16 chunks until stopped. */
export class Microphone {
	#child: ChildProcess | undefined;
	#buffer = Buffer.alloc(0);

	/** Starts capture; `onChunk` gets exactly {@link CHUNK_BYTES} per call. `onError` fires once on an abnormal exit. */
	start(onChunk: (pcm: Uint8Array) => void, onError: (error: Error) => void): void {
		const command = findRecorder();
		if (!command) throw new Error(audioSetupProblem() ?? "No recorder available");
		const child = spawn(command.bin, command.args, { stdio: ["ignore", "pipe", "pipe"], env: { ...AUDIO_ENV, ...process.env } });
		this.#child = child;
		let stderr = "";
		child.stderr?.on("data", (data: Buffer) => {
			stderr = (stderr + data.toString("utf8")).slice(-400);
		});
		child.stdout?.on("data", (data: Buffer) => {
			this.#buffer = Buffer.concat([this.#buffer, data]);
			while (this.#buffer.length >= CHUNK_BYTES) {
				onChunk(this.#buffer.subarray(0, CHUNK_BYTES));
				this.#buffer = this.#buffer.subarray(CHUNK_BYTES);
			}
		});
		child.once("error", error => onError(error));
		child.once("exit", code => {
			if (this.#child === child && code !== 0 && code !== null) {
				onError(new Error(`${command.bin} exited with code ${code}: ${stderr.trim() || "no output"}`));
			}
		});
	}

	stop(): void {
		const child = this.#child;
		this.#child = undefined;
		this.#buffer = Buffer.alloc(0);
		child?.kill("SIGTERM");
	}
}

/** Plays PCM16 as it arrives and tracks when the agent's speech will finish. */
export class Speaker {
	#child: ChildProcess | undefined;
	#queuedUntil = 0;
	#audibleUntil = 0;

	/**
	 * Whether the agent is still audible (used to gate the microphone against echo). The session
	 * streams audio all call long, silence included, so only speech counts, held over the pauses
	 * inside a reply.
	 */
	get active(): boolean {
		return Date.now() < this.#audibleUntil;
	}

	write(pcm: Uint8Array, onError: (error: Error) => void): void {
		if (!this.#child) {
			const command = findPlayer();
			if (!command) throw new Error(audioSetupProblem() ?? "No player available");
			const child = spawn(command.bin, command.args, { stdio: ["pipe", "ignore", "ignore"], env: { ...AUDIO_ENV, ...process.env } });
			child.once("error", error => onError(error));
			child.stdin?.on("error", () => {
				// The player exiting early (stop) closes the pipe; nothing to report.
			});
			this.#child = child;
		}
		this.#queuedUntil = Math.max(Date.now(), this.#queuedUntil) + (pcm.byteLength / 2 / SAMPLE_RATE) * 1000;
		if (voiced(pcm)) this.#audibleUntil = this.#queuedUntil + REPLY_GAP_MS;
		this.#child.stdin?.write(pcm);
	}

	stop(): void {
		const child = this.#child;
		this.#child = undefined;
		this.#queuedUntil = 0;
		this.#audibleUntil = 0;
		child?.stdin?.end();
		child?.kill("SIGTERM");
	}
}

/** Decodes any audio file ffmpeg understands to PCM16 mono 24 kHz, for injecting recorded speech. */
export async function decodeAudioFile(file: string): Promise<Buffer> {
	if (!onPath("ffmpeg")) throw new Error("`/urun-live play` needs ffmpeg to decode audio files");
	const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
	const child = spawn("ffmpeg", ["-loglevel", "error", "-i", file, "-f", "s16le", "-ar", RATE, "-ac", "1", "pipe:1"], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	const out: Buffer[] = [];
	let stderr = "";
	child.stdout?.on("data", (data: Buffer) => out.push(data));
	child.stderr?.on("data", (data: Buffer) => {
		stderr = (stderr + data.toString("utf8")).slice(-400);
	});
	child.once("error", reject);
	child.once("exit", code => {
		if (code === 0) resolve(Buffer.concat(out));
		else reject(new Error(`ffmpeg could not decode ${file}: ${stderr.trim() || `exit ${code}`}`));
	});
	return await promise;
}
