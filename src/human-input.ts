/**
 * The caller's own input on the bot's shared screen, while the caller has control (a captcha, a
 * login). The call page sends `input` frames with points as fractions of the shared video frame
 * (1920x1080, letterbox included); they land on the shown source at its real resolution: CDP Input
 * events on the browser's tab, or XTest input on the call desktop (x11-input.ts).
 *   input {kind:"pointer", action:"down"|"up"|"move", x, y, button: 0 left | 1 middle | 2 right}
 *   input {kind:"wheel", x, y, dx, dy}                      dx, dy in CSS pixels, as WheelEvent's
 *   input {kind:"key", action:"down"|"up", key, code, mods} KeyboardEvent's key and code; mods
 *                                                           Alt 1, Ctrl 2, Meta 4, Shift 8 (CDP's)
 *   input {kind:"text", text}                               typed as is (a paste, a phone keyboard)
 *   input {kind:"browse", action:"go", text}                the browser's address bar: a URL, a host
 *                                                           (localhost:3000), or words to search
 *   input {kind:"browse", action:"back"|"forward"|"reload"} its toolbar buttons
 */
import { SCREEN_HEIGHT, SCREEN_WIDTH } from "./screen";
import { keysymOf, X11Input } from "./x11-input";

export const MAX_INPUT_TEXT = 2000;
/** Two presses this close in time and place are a double click. */
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_PX = 5;
/** One wheel notch, in the CSS pixels of a WheelEvent's delta. */
const WHEEL_NOTCH_PX = 100;
const MOD_ALT = 1;
const MOD_CTRL = 2;
const MOD_META = 4;

export type HumanInput =
	| { kind: "pointer"; action: "down" | "up" | "move"; x: number; y: number; button: 0 | 1 | 2 }
	| { kind: "wheel"; x: number; y: number; dx: number; dy: number }
	| { kind: "key"; action: "down" | "up"; key: string; code: string; mods: number }
	| { kind: "text"; text: string }
	| { kind: "browse"; action: "go"; url: string }
	| { kind: "browse"; action: "back" | "forward" | "reload" };

function fraction(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : undefined;
}

