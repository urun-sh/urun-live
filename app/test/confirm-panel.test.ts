import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import { confirmOptions, isConfirmWindow, runConfirmPanel } from "../src/confirm-panel.ts";

/** The call window, the panel and macOS's screen lock, as far as the panel uses them. */
function open() {
	const seen: string[] = [];
	const shows: number[] = [];
	let bounds = { x: 100, y: 16, width: 440, height: 520 };
	let zoom = 1;
	let screen = "active";
	const panel = Object.assign(new EventEmitter(), {
		setAlwaysOnTop: () => {},
		setVisibleOnAllWorkspaces: () => {},
		getBounds: () => bounds,
		setBounds: (next: typeof bounds) => (bounds = next),
		showInactive: () => shows.push(bounds.height),
		destroy: () => panel.emit("closed"),
		webContents: Object.assign(new EventEmitter(), {
			getZoomFactor: () => zoom,
			executeJavaScript: async (script: string) => {
				// Run as the panel's page would: the event it hears, two frames on.
				let frames = 0;
				new Function("requestAnimationFrame", "dispatchEvent", "Event", script)(
					(frame: () => void) => (frames++, frame()),
					(event: Event) => seen.push(`${event.type} after ${frames} frames`),
					Event,
				);
			},
		}),
	});
	const call = Object.assign(new EventEmitter(), { webContents: new EventEmitter(), isDestroyed: () => false });
	const power = Object.assign(new EventEmitter(), { getSystemIdleState: () => screen });
	runConfirmPanel(panel as never, call as never, power as never);
	let closed = false;
	panel.on("closed", () => (closed = true));
	/** The page asks for the card's height. */
	const size = (height: number) => {
		let prevented = false;
		panel.webContents.emit("content-bounds-updated", { preventDefault: () => (prevented = true) }, { x: 0, y: 0, width: 440, height });
		assert.ok(prevented, "the app places the panel, not the page");
	};
	return {
		panel,
		call,
		power,
		seen,
		shows,
		size,
		bounds: () => bounds,
		closed: () => closed,
		zoom: (factor: number) => (zoom = factor),
		screen: (state: string) => (screen = state),
	};
}

const SEEN = "urun-live-seen after 2 frames";

test("the panel stays hidden until the card has a size, and says it is seen only once macOS shows it uncovered", () => {
	const app = open();
	assert.deepEqual(app.shows, []);
	app.size(240);
	assert.deepEqual(app.shows, [240]);
	assert.deepEqual(app.bounds(), { x: 100, y: 16, width: 440, height: 240 });
	assert.deepEqual(app.seen, [], "ordering a window in is not a person seeing it");
	app.panel.emit("show");
	assert.deepEqual(app.seen, [SEEN]);
});

test("covered, on a dark display or behind the lock screen, nothing is said to be seen", () => {
	const app = open();
	app.size(240);
	app.screen("locked");
	app.panel.emit("show");
	assert.deepEqual(app.seen, []);
	app.panel.emit("hide");
	app.screen("active");
	app.power.emit("unlock-screen");
	assert.deepEqual(app.seen, [], "unlocked, but still covered");
	app.screen("locked");
	app.panel.emit("show");
	app.screen("active");
	app.power.emit("unlock-screen");
	assert.deepEqual(app.seen, [SEEN]);
});

test("a long card stops at the panel's height, and the app's zoom counts", () => {
	const app = open();
	app.zoom(1.5);
	app.size(200);
	assert.equal(app.bounds().height, 300);
	app.size(900);
	assert.equal(app.bounds().height, 520);
});

test("the panel goes with the call window and with the page that drew it", () => {
	for (const gone of ["the window closes", "the page navigates"]) {
		const app = open();
		if (gone === "the window closes") app.call.emit("closed");
		else app.call.webContents.emit("did-navigate");
		assert.ok(app.closed(), gone);
		assert.equal(app.power.listenerCount("unlock-screen"), 0);
		assert.equal(app.call.listenerCount("closed"), 0);
		assert.equal(app.call.webContents.listenerCount("did-navigate"), 0);
	}
});

test("the panel sits top right of the display, over other apps, hidden at first and never taking the keyboard", () => {
	const options = confirmOptions({ x: 1440, y: 25, width: 1920, height: 1055 });
	assert.deepEqual(
		{ x: options.x, y: options.y, width: options.width, height: options.height },
		{ x: 2904, y: 41, width: 440, height: 520 },
	);
	assert.equal(options.type, "panel");
	assert.equal(options.alwaysOnTop, true);
	assert.equal(options.show, false);
	assert.equal(options.focusable, false);
	assert.equal(confirmOptions({ x: 0, y: 0, width: 800, height: 400 }).height, 368);
	assert.ok(isConfirmWindow("urun-live-confirm:c1"));
	assert.ok(!isConfirmWindow("urun-live-bar"));
});
