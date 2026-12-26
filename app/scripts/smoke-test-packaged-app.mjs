#!/usr/bin/env node
// Launches a packaged uRun Live as a user on a clean machine would (a fresh home, no omp
// installed, nothing configured) and proves its window shows the call page, rendered and served
// by the omp bundled with the app, before the artifact is called good. It asks the window itself
// over the DevTools protocol, and the app's log which omp served the page, rather than trusting
// either alone.
//
// The extension serves the page only with a uRun API key, and omp starts only with a model to use;
// without --call the test never starts a call or a turn, so stand-ins do. With --call it needs a
// real URUN_API_KEY and waits for the page's call to connect.
//
// The packaged app carries its own LGPL ffmpeg (no system one is needed, and no GPL part): the test
// runs the one in its resources through the commands of the screen share and of Create mode, with
// the H.264 encoder the app names for this OS (smoke-ffmpeg.mjs).
//
// On macOS it also starts a copy of the bundled omp signed with the hardened runtime and the
// entitlements a Developer ID build gives it (build/entitlements.mac.inherit.plist), and proves
// that omp serves the page too.
//
// First launch: with no flag it first launches the app again on a clean home with no key (--first-run),
// and requires the window to ask for the uRun API key, not for a folder, and to take a pasted key
// through the form. uRun is made unreachable, so the page must answer that it could not check the key.
//
// Usage: node scripts/smoke-test-packaged-app.mjs <app-binary> [--call | --first-run] [--timeout-ms N]

import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { checkBundledFfmpeg } from "./smoke-ffmpeg.mjs";

const args = process.argv.slice(2);
const binary = args.find(arg => !arg.startsWith("--"));
if (!binary) {
	console.error("usage: node scripts/smoke-test-packaged-app.mjs <app-binary> [--call] [--timeout-ms N]");
	process.exit(2);
}
const withCall = args.includes("--call");
const firstRun = args.includes("--first-run");
if (!withCall && !firstRun) {
	const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), binary, "--first-run", ...(args.includes("--timeout-ms") ? ["--timeout-ms", args[args.indexOf("--timeout-ms") + 1]] : [])], { stdio: "inherit" });
	if (result.status !== 0) process.exit(result.status ?? 1);
}
const timeoutMs = Number(args[args.indexOf("--timeout-ms") + 1]) || 120_000;
const appDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const temp = prefix => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

if (withCall && !process.env.URUN_API_KEY) {
	console.error("--call needs a real URUN_API_KEY");
	process.exit(2);
}
const home = temp("urun-live-smoke-home-");
const env = {
	...process.env,
	HOME: home,
	USERPROFILE: home,
	URUN_LIVE_WORKSPACE: temp("urun-live-smoke-ws-"),
	URUN_API_KEY: process.env.URUN_API_KEY || "urun_sk_smoke",
	// The app asks uRun which model the agent runs on: not the real uRun, unless a real call is tested.
	...(withCall ? {} : { URUN_BASE_URL: "http://127.0.0.1:9" }),
	ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || "smoke",
};
// Linux asks the user before it downloads Cisco's OpenH264; a script answers for them, and the app downloads, verifies and links it.
env.URUN_LIVE_OPENH264 = "on";
for (const name of ["URUN_LIVE_PAGE_URL", "URUN_LIVE_OMP", "URUN_LIVE_EXTENSION", "PI_CODING_AGENT_DIR"]) delete env[name];
if (firstRun) {
	// Nothing configured: no key, no folder, and a uRun nobody can reach, so the key form is the only way on.
	for (const name of ["URUN_LIVE_WORKSPACE", "URUN_API_KEY", "ANTHROPIC_API_KEY", "URUN_LIVE_KEY_FILE"]) delete env[name];
	env.URUN_BASE_URL = "http://127.0.0.1:9";
	// A login shell on a developer's machine may export a key; the first run must not see one.
	env.SHELL = "/bin/sh";
}
const ompOnPath = (env.PATH ?? "")
	.split(path.delimiter)
	.flatMap(dir => ["omp", "omp.exe", "omp.cmd"].map(name => path.join(dir, name)))
	.find(file => fs.existsSync(file));
console.log(`omp on PATH: ${ompOnPath ?? "none"}; home: ${home} (fresh)`);

if (!firstRun) {
	try {
		console.log(await checkBundledFfmpeg(binary));
	} catch (cause) {
		console.error(cause instanceof Error ? cause.message : String(cause));
		process.exit(1);
	}
}

