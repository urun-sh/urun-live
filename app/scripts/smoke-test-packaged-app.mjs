#!/usr/bin/env node
// Throwaway (branch confirm-panel-shots): the packaged Mac app against a stand-in call host that sends `confirm`
// frames, with another app in front. Writes screenshots and results to release/confirm-shots.zip.
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") process.exit(0);
const binary = process.argv[2];
const appDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(appDir, "..", "page", "dist");
const out = fs.mkdtempSync(path.join(os.tmpdir(), "shots-"));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-"));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const results = [];
const say = line => {
	results.push(`${new Date().toISOString()} ${line}`);
	console.log(`[confirm] ${line}`);
};
const run = (command, args, options = {}) => {
	try {
		return execFileSync(command, args, { encoding: "utf8", timeout: 60_000, ...options }).trim();
	} catch (cause) {
		say(`${command} ${args[0] ?? ""} failed: ${String(cause.stderr || cause.message).slice(0, 300)}`);
	}
};

run("npm", ["i", "--no-save", "--no-audit", "--no-fund", "ws@8.18.0"], { cwd: tmp });
const { WebSocketServer } = createRequire(path.join(tmp, "x.js"))("ws");

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>uRun Live</title><link rel="stylesheet" href="/call.css">
<script>navigator.mediaDevices.getUserMedia = () => new Promise(() => {});</script></head><body><div id="call"></div><script type="module" src="/call.js"></script></body></html>`;
const server = http.createServer((request, response) => {
	const name = request.url.split("?")[0];
	if (name === "/call.js" || name === "/call.css") {
		response.writeHead(200, { "content-type": name.endsWith("js") ? "text/javascript" : "text/css" });
		return response.end(fs.readFileSync(path.join(dist, name)));
	}
	response.writeHead(200, { "content-type": "text/html" });
	response.end(HTML);
});
let socket;
const got = [];
new WebSocketServer({ server }).on("connection", ws => {
	socket = ws;
	ws.on("message", data => {
		const frame = JSON.parse(String(data));
		got.push({ at: Date.now(), ...frame });
		say(`page sent ${frame.type}${frame.id ? ` ${frame.id}` : ""}`);
		if (frame.type === "start") ws.send(JSON.stringify({ type: "ready" }));
	});
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const debugPort = 23456;
const env = { ...process.env, URUN_LIVE_PAGE_URL: `${origin}/call#t=x`, URUN_API_KEY: "urun_sk_smoke", URUN_BASE_URL: "http://127.0.0.1:9", HOME: fs.mkdtempSync(path.join(os.tmpdir(), "home-")) };
const app = spawn(binary, [`--remote-debugging-port=${debugPort}`, `--user-data-dir=${fs.mkdtempSync(path.join(os.tmpdir(), "profile-"))}`], { env, stdio: "inherit" });

const targets = async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).filter(target => target.type === "page");
async function cdp(target, method, params) {
	const ws = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		ws.onopen = resolve;
		ws.onerror = reject;
	});
	ws.send(JSON.stringify({ id: 1, method, params }));
	const reply = await new Promise(resolve => (ws.onmessage = event => resolve(JSON.parse(event.data))));
	ws.close();
	return reply.result;
}
const evaluate = async (target, expression) => (await cdp(target, "Runtime.evaluate", { expression, returnByValue: true }))?.result?.value;
async function panel() {
	for (const target of await targets()) {
		if (await evaluate(target, "location.href === 'about:blank' && !!document.querySelector('.oc-confirm')").catch(() => false)) return target;
	}
}
const GEOMETRY = `(() => { const b = document.querySelector('.oc-confirm button').getBoundingClientRect(); return { screenX, screenY, outerWidth, outerHeight, innerHeight, x: b.x + b.width / 2, y: b.y + b.height / 2, disabled: document.querySelector('.oc-confirm button').disabled, visibility: document.visibilityState, focus: document.hasFocus(), card: document.querySelector('.oc-confirm').offsetHeight, bodyScroll: document.querySelector('.oc-confirm-body').scrollHeight }; })()`;

