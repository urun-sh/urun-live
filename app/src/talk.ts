/**
 * Push to talk: a key held in any app unmutes the call's mic until it is let go. Electron's global
 * shortcuts report only presses, so the hold comes from uiohook-napi's system-wide key hook. On
 * macOS the hook needs Accessibility; on Linux it sees X11 (and XWayland) keys only.
 */
import type * as Uiohook from "uiohook-napi";

/** A key to hold, with exactly these modifiers. `key` is a uiohook key name: "Space", "A", "7", "F5". */
export interface HoldKey {
	key: string;
	ctrl: boolean;
	alt: boolean;
	shift: boolean;
	meta: boolean;
}

type Modifier = "ctrl" | "alt" | "shift" | "meta";

const MODIFIERS: Record<string, Modifier | "commandOrControl"> = {
	control: "ctrl",
	ctrl: "ctrl",
	alt: "alt",
	option: "alt",
	shift: "shift",
	command: "meta",
	cmd: "meta",
	meta: "meta",
	super: "meta",
	commandorcontrol: "commandOrControl",
	cmdorctrl: "commandOrControl",
};

/**
 * Reads an Electron-style accelerator ("Control+Space", "CommandOrControl+Shift+F5") as a key to
 * hold: modifiers plus one key that is Space, a letter, a digit or F1–F24. Undefined for anything else.
 */
export function parseHoldKey(accelerator: string, platform: NodeJS.Platform = process.platform): HoldKey | undefined {
	const hold: HoldKey = { key: "", ctrl: false, alt: false, shift: false, meta: false };
	for (const part of accelerator.split("+").map(part => part.trim())) {
		const modifier = MODIFIERS[part.toLowerCase()];
		if (modifier) {
			hold[modifier === "commandOrControl" ? (platform === "darwin" ? "meta" : "ctrl") : modifier] = true;
			continue;
		}
		if (hold.key) return undefined;
		if (/^space$/i.test(part)) hold.key = "Space";
		else if (/^[a-z0-9]$/i.test(part)) hold.key = part.toUpperCase();
		else if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(part)) hold.key = part.toUpperCase();
		else return undefined;
	}
	return hold.key ? hold : undefined;
}

export type KeyEvent = Pick<Uiohook.UiohookKeyboardEvent, "keycode" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">;

/**
 * Follows one hold key through the hook's key events: `down` is true for the press that starts a
 * hold (not its repeats), `up` for the release of that key that ends it, whatever modifiers are
 * still down then.
 */
export function holdTracker(hold: HoldKey, keycode: number): { down(event: KeyEvent): boolean; up(event: KeyEvent): boolean } {
	let held = false;
	return {
		down(event) {
			if (held || event.keycode !== keycode) return false;
			if (event.ctrlKey !== hold.ctrl || event.altKey !== hold.alt || event.shiftKey !== hold.shift || event.metaKey !== hold.meta) return false;
			held = true;
			return true;
		},
		up(event) {
			if (!held || event.keycode !== keycode) return false;
			held = false;
			return true;
		},
	};
}

/**
 * Starts the system-wide hook for `accelerator`: `onHold` when it is pressed, `onRelease` when it is
 * let go. Returns the function that stops the hook, or why push to talk cannot run here.
 */
export function startTalkKey(accelerator: string, onHold: () => void, onRelease: () => void): (() => void) | string {
	const hold = parseHoldKey(accelerator);
	if (!hold) return `"${accelerator}" is not a key to hold: use modifiers and Space, a letter, a digit or F1–F24.`;
	let hook: typeof Uiohook;
	try {
		// Loaded only here: a hook that cannot load (no X11 libraries) leaves the rest of the app working.
		hook = require("uiohook-napi") as typeof Uiohook;
	} catch (error) {
		return `The key hook did not load: ${error instanceof Error ? error.message : String(error)}`;
	}
	const codes: Record<string, number> = hook.UiohookKey;
	const tracker = holdTracker(hold, codes[hold.key]);
	const down = (event: KeyEvent) => tracker.down(event) && onHold();
	const up = (event: KeyEvent) => tracker.up(event) && onRelease();
	hook.uIOhook.on("keydown", down);
	hook.uIOhook.on("keyup", up);
	try {
		hook.uIOhook.start();
	} catch (error) {
		hook.uIOhook.off("keydown", down);
		hook.uIOhook.off("keyup", up);
		return `The key hook did not start: ${error instanceof Error ? error.message : String(error)}`;
	}
	return () => {
		hook.uIOhook.off("keydown", down);
		hook.uIOhook.off("keyup", up);
		hook.uIOhook.stop();
	};
}
