#!/usr/bin/env node
// Launches a packaged uRun Live and proves its window shows the call page, rendered, before the
// artifact is called good. It asks the window itself over the DevTools protocol, rather than
// trusting a log line.
//
// By default it serves this checkout's page/dist on a loopback port the way src/page-host.ts does
// and hands the app that link (URUN_LIVE_PAGE_URL). With --omp the app starts omp itself, in a
// temporary folder, as it does for a user; that needs omp on the PATH.
//
// Usage: node scripts/smoke-test-packaged-app.mjs <app-binary> [--omp] [--timeout-ms N]

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const binary = args.find(arg => !arg.startsWith("--"));
if (!binary) {
	console.error("usage: node scripts/smoke-test-packaged-app.mjs <app-binary> [--omp] [--timeout-ms N]");
	process.exit(2);
}
const withOmp = args.includes("--omp");
const timeoutMs = Number(args[args.indexOf("--timeout-ms") + 1]) || 120_000;
const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "page", "dist");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const env = { ...process.env, URUN_LIVE_WORKSPACE: fs.mkdtempSync(path.join(os.tmpdir(), "urun-live-smoke-ws-")) };
let server;
if (!withOmp) {
	const index = '<!doctype html><html><head><meta charset="utf-8"><title>uRun Live</title><link rel="stylesheet" href="/call.css"></head><body><div id="call"></div><script type="module" src="/call.js"></script></body></html>';
	server = http.createServer((request, response) => {
		const name = new URL(request.url, "http://x").pathname;
		if (name === "/" || name === "/call") return response.writeHead(200, { "content-type": "text/html" }).end(index);
		if (name === "/call.js" || name === "/call.css") {
			const type = name.endsWith(".js") ? "text/javascript" : "text/css";
			return response.writeHead(200, { "content-type": type }).end(fs.readFileSync(path.join(dist, name)));
		}
		response.writeHead(404).end();
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	env.URUN_LIVE_PAGE_URL = `http://127.0.0.1:${server.address().port}/call#t=smoke`;
} else {
	// The extension serves the page only with a key, and omp starts only with a model to use; the
	// smoke test never starts a call or a turn, so neither key is used.
	env.URUN_API_KEY ||= "urun_sk_smoke";
	env.ANTHROPIC_API_KEY ||= "smoke";
}

const debugPort = 20000 + Math.floor(Math.random() * 20000);
const childArgs = [`--remote-debugging-port=${debugPort}`, `--user-data-dir=${fs.mkdtempSync(path.join(os.tmpdir(), "urun-live-smoke-profile-"))}`];
// CI's Linux runners and the sandboxes have no usable sandbox for an unprivileged Electron, and the
// sandboxes no display and no /dev/shm: Chromium's headless platform still lays out and runs the page.
if (process.platform === "linux") childArgs.push("--no-sandbox");
if (process.platform === "linux" && !process.env.DISPLAY) childArgs.push("--ozone-platform=headless");
if (process.platform === "linux" && !fs.existsSync("/dev/shm")) childArgs.push("--disable-dev-shm-usage");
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
	// The page drops its code from the address bar once it has read it.
	const page = targets.find(target => target.type === "page" && /^http:\/\/127\.0\.0\.1:\d+\/call$/.test(target.url));
	if (!page) continue;
	const rendered = await evaluate(page, "document.querySelector('#call')?.childElementCount ?? 0").catch(() => 0);
	if (rendered > 0) {
		verdict = { url: page.url, title: await evaluate(page, "document.title") };
		barProblem = await barReachesPage(targets, page);
	}
}

child.kill();
// Electron's helpers can outlive it holding the pipes; nothing more is read from them.
child.stdout.destroy();
child.stderr.destroy();
server?.close();
server?.closeAllConnections();
// Let the process end on its own once its handles close: process.exit() while a handle is
// still closing trips a libuv assertion on Windows (src\win\async.c). The unref'd timer exits
// anyway if something keeps the loop alive.
const finish = code => {
	process.exitCode = code;
	setTimeout(() => process.exit(code), 10_000).unref();
};
if (!verdict || barProblem) {
	console.error(output.slice(-4000));
	console.error(barProblem ?? (exited ? `app exited early: ${JSON.stringify(exited)}` : `the call page did not render within ${timeoutMs} ms`));
	finish(1);
} else {
	console.log(`smoke ok: the window shows ${verdict.url} ("${verdict.title}"), rendered${withOmp ? ", served by the omp the app started" : ""}; the bar's text reached its chat`);
	finish(0);
}