async function waitFor(check, ms) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const value = await check();
		if (value) return value;
		await sleep(100);
	}
}
const sent = (type, id) => got.find(frame => frame.type === type && frame.id === id);
const ask = (id, extra = {}) => {
	const at = Date.now();
	socket.send(JSON.stringify({ type: "confirm", id, kind: "sends", summary: "Send this email to Anna Berg", lines: [{ label: "To", text: "anna.berg@example.com" }, { label: "Subject", text: "Friday's numbers" }, { label: "Text", text: "Hi Anna, the numbers are attached. Can we go through them on Friday at 10?" }], button: "Send", digest: `d-${id}`, expiresInMs: 60_000, ...extra }));
	return at;
};
const end = (id, why) => socket.send(JSON.stringify({ type: "confirm-end", id, why }));
const shot = name => run("screencapture", ["-x", path.join(out, `${name}.png`)]);
const shownAfter = async (id, at, ms = 8000) => {
	const frame = await waitFor(() => sent("confirm-shown", id), ms);
	say(`${id}: ${frame ? `confirm-shown after ${frame.at - at} ms` : `no confirm-shown within ${ms} ms`}`);
	return !!frame;
};

try {
	await waitFor(() => socket, 60_000);
	if (!socket) throw new Error("the page never connected");
	await sleep(3000);
	const note = path.join(tmp, "Notes.txt");
	fs.writeFileSync(note, "Another app, in front of uRun Live.\n\n".repeat(3));
	run("open", ["-a", "TextEdit", note]);
	await sleep(4000);
	run("osascript", ["-e", 'tell application "TextEdit" to set bounds of front window to {40, 40, 1900, 1040}'], { timeout: 20_000 });
	await sleep(1000);
	say(`front app: ${run("osascript", ["-e", 'tell application "System Events" to get name of first process whose frontmost is true'], { timeout: 20_000 })}`);
	shot("0-before");

	// 1. shown over the other app, and pressed with an event Chromium treats as the caller's.
	let at = ask("c1");
	await shownAfter("c1", at);
	await sleep(1000);
	shot("1-panel-over-other-app");
	let target = await panel();
	if (!target) say("c1: no panel target");
	else {
		const g = await evaluate(target, GEOMETRY);
		say(`c1 panel: ${JSON.stringify(g)}`);
		for (const type of ["mousePressed", "mouseReleased"]) await cdp(target, "Input.dispatchMouseEvent", { type, x: g.x, y: g.y, button: "left", clickCount: 1 });
		const press = await waitFor(() => sent("confirm-press", "c1"), 3000);
		say(`c1: ${press ? `confirm-press, digest ${press.digest}` : "no confirm-press"}`);
		await sleep(500);
		shot("2-pressed");
	}
	end("c1", "pressed");
	say(`c1: panel ${(await waitFor(async () => !(await panel()), 3000)) ? "closed" : "STILL OPEN"} after confirm-end`);

	// 2. a real mouse click posted by the system, with the app in the background.
	at = ask("c2", { kind: "deletes", summary: "Delete 3 files", lines: [], button: "Delete" });
	await shownAfter("c2", at);
	await sleep(1500);
	target = await panel();
	if (target) {
		const g = await evaluate(target, GEOMETRY);
		say(`c2 panel: ${JSON.stringify(g)}`);
		shot("3-short-card");
		const swift = path.join(tmp, "click.swift");
		fs.writeFileSync(swift, `import CoreGraphics
import Foundation
let p = CGPoint(x: Double(CommandLine.arguments[1])!, y: Double(CommandLine.arguments[2])!)
func post(_ t: CGEventType) { CGEvent(mouseEventSource: nil, mouseType: t, mouseCursorPosition: p, mouseButton: .left)!.post(tap: .cghidEventTap); usleep(150000) }
post(.mouseMoved); post(.leftMouseDown); post(.leftMouseUp)
`);
		run("swift", [swift, String(g.screenX + g.x), String(g.screenY + g.y)], { timeout: 120_000 });
		const press = await waitFor(() => sent("confirm-press", "c2"), 3000);
		say(`c2: system click ${press ? "gave confirm-press" : "gave NO confirm-press"}`);
		say(`front app after the click: ${run("osascript", ["-e", 'tell application "System Events" to get name of first process whose frontmost is true'], { timeout: 20_000 })}`);
		shot("4-after-system-click");
	} else say("c2: no panel target");
	end("c2", "pressed");
	await sleep(1000);

	// 3. expiry.
	at = ask("c3", { expiresInMs: 4000 });
	await shownAfter("c3", at);
	await sleep(5000);
	say(`c3: after expiry, panel ${(await panel()) ? "STILL OPEN" : "closed"}, confirm-press ${sent("confirm-press", "c3") ? "SENT" : "not sent"}`);

	// 4. stop.
	at = ask("c4");
	await shownAfter("c4", at);
	end("c4", "stop");
	await sleep(1500);
	say(`c4: after stop, panel ${(await panel()) ? "STILL OPEN" : "closed"}`);
	shot("5-after-stop");

	// 5. long contents.
	at = ask("c5", { lines: Array.from({ length: 6 }, (_, i) => ({ label: `Line ${i + 1}`, text: "A long line of contents that wraps. ".repeat(12) })) });
	await shownAfter("c5", at);
	await sleep(1000);
	target = await panel();
	if (target) say(`c5 panel: ${JSON.stringify(await evaluate(target, GEOMETRY))}`);
	shot("6-long");
	end("c5", "request");
	await sleep(1000);

	// 6. covered by a window above the panel's level: no confirm-shown until it is uncovered.
	const cover = path.join(tmp, "cover.swift");
	fs.writeFileSync(cover, `import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let w = NSWindow(contentRect: NSScreen.main!.frame, styleMask: .borderless, backing: .buffered, defer: false)
w.level = .screenSaver
w.backgroundColor = .darkGray
w.isOpaque = true
w.collectionBehavior = [.canJoinAllSpaces, .stationary]
w.orderFrontRegardless()
FileHandle.standardOutput.write("up\\n".data(using: .utf8)!)
RunLoop.main.run()
`);
	run("swiftc", ["-o", path.join(tmp, "cover"), cover], { timeout: 180_000 });
	let covering = spawn(path.join(tmp, "cover"), [], { stdio: ["ignore", "pipe", "inherit"] });
	await new Promise(resolve => covering.stdout.once("data", resolve));
	await sleep(2000);
	at = ask("c6");
	const covered = await shownAfter("c6", at, 5000);
	shot("7-covered");
	covering.kill();
	if (!covered) await shownAfter("c6", Date.now(), 8000);
	await sleep(1000);
	shot("8-uncovered");
	end("c6", "request");
	await sleep(1000);

	// 7. covered after it was seen, then uncovered: a press counts again 500 ms after it is back.
	at = ask("c7");
	await shownAfter("c7", at);
	covering = spawn(path.join(tmp, "cover"), [], { stdio: ["ignore", "pipe", "inherit"] });
	await new Promise(resolve => covering.stdout.once("data", resolve));
	await sleep(2000);
	covering.kill();
	await sleep(2000);
	target = await panel();
	if (target) {
		const g = await evaluate(target, GEOMETRY);
		for (const type of ["mousePressed", "mouseReleased"]) await cdp(target, "Input.dispatchMouseEvent", { type, x: g.x, y: g.y, button: "left", clickCount: 1 });
		say(`c7: press after being covered and uncovered ${(await waitFor(() => sent("confirm-press", "c7"), 3000)) ? "gave confirm-press" : "gave NO confirm-press"}`);
	}
	end("c7", "pressed");
	await sleep(1000);

	// 8. display asleep, then woken: what the runner's display does.
	spawn("pmset", ["displaysleepnow"], { stdio: "inherit" });
	await sleep(6000);
	at = ask("c8");
	const asleep = await shownAfter("c8", at, 5000);
	shot("9-asleep");
	spawn("caffeinate", ["-u", "-t", "30"], { stdio: "inherit" });
	if (!asleep) await shownAfter("c8", Date.now(), 10_000);
	shot("10-after-wake");
	end("c8", "request");
	await sleep(2000);
	at = ask("c9");
	await shownAfter("c9", at);
	shot("11-new-ask-after-wake");
	say(`power log: ${run("sh", ["-c", "pmset -g log | grep -iE 'display is turned|Display' | tail -6"])}`);
} catch (cause) {
	say(`harness failed: ${cause.stack ?? cause}`);
}

fs.writeFileSync(path.join(out, "results.txt"), `${results.join("\n")}\n`);
app.kill();
server.close();
// Only the shots are uploaded: the installers would make the download hundreds of MB.
run("sh", ["-c", `cd "${out}" && for f in *.png; do sips -Z 1600 "$f" >/dev/null; done; rm -f "${appDir}"/release/*.zip "${appDir}"/release/*.dmg "${appDir}"/release/*.blockmap && zip -q "${appDir}/release/confirm-shots.zip" *`]);
process.exit(0);
