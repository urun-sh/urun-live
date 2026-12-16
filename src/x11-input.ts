/**
 * Input on an X display: a minimal X11 client (core protocol plus XTEST FakeInput) on the
 * display's unix socket, so a click or a key from the call page or fast mode lands as real
 * pointer and keyboard input, the same XTest path omp's computer helpers use. No xdotool, no
 * libX11. The call desktop's Xvfb takes local clients as they come; a desktop session's X server
 * wants the session's MIT-MAGIC-COOKIE-1 from its Xauthority file.
 */
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ScreenInput } from "./screen-input";

const SOCKET_DIR = "/tmp/.X11-unix";
const COOKIE = "MIT-MAGIC-COOKIE-1";
/** Xauthority entry families: one host's local displays, and any host's. */
const FAMILY_LOCAL = 256;
const FAMILY_WILD = 65535;
const OPCODE_CHANGE_KEYBOARD_MAPPING = 100;
const OPCODE_GET_KEYBOARD_MAPPING = 101;
const OPCODE_QUERY_EXTENSION = 98;
const OPCODE_GET_INPUT_FOCUS = 43;
const OPCODE_INTERN_ATOM = 16;
const OPCODE_GET_SELECTION_OWNER = 23;
const XTEST_FAKE_INPUT = 2;
const KEY_PRESS = 2;
const KEY_RELEASE = 3;
const BUTTON_PRESS = 4;
const BUTTON_RELEASE = 5;
const MOTION_NOTIFY = 6;
const SHIFT_L = 0xffe1;
/** A remapped key needs the app to read the server's MappingNotify before the key arrives. */
const REMAP_SETTLE_MS = 30;

/** X keysyms of the KeyboardEvent.key names a page sends that are not one character. */
const NAMED_KEYSYMS: Record<string, number> = {
	Backspace: 0xff08,
	Tab: 0xff09,
	Enter: 0xff0d,
	Escape: 0xff1b,
	Delete: 0xffff,
	Home: 0xff50,
	ArrowLeft: 0xff51,
	ArrowUp: 0xff52,
	ArrowRight: 0xff53,
	ArrowDown: 0xff54,
	PageUp: 0xff55,
	PageDown: 0xff56,
	End: 0xff57,
	Insert: 0xff63,
	Shift: SHIFT_L,
	Control: 0xffe3,
	CapsLock: 0xffe5,
	Meta: 0xffeb,
	Alt: 0xffe9,
	ContextMenu: 0xff67,
};

/** The X keysym of a KeyboardEvent.key, or undefined for one this desktop cannot type. */
export function keysymOf(key: string): number | undefined {
	const named = NAMED_KEYSYMS[key];
	if (named !== undefined) return named;
	const fn = /^F([1-9]|1[0-2])$/.exec(key);
	if (fn) return 0xffbe + Number(fn[1]) - 1;
	const chars = [...key];
	if (chars.length !== 1) return undefined;
	if (key === "\n" || key === "\r") return NAMED_KEYSYMS.Enter;
	if (key === "\t") return NAMED_KEYSYMS.Tab;
	const code = key.codePointAt(0) ?? 0;
	if (code < 0x20 || code === 0x7f) return undefined;
	// Latin-1 keysyms are the code point; every other character is 0x01000000 + its code point.
	return (code <= 0x7e || (code >= 0xa0 && code <= 0xff)) ? code : 0x0100_0000 + code;
}

type Reply = { resolve: (reply: Buffer) => void; reject: (error: Error) => void };

/**
 * The MIT-MAGIC-COOKIE-1 an Xauthority file (`file`, its bytes) holds for local display `number`
 * on `host`, as libXau picks it: the first entry local to `host` or for any host, of that display
 * or of every display.
 */
