import * as assert from "node:assert/strict";
import { test } from "node:test";

import { type Device, decide, explanation } from "../src/consent.ts";

const devices: Device[] = ["microphone", "camera", "screen"];

test("only macOS asks, and only the first time; a refusal sends the caller to System Settings", () => {
	assert.equal(decide("darwin", "not-determined"), "ask");
	assert.equal(decide("darwin", "granted"), "allow");
	assert.equal(decide("darwin", "denied"), "settings");
	assert.equal(decide("darwin", "restricted"), "settings");
	assert.equal(decide("darwin", "unknown"), "allow");
	for (const platform of ["win32", "linux"] as const) assert.equal(decide(platform, "not-determined"), "allow");
});

test("every explanation is plain: it says what for, what the Mac will do next, and never names the agent's program", () => {
	for (const device of devices) {
		for (const kind of ["ask", "settings"] as const) {
			const { title, detail, button } = explanation(device, kind);
			assert.ok(title.length > 0 && detail.length > 0 && button.length > 0);
			assert.doesNotMatch(`${title} ${detail}`, /\bomp\b|mnemopi|slash|env/i);
		}
		assert.match(explanation(device, "ask").detail, /uRun Live/);
		assert.match(explanation(device, "settings").detail, /System Settings/);
	}
	assert.match(explanation("microphone", "ask").detail, /microphone/i);
	assert.match(explanation("camera", "ask").detail, /camera/i);
	assert.match(explanation("screen", "ask").detail, /Screen Recording/);
});

test("each device opens its own Privacy pane", () => {
	assert.match(explanation("microphone", "settings").pane, /Privacy_Microphone$/);
	assert.match(explanation("camera", "settings").pane, /Privacy_Camera$/);
	assert.match(explanation("screen", "settings").pane, /Privacy_ScreenCapture$/);
});
