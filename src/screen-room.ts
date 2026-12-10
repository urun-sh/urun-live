/**
 * The shared screen published straight into the voice session's SFU room: runs
 * `video/screen-pub.mjs` under node (WebRTC stays out of omp's process, as the avatar tap's does) and
 * feeds it the screen's H.264 access units. The caller's page plays the room's "screen" stream on
 * the viewer token it gets as `room`, so the screen no longer rides the bridge once the page says
 * it plays it (`screen-direct`). Its dependencies are the avatar tap's (`video/node_modules`).
 */
import { type ChildProcess, spawn } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { RoomGrant } from "./protocol";

const KIND_COMMAND = 2;
const KIND_H264 = 4;
/** Screen video is dropped while this much is still queued on the publisher's stdin (about 2 s at 4 Mbps). */
const MAX_BACKLOG = 1024 * 1024;
const VIDEO_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "video");
const PUBLISHER = path.join(VIDEO_DIR, "screen-pub.mjs");

function frame(kind: number, payload: Uint8Array): Buffer {
	const header = Buffer.alloc(5);
	header.writeUInt8(kind, 0);
	header.writeUInt32BE(payload.length, 1);
	return Buffer.concat([header, payload]);
}

export class ScreenRoom {
	#child: ChildProcess;
	#ended = false;

	private constructor(child: ChildProcess) {
		this.#child = child;
	}

	/** Starts the publisher in `grant`'s room; `onEnded` once it ends (stopped here, or failed: `failed`). */
	static start(grant: RoomGrant, onEnded: (reason: string, failed: boolean) => void): ScreenRoom {
		const child = spawn(process.env.URUN_LIVE_NODE || "node", [PUBLISHER], {
			cwd: VIDEO_DIR,
			// Its logs go to omp's stderr when a call host pipes it; on a terminal they would draw over the TUI.
			stdio: ["pipe", "pipe", process.stderr.isTTY ? "ignore" : "inherit"],
		});
		const room = new ScreenRoom(child);
		const end = (reason: string, failed: boolean): void => {
			if (room.#ended) return;
			room.#ended = true;
			onEnded(reason, failed);
		};
		let lines = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			lines += chunk.toString("utf8");
			let newline = lines.indexOf("\n");
			while (newline >= 0) {
				const line = lines.slice(0, newline);
				lines = lines.slice(newline + 1);
				newline = lines.indexOf("\n");
				let event: unknown;
				try {
					event = JSON.parse(line);
				} catch {
					continue;
				}
				if (typeof event === "object" && event !== null && "type" in event && event.type === "ended") {
					end("reason" in event ? String(event.reason) : "ended", "failed" in event && event.failed === true);
				}
			}
		});
		child.stdin?.on("error", () => {});
		child.on("error", error => end(`screen publisher could not start: ${error.message}`, true));
		child.on("exit", code => end(`screen publisher exited (${code})`, code !== 0));
		room.grant(grant);
		return room;
	}

	get running(): boolean {
		return !this.#ended;
	}

	/** The room's fresh token, or a new room (a voice change starts a new session) to move to. */
	grant(grant: RoomGrant): void {
		if (!this.#ended) this.#child.stdin?.write(frame(KIND_COMMAND, Buffer.from(JSON.stringify({ type: "grant", grant }))));
	}

	/** One Annex-B H.264 access unit of the screen; dropped while the publisher is backed up. */
	push(accessUnit: Uint8Array): void {
		const stdin = this.#child.stdin;
		if (this.#ended || !stdin || stdin.writableLength > MAX_BACKLOG) return;
		stdin.write(frame(KIND_H264, accessUnit));
	}

	/** Ends the publish; the room drops the screen with the publisher's leg. */
	stop(): void {
		if (this.#ended) return;
		this.#ended = true;
		this.#child.stdin?.end(frame(KIND_COMMAND, Buffer.from(JSON.stringify({ type: "stop" }))));
		setTimeout(() => this.#child.kill(), 3_000).unref();
	}
}
