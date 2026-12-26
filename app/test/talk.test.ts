import * as assert from "node:assert/strict";
import { test } from "node:test";

import { holdTracker, type KeyEvent, parseHoldKey } from "../src/talk.ts";

test("a talk key is modifiers and one key; CommandOrControl is ⌘ on macOS and Ctrl elsewhere", () => {
	assert.deepEqual(parseHoldKey("Control+Space", "darwin"), { key: "Space", ctrl: true, alt: false, shift: false, meta: false });
	assert.deepEqual(parseHoldKey("CmdOrCtrl+shift+f5", "darwin"), { key: "F5", ctrl: false, alt: false, shift: true, meta: true });
	assert.deepEqual(parseHoldKey("CommandOrControl+Alt+t", "win32"), { key: "T", ctrl: true, alt: true, shift: false, meta: false });
	assert.deepEqual(parseHoldKey("F24", "linux"), { key: "F24", ctrl: false, alt: false, shift: false, meta: false });
	for (const unusable of ["Control", "Control+A+B", "Control+Tab", "Hyper+Space", "F25", ""]) assert.equal(parseHoldKey(unusable, "linux"), undefined, unusable);
});

test("a hold starts on the key with exactly its modifiers, ignores repeats, and ends when that key is let go", () => {
	const space = 57;
	const tracker = holdTracker({ key: "Space", ctrl: true, alt: false, shift: false, meta: false }, space);
	const key = (keycode: number, ctrlKey: boolean, shiftKey = false): KeyEvent => ({ keycode, ctrlKey, altKey: false, shiftKey, metaKey: false });

	assert.equal(tracker.down(key(space, false)), false, "Space alone is typing");
	assert.equal(tracker.down(key(space, true, true)), false, "⌃⇧Space is another shortcut");
	assert.equal(tracker.up(key(space, true)), false, "no hold to end");

	assert.equal(tracker.down(key(space, true)), true);
	assert.equal(tracker.down(key(space, true)), false, "a repeat");
	assert.equal(tracker.up(key(30, true)), false, "another key");
	// ⌃ let go first: the hold ends with Space.
	assert.equal(tracker.up(key(space, false)), true);
	assert.equal(tracker.up(key(space, false)), false);
});