function finite(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** An `input` frame from the page, or undefined when it is malformed. */
export function parseHumanInput(frame: Record<string, unknown>): HumanInput | undefined {
	const x = fraction(frame.x);
	const y = fraction(frame.y);
	switch (frame.kind) {
		case "pointer": {
			const button = frame.button ?? 0;
			if (x === undefined || y === undefined || (button !== 0 && button !== 1 && button !== 2)) return undefined;
			if (frame.action !== "down" && frame.action !== "up" && frame.action !== "move") return undefined;
			return { kind: "pointer", action: frame.action, x, y, button };
		}
		case "wheel": {
			const dx = finite(frame.dx) ?? 0;
			const dy = finite(frame.dy) ?? 0;
			return x === undefined || y === undefined ? undefined : { kind: "wheel", x, y, dx, dy };
		}
		case "key": {
			if (frame.action !== "down" && frame.action !== "up") return undefined;
			if (typeof frame.key !== "string" || !frame.key || frame.key.length > 32) return undefined;
			const code = typeof frame.code === "string" ? frame.code.slice(0, 32) : "";
			const mods = Number.isInteger(frame.mods) ? (frame.mods as number) & 15 : 0;
			return { kind: "key", action: frame.action, key: frame.key, code, mods };
		}
		case "text":
			return typeof frame.text === "string" && frame.text && frame.text.length <= MAX_INPUT_TEXT ? { kind: "text", text: frame.text } : undefined;
		case "browse": {
			if (frame.action === "back" || frame.action === "forward" || frame.action === "reload") return { kind: "browse", action: frame.action };
			const url = frame.action === "go" && typeof frame.text === "string" && frame.text.length <= MAX_INPUT_TEXT ? addressUrl(frame.text) : undefined;
			return url ? { kind: "browse", action: "go", url } : undefined;
		}
		default:
			return undefined;
	}
}

const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[[0-9a-f:]+\])(?::\d{1,5})?(?:[/?#]|$)/i;
const WEB_HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?::\d{1,5})?(?:[/?#]|$)/i;

/** What typing `text` in a browser's address bar opens: an http(s) URL as is, a bare host over https
 *  (http for localhost and loopback addresses), anything else as a web search. Never another scheme
 *  (file:, chrome:, javascript:), so the caller cannot open the bot's own files. */
export function addressUrl(text: string): string | undefined {
	const typed = text.trim();
	if (!typed) return undefined;
	const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(typed)?.[1]?.toLowerCase();
	const href = scheme ? typed : LOCAL_HOST.test(typed) ? `http://${typed}` : !/\s/.test(typed) && WEB_HOST.test(typed) ? `https://${typed}` : undefined;
	if (href === undefined) return `https://www.google.com/search?q=${encodeURIComponent(typed)}`;
	try {
		const url = new URL(href);
		return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
	} catch {
		return undefined;
	}
}

/**
 * A point given as fractions of the shared frame, in a source `width` x `height` that the encoder
 * fit into the frame (scaled, centred, letterboxed): the source's own pixels, clamped to it.
 */
export function framePoint(x: number, y: number, width: number, height: number): { x: number; y: number } {
	const scale = Math.min(SCREEN_WIDTH / width, SCREEN_HEIGHT / height);
	const left = (SCREEN_WIDTH - width * scale) / 2;
	const top = (SCREEN_HEIGHT - height * scale) / 2;
	return {
		x: Math.min(width - 1, Math.max(0, (x * SCREEN_WIDTH - left) / scale)),
		y: Math.min(height - 1, Math.max(0, (y * SCREEN_HEIGHT - top) / scale)),
	};
}

/** Windows virtual key codes (CDP's windowsVirtualKeyCode) of KeyboardEvent codes and keys. */
const VK_BY_CODE: Record<string, number> = {
	Backspace: 8, Tab: 9, Enter: 13, NumpadEnter: 13, ShiftLeft: 16, ShiftRight: 16, ControlLeft: 17, ControlRight: 17,
	AltLeft: 18, AltRight: 18, Pause: 19, CapsLock: 20, Escape: 27, Space: 32, PageUp: 33, PageDown: 34, End: 35,
	Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46, MetaLeft: 91,
	MetaRight: 92, ContextMenu: 93, Semicolon: 186, Equal: 187, Comma: 188, Minus: 189, Period: 190, Slash: 191,
	Backquote: 192, BracketLeft: 219, Backslash: 220, BracketRight: 221, Quote: 222,
};
const VK_BY_KEY: Record<string, number> = {
	Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, CapsLock: 20, Escape: 27, " ": 32, PageUp: 33,
	PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
	Meta: 91,
};

export function virtualKeyCode(key: string, code: string): number {
	const fromCode = VK_BY_CODE[code];
	if (fromCode !== undefined) return fromCode;
	const letterOrDigit = /^(?:Key([A-Z])|Digit([0-9])|Numpad([0-9]))$/.exec(code);
	if (letterOrDigit?.[1] || letterOrDigit?.[2]) return (letterOrDigit[1] ?? letterOrDigit[2]).charCodeAt(0);
	if (letterOrDigit?.[3]) return 96 + Number(letterOrDigit[3]);
	const fn = /^F([1-9]|1[0-2])$/.exec(code || key);
	if (fn) return 111 + Number(fn[1]);
	const fromKey = VK_BY_KEY[key];
	if (fromKey !== undefined) return fromKey;
	return key.length === 1 && /[a-z0-9]/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0;
}

export type CdpCommand = { method: string; params: Record<string, unknown> };

const BUTTON_NAMES = ["left", "middle", "right"] as const;
/** MouseEvent.buttons bits of the left, middle and right buttons. */
const BUTTON_BITS = [1, 4, 2];

/**
 * The caller's input as CDP Input commands for the shared browser's tab, whose viewport is `width`
 * x `height` CSS pixels. Keeps the held buttons and the click count, as a real mouse would.
 */
export class BrowserInputMapper {
	#buttons = 0;
	#mods = 0;
	#lastPress = { at: 0, x: 0, y: 0, button: -1, count: 0 };

	commands(input: HumanInput, width: number, height: number, now = Date.now()): CdpCommand[] {
		switch (input.kind) {
			case "pointer": {
				const { x, y } = framePoint(input.x, input.y, width, height);
				const base = { x, y, modifiers: this.#mods };
				if (input.action === "move") {
					const held = BUTTON_BITS.findIndex(bit => this.#buttons & bit);
					return [{ method: "Input.dispatchMouseEvent", params: { ...base, type: "mouseMoved", button: held < 0 ? "none" : BUTTON_NAMES[held], buttons: this.#buttons } }];
				}
				const bit = BUTTON_BITS[input.button];
				let clickCount = this.#lastPress.count;
				if (input.action === "down") {
					const last = this.#lastPress;
					const again = last.button === input.button && now - last.at < MULTI_CLICK_MS && Math.hypot(x - last.x, y - last.y) < MULTI_CLICK_PX;
					clickCount = again ? last.count + 1 : 1;
					this.#lastPress = { at: now, x, y, button: input.button, count: clickCount };
					this.#buttons |= bit;
				} else this.#buttons &= ~bit;
				return [
					{
						method: "Input.dispatchMouseEvent",
						params: { ...base, type: input.action === "down" ? "mousePressed" : "mouseReleased", button: BUTTON_NAMES[input.button], buttons: this.#buttons, clickCount },
					},
				];
			}
			case "wheel": {
				const { x, y } = framePoint(input.x, input.y, width, height);
				return [{ method: "Input.dispatchMouseEvent", params: { type: "mouseWheel", x, y, deltaX: input.dx, deltaY: input.dy, modifiers: this.#mods } }];
			}
			case "key": {
				this.#mods = input.mods;
				const vk = virtualKeyCode(input.key, input.code);
				// A printable key types its character unless a shortcut modifier is down (Ctrl+C copies).
				const printable = input.key === "Enter" || [...input.key].length === 1;
				const text = input.action === "down" && printable && !(input.mods & (MOD_CTRL | MOD_META | MOD_ALT)) ? (input.key === "Enter" ? "\r" : input.key) : undefined;
				const type = input.action === "up" ? "keyUp" : text ? "keyDown" : "rawKeyDown";
				return [
					{
						method: "Input.dispatchKeyEvent",
						params: { type, key: input.key, code: input.code, modifiers: input.mods, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, ...(text ? { text, unmodifiedText: text } : {}) },
					},
				];
			}
			case "text":
				return [{ method: "Input.insertText", params: { text: input.text } }];
			case "browse":
				return [];
		}
	}
}

/** The caller's input on the call desktop at X display `display`, through XTest. */
export class DesktopInput {
	#x11: X11Input;
	#wheel = { x: 0, y: 0 };

	private constructor(x11: X11Input) {
		this.#x11 = x11;
	}

	static async connect(display: string): Promise<DesktopInput> {
		return new DesktopInput(await X11Input.connect(display));
	}

	async apply(input: HumanInput): Promise<void> {
		const x11 = this.#x11;
		switch (input.kind) {
			case "pointer": {
				const point = framePoint(input.x, input.y, x11.width, x11.height);
				x11.move(point.x, point.y);
				// X buttons: 1 left, 2 middle, 3 right.
				if (input.action !== "move") x11.button(input.button + 1, input.action === "down");
				return;
			}
			case "wheel": {
				const point = framePoint(input.x, input.y, x11.width, x11.height);
				x11.move(point.x, point.y);
				// Small trackpad deltas add up to whole notches: buttons 4/5 scroll up/down, 6/7 left/right.
				this.#wheel = { x: this.#wheel.x + input.dx, y: this.#wheel.y + input.dy };
				for (const [axis, back, forward] of [["y", 4, 5], ["x", 6, 7]] as const) {
					const notches = Math.trunc(this.#wheel[axis] / WHEEL_NOTCH_PX);
					this.#wheel[axis] -= notches * WHEEL_NOTCH_PX;
					for (let i = 0; i < Math.abs(notches); i++) {
						x11.button(notches < 0 ? back : forward, true);
						x11.button(notches < 0 ? back : forward, false);
					}
				}
				return;
			}
			case "key": {
				// A character with no Ctrl, Alt or Meta types as itself, whatever Shift the caller's
				// keyboard sent: a frame for "D" can come with no Shift down (a phone, an IME).
				if ([...input.key].length === 1 && (input.mods & 7) === 0) {
					if (input.action === "down") await x11.type(input.key);
					return;
				}
				const keysym = keysymOf(input.key);
				if (keysym !== undefined) await x11.key(keysym, input.action === "down");
				return;
			}
			case "text":
				await x11.type(input.text);
				return;
			case "browse":
				return;
		}
	}

	close(): void {
		this.#x11.close();
	}
}