export function xauthCookie(file: Buffer, host: string, number: string): Buffer | undefined {
	let at = 0;
	const field = (): Buffer => {
		const length = file.readUInt16BE(at);
		const value = file.subarray(at + 2, at + 2 + length);
		at += 2 + length;
		return value;
	};
	try {
		while (at < file.length) {
			const family = file.readUInt16BE(at);
			at += 2;
			const address = field().toString("latin1");
			const display = field().toString("latin1");
			const name = field().toString("latin1");
			const data = field();
			if (name !== COOKIE || (display !== "" && display !== number)) continue;
			if (family === FAMILY_WILD || (family === FAMILY_LOCAL && address === host)) return data;
		}
	} catch {
		// A truncated entry ends the file.
	}
	return undefined;
}

export class X11Input implements ScreenInput {
	#socket: net.Socket;
	#seq = 0;
	#replies = new Map<number, Reply>();
	#buffer: Buffer = Buffer.alloc(0);
	#root = 0;
	#xtest = 0;
	#minKeycode = 8;
	#perKeycode = 0;
	/** The server's keymap: keysyms per keycode from #minKeycode, as this client last read or set it. */
	#keymap: number[][] = [];
	#closed = false;
	readonly width: number;
	readonly height: number;

	private constructor(socket: net.Socket, setup: Buffer) {
		this.#socket = socket;
		const vendorLength = setup.readUInt16LE(24);
		const formats = setup.readUInt8(29);
		this.#minKeycode = setup.readUInt8(34);
		const screen = 40 + Math.ceil(vendorLength / 4) * 4 + formats * 8;
		this.#root = setup.readUInt32LE(screen);
		this.width = setup.readUInt16LE(screen + 20);
		this.height = setup.readUInt16LE(screen + 22);
		// No setEncoding on this socket, so every chunk is a Buffer.
		socket.on("data", chunk => this.#read(chunk as Buffer));
		socket.on("close", () => this.#fail(new Error("the X connection closed")));
		socket.on("error", error => this.#fail(error));
	}

	/** Connects to X display `display` (":90") and reads its keymap; rejects when it has no XTEST. */
	static async connect(display: string): Promise<X11Input> {
		const number = /^:(\d+)(\.\d+)?$/.exec(display)?.[1];
		if (number === undefined) throw new Error(`not a local X display: ${display}`);
		const socket = net.createConnection(`${SOCKET_DIR}/X${number}`);
		const ready = Promise.withResolvers<Buffer>();
		let data: Buffer = Buffer.alloc(0);
		const onData = (chunk: Buffer): void => {
			data = Buffer.concat([data, chunk]);
			if (data.length < 8) return;
			const total = 8 + data.readUInt16LE(6) * 4;
			if (data.length < total) return;
			socket.off("data", onData);
			if (data[0] !== 1) ready.reject(new Error(`the X server refused the connection: ${data.subarray(8, 8 + data[1]).toString().trim()}`));
			else ready.resolve(data.subarray(0, total));
		};
		socket.on("data", onData);
		socket.once("error", ready.reject);
		// Little-endian, protocol 11.0, with the display's cookie when the Xauthority file has one.
		const xauthority = process.env.XAUTHORITY || path.join(os.homedir(), ".Xauthority");
		let cookie: Buffer | undefined;
		try {
			cookie = xauthCookie(fs.readFileSync(xauthority), os.hostname(), number);
		} catch {
			// No Xauthority file: the server takes clients without one, or refuses below.
		}
		const name = Buffer.from(cookie ? COOKIE : "", "latin1");
		const auth = cookie ?? Buffer.alloc(0);
		const padded = (length: number): number => Math.ceil(length / 4) * 4;
		const hello = Buffer.alloc(12 + padded(name.length) + padded(auth.length));
		hello.write("l", 0);
		hello.writeUInt16LE(11, 2);
		hello.writeUInt16LE(name.length, 6);
		hello.writeUInt16LE(auth.length, 8);
		name.copy(hello, 12);
		auth.copy(hello, 12 + padded(name.length));
		socket.write(hello);
		const setup = await ready.promise;
		const input = new X11Input(socket, setup);
		try {
			const extension = await input.#queryExtension("XTEST");
			if (!extension) throw new Error("the X server has no XTEST extension");
			input.#xtest = extension;
			await input.#readKeymap(setup.readUInt8(35));
		} catch (error) {
			input.close();
			throw error;
		}
		return input;
	}

	/** Moves the pointer to (`x`, `y`) on the screen. */
	move(x: number, y: number): void {
		this.#fake(MOTION_NOTIFY, 0, Math.round(x), Math.round(y));
	}

	/** Presses or releases X button `button` (1 left, 2 middle, 3 right, 4-7 the wheel). */
	button(button: number, down: boolean): void {
		this.#fake(down ? BUTTON_PRESS : BUTTON_RELEASE, button);
	}

	/** Presses or releases the key that types `keysym`, remapping a spare keycode when none does;
	 *  the caller's own modifier keys apply as they are held. */
	async key(keysym: number, down: boolean): Promise<void> {
		const found = this.#find(keysym) ?? (down ? await this.#remap(keysym) : undefined);
		if (found) this.#fake(down ? KEY_PRESS : KEY_RELEASE, found.keycode);
	}

	/** Types `text`, holding Shift for the characters on a key's shifted level. */
	async type(text: string): Promise<void> {
		for (const char of text) {
			const keysym = keysymOf(char);
			if (keysym === undefined) continue;
			const found = this.#find(keysym) ?? (await this.#remap(keysym));
			if (!found) continue;
			const shift = found.level === 1 ? this.#find(SHIFT_L) : undefined;
			if (shift) this.#fake(KEY_PRESS, shift.keycode);
			this.#fake(KEY_PRESS, found.keycode);
			this.#fake(KEY_RELEASE, found.keycode);
			if (shift) this.#fake(KEY_RELEASE, shift.keycode);
		}
	}

	/** Whether a compositing manager runs on the screen (it owns `_NET_WM_CM_S0`, per the EWMH):
	 *  only then can a window be see-through rather than black. */
	async composited(): Promise<boolean> {
		const name = "_NET_WM_CM_S0";
		const intern = Buffer.alloc(8 + Math.ceil(name.length / 4) * 4);
		intern.writeUInt8(OPCODE_INTERN_ATOM, 0);
		intern.writeUInt8(1, 1); // only if it exists: no compositor ever named it, none runs
		intern.writeUInt16LE(intern.length / 4, 2);
		intern.writeUInt16LE(name.length, 4);
		intern.write(name, 8, "latin1");
		const atom = (await this.#request(intern)).readUInt32LE(8);
		if (atom === 0) return false;
		const owner = Buffer.alloc(8);
		owner.writeUInt8(OPCODE_GET_SELECTION_OWNER, 0);
		owner.writeUInt16LE(2, 2);
		owner.writeUInt32LE(atom, 4);
		return (await this.#request(owner)).readUInt32LE(8) !== 0;
	}

	close(): void {
		this.#closed = true;
		this.#socket.destroy();
	}

	#find(keysym: number): { keycode: number; level: number } | undefined {
		for (const level of [0, 1]) {
			const index = this.#keymap.findIndex(keysyms => keysyms[level] === keysym);
			if (index >= 0) return { keycode: this.#minKeycode + index, level };
		}
		return undefined;
	}

	/** Puts `keysym` on a keycode nothing uses, as xdotool does for characters the keymap lacks. */
	async #remap(keysym: number): Promise<{ keycode: number; level: number } | undefined> {
		let index = -1;
		for (let i = this.#keymap.length - 1; i >= 0; i--) {
			if (this.#keymap[i].every(value => value === 0)) {
				index = i;
				break;
			}
		}
		if (index < 0) return undefined;
		const keysyms = Array.from({ length: this.#perKeycode }, (_, i) => (i < 2 ? keysym : 0));
		const request = Buffer.alloc(8 + this.#perKeycode * 4);
		request.writeUInt8(OPCODE_CHANGE_KEYBOARD_MAPPING, 0);
		request.writeUInt8(1, 1);
		request.writeUInt16LE(request.length / 4, 2);
		request.writeUInt8(this.#minKeycode + index, 4);
		request.writeUInt8(this.#perKeycode, 5);
		keysyms.forEach((value, i) => request.writeUInt32LE(value, 8 + i * 4));
		this.#send(request);
		this.#keymap[index] = keysyms;
		await this.#sync();
		await sleep(REMAP_SETTLE_MS);
		return { keycode: this.#minKeycode + index, level: 0 };
	}

	async #readKeymap(maxKeycode: number): Promise<void> {
		const count = maxKeycode - this.#minKeycode + 1;
		const request = Buffer.alloc(8);
		request.writeUInt8(OPCODE_GET_KEYBOARD_MAPPING, 0);
		request.writeUInt16LE(2, 2);
		request.writeUInt8(this.#minKeycode, 4);
		request.writeUInt8(count, 5);
		const reply = await this.#request(request);
		this.#perKeycode = reply.readUInt8(1);
		this.#keymap = Array.from({ length: count }, (_, keycode) =>
			Array.from({ length: this.#perKeycode }, (_, level) => reply.readUInt32LE(32 + (keycode * this.#perKeycode + level) * 4)),
		);
	}

	/** The extension's major opcode, or 0 when the server lacks it. */
	async #queryExtension(name: string): Promise<number> {
		const padded = Math.ceil(name.length / 4) * 4;
		const request = Buffer.alloc(8 + padded);
		request.writeUInt8(OPCODE_QUERY_EXTENSION, 0);
		request.writeUInt16LE(request.length / 4, 2);
		request.writeUInt16LE(name.length, 4);
		request.write(name, 8, "latin1");
		const reply = await this.#request(request);
		return reply.readUInt8(8) ? reply.readUInt8(9) : 0;
	}

	/** A round trip: every request sent before it has been processed. */
	async #sync(): Promise<void> {
		const request = Buffer.alloc(4);
		request.writeUInt8(OPCODE_GET_INPUT_FOCUS, 0);
		request.writeUInt16LE(1, 2);
		await this.#request(request);
	}

	#fake(type: number, detail: number, x = 0, y = 0): void {
		const request = Buffer.alloc(36);
		request.writeUInt8(this.#xtest, 0);
		request.writeUInt8(XTEST_FAKE_INPUT, 1);
		request.writeUInt16LE(9, 2);
		request.writeUInt8(type, 4);
		request.writeUInt8(detail, 5);
		request.writeUInt32LE(this.#root, 12);
		request.writeInt16LE(x, 24);
		request.writeInt16LE(y, 26);
		this.#send(request);
	}

	#send(request: Buffer): number {
		if (this.#closed) throw new Error("the X connection closed");
		this.#seq = (this.#seq + 1) & 0xffff;
		this.#socket.write(request);
		return this.#seq;
	}

	#request(request: Buffer): Promise<Buffer> {
		const seq = this.#send(request);
		const reply = Promise.withResolvers<Buffer>();
		this.#replies.set(seq, reply);
		return reply.promise;
	}

	#read(chunk: Buffer): void {
		this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
		while (this.#buffer.length >= 32) {
			const kind = this.#buffer[0];
			const length = kind === 1 ? 32 + this.#buffer.readUInt32LE(4) * 4 : 32;
			if (this.#buffer.length < length) return;
			const packet = this.#buffer.subarray(0, length);
			this.#buffer = this.#buffer.subarray(length);
			// Events (MappingNotify after a remap) need nothing; replies and errors settle their request.
			if (kind > 1) continue;
			const seq = packet.readUInt16LE(2);
			const reply = this.#replies.get(seq);
			this.#replies.delete(seq);
			if (kind === 1) reply?.resolve(Buffer.from(packet));
			else reply?.reject(new Error(`X error ${packet[1]} on request ${packet[10]}`));
		}
	}

	#fail(error: Error): void {
		this.#closed = true;
		for (const reply of this.#replies.values()) reply.reject(error);
		this.#replies.clear();
	}
}