const debugPort = 20000 + Math.floor(Math.random() * 20000);
const childArgs = [`--remote-debugging-port=${debugPort}`, `--user-data-dir=${temp("urun-live-smoke-profile-")}`];
// CI's Linux runners and the sandboxes have no usable sandbox for an unprivileged Electron, and the
// sandboxes no display and no /dev/shm: Chromium's headless platform still lays out and runs the page.
if (process.platform === "linux") childArgs.push("--no-sandbox");
if (process.platform === "linux" && !process.env.DISPLAY) childArgs.push("--ozone-platform=headless");
if (process.platform === "linux" && !fs.existsSync("/dev/shm")) childArgs.push("--disable-dev-shm-usage");
// A call asks for the microphone; a machine without one gets Chromium's fake device.
if (withCall) childArgs.push("--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream");
const child = spawn(binary, childArgs, { env, stdio: ["ignore", "pipe", "pipe"] });
let output = "";
child.stdout.on("data", chunk => (output += chunk));
child.stderr.on("data", chunk => (output += chunk));
let exited;
child.on("exit", (code, signal) => (exited = { code, signal }));

/** Evaluates `expression` in a window's page over CDP, awaiting it when it is a promise. */
async function evaluate(target, expression) {
	const socket = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		socket.onopen = resolve;
		socket.onerror = reject;
	});
	socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
	const reply = await new Promise(resolve => (socket.onmessage = event => resolve(JSON.parse(event.data))));
	socket.close();
	return reply.result?.result?.value;
}

/**
 * The "control computer" bar: text submitted in its window reaches the call page as the caller's
 * chat. Here no call is up, so the page lists it as not sent; the chat panel shows it either way.
 */
async function barReachesPage(targets, page) {
	const bar = targets.find(target => target.type === "page" && target.url.endsWith("/bar.html"));
	if (!bar) return "no bar window";
	const text = "smoke: hello from the bar";
	const problem = await evaluate(bar, `window.urunBar.submit(${JSON.stringify(text)})`);
	if (problem !== null) return `the bar refused: ${JSON.stringify(problem)}`;
	const open = "document.querySelector('.oc-chat-list') || document.querySelector('.oc-chatbtn, .oc-ended .oc-take-control')?.click()";
	for (let tries = 0; tries < 20; tries++) {
		await evaluate(page, open);
		if ((await evaluate(page, "document.querySelector('.oc-chat-list')?.textContent ?? ''")).includes(text)) return null;
		await sleep(250);
	}
	return "the bar's text never showed in the page's chat";
}

let verdict;
let shown;
let pasted = false;
let barProblem;
const deadline = Date.now() + timeoutMs;
while (Date.now() < deadline && !exited && !verdict) {
	await sleep(500);
	let targets;
	try {
		targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
	} catch {
		continue;
	}
	// Not the "control computer" bar's window: what the app says, and the call page, are in the other one.
	const pageTarget = targets.find(target => target.type === "page" && !target.url.endsWith("/bar.html"));
	// The app's own message (starting, or why it could not), for the failure report.
	if (pageTarget?.url.startsWith("data:")) shown = await evaluate(pageTarget, "document.body?.innerText").catch(() => shown);
	if (firstRun) {
		if (!pageTarget || !shown) continue;
		if (/Could not reach uRun to check the key/.test(shown)) verdict = { text: shown };
		else if (!pasted && /Connect your uRun account/.test(shown) && (await evaluate(pageTarget, "!!document.querySelector('form input[type=password][name=key]') && [...document.links].some(a => a.href.includes('console.urun.sh'))"))) {
			pasted = true;
			await evaluate(pageTarget, "document.querySelector('input[name=key]').value = 'urun_sk_smoke'; document.querySelector('form').requestSubmit(); true");
		}
		continue;
	}
	// The page drops its code from the address bar once it has read it.
	const page = targets.find(target => target.type === "page" && /^http:\/\/127\.0\.0\.1:\d+\/call$/.test(target.url));
	if (!page) continue;
	const state = await evaluate(page, "({ rendered: document.querySelector('#call')?.childElementCount ?? 0, phase: document.querySelector('[role=status][data-phase]')?.dataset.phase, status: document.querySelector('[role=status][data-phase]')?.textContent })").catch(() => undefined);
	if (!state?.rendered) continue;
	if (withCall && state.phase !== "live") {
		shown = `call page: ${state.phase}: ${state.status}`;
		continue;
	}
	verdict = { url: page.url, title: await evaluate(page, "document.title"), ...state };
	barProblem = await barReachesPage(targets, page);
}

/** The app prints where its log is; the log says which omp it started. */
const logFile = /^uRun Live log: (.+)$/m.exec(output)?.[1]?.trim();
const log = logFile && fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
const ompLine = /omp: (.+) \((bundled|configured)\)/.exec(log);

child.kill();
// Electron's helpers can outlive it holding the pipes; nothing more is read from them.
child.stdout.destroy();
child.stderr.destroy();
// Let the process end on its own once its handles close: process.exit() while a handle is
// still closing trips a libuv assertion on Windows (src\win\async.c). The unref'd timer exits
// anyway if something keeps the loop alive.
const finish = code => {
	process.exitCode = code;
	setTimeout(() => process.exit(code), 10_000).unref();
};

// The app logs which omp it chose before it asks for a key, so a first run proves the bundled omp is
// the one it would start, though it starts none until a key is pasted: the condition is the same.
if (!verdict || barProblem || ompLine?.[2] !== "bundled") {
	console.error(output.slice(-4000));
	if (shown) console.error(`the window shows: ${shown}`);
	if (log) console.error(`app log (${logFile}):\n${log.slice(-4000)}`);
	console.error(
		exited
			? `app exited early: ${JSON.stringify(exited)}`
			: !verdict
				? firstRun
					? `first run: no key page, or the pasted key was not taken${pasted ? "" : " (it was never shown)"}, within ${timeoutMs} ms`
					: `the call page did not ${withCall ? "connect" : "render"} within ${timeoutMs} ms`
				: (barProblem ?? `${firstRun ? "the app did not choose" : "the page was not served by"} the bundled omp (log: ${ompLine?.[0] ?? "no omp line"})`),
	);
	finish(1);
} else if (firstRun) {
	console.log(`smoke ok: first run on a clean home chose the bundled omp ${ompLine[1]}, asked for the API key (no folder, nothing about omp), took the pasted key, and said: ${verdict.text.replace(/\s+/g, " ").trim()}`);
	finish(0);
} else {
	console.log(`app log (${logFile}):\n${log.trimEnd()}`);
	if (process.platform === "linux" && !/OpenH264: on/.test(log)) {
		console.error("the app did not download and turn on Cisco's OpenH264 (no 'OpenH264: on' in its log)");
		finish(1);
	} else {
		console.log(
			`smoke ok: the window shows ${verdict.url} ("${verdict.title}"), rendered, served by the bundled omp ${ompLine[1]}${withCall ? `; call ${verdict.phase}: ${verdict.status}` : ""}; the bar's text reached its chat`,
		);
		if (process.platform === "darwin") await hardenedOmp(ompLine[1]);
		finish(process.exitCode ?? 0);
	}
}

/** The bundled omp, re-signed ad hoc with the hardened runtime and the bundle's entitlements, serves the page. */
async function hardenedOmp(bundled) {
	const { startOmp } = await import("../src/omp.ts");
	// How electron-builder signed the omp in the bundle, next to how the app itself is signed.
	const signature = file =>
		spawnSync("codesign", ["-dv", file], { encoding: "utf8" })
			.stderr.split("\n")
			.filter(line => /^(Identifier|CodeDirectory|Signature|Authority|TeamIdentifier)/.test(line))
			.join("; ");
	console.log(`bundled omp signature: ${signature(bundled)}`);
	console.log(`app signature: ${signature(path.join(path.dirname(bundled), "..", "..", ".."))}`);
	const copy = path.join(temp("urun-live-smoke-omp-"), "omp");
	fs.copyFileSync(bundled, copy);
	execFileSync("codesign", ["--force", "--sign", "-", "--options", "runtime", "--entitlements", path.join(appDir, "build", "entitlements.mac.inherit.plist"), copy]);
	console.log(`re-signed ${copy}: ${/flags=\S+/.exec(spawnSync("codesign", ["-dv", copy], { encoding: "utf8" }).stderr)?.[0]}`);
	const extension = path.join(path.dirname(bundled), "..", "urun-live", "src", "index.ts");
	const server = startOmp({ omp: copy, extensions: [extension], cwd: env.URUN_LIVE_WORKSPACE, env: { ...env, HOME: temp("urun-live-smoke-home-") }, timeoutMs: 30_000 });
	try {
		console.log(`smoke ok: the bundled omp under the hardened runtime serves ${(await server.page).replace(/#.*/, "")}`);
	} catch (error) {
		console.error(`the bundled omp under the hardened runtime failed: ${error.message}`);
		process.exitCode = 1;
	} finally {
		server.stop();
	}
}
