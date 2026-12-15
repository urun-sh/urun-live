#!/usr/bin/env node
// Stands in for `omp --mode rpc` with the urun-live extension: answers `/urun-live page` by writing
// the link to URUN_LIVE_PAGE_FILE, or, with FAKE_OMP_NO_KEY, by asking for a key (a dialog the
// app must cancel) and then warning and exiting, as omp does when stdin closes.
import * as fs from "node:fs";
import * as readline from "node:readline";

const out = frame => process.stdout.write(`${JSON.stringify(frame)}\n`);
out({ type: "ready", protocolVersion: 1 });
for await (const line of readline.createInterface({ input: process.stdin })) {
	const frame = JSON.parse(line);
	if (frame.type === "prompt" && frame.message === "/urun-live page") {
		out({ type: "response", id: frame.id, command: "prompt", success: true });
		if (!process.env.FAKE_OMP_NO_KEY) {
			fs.writeFileSync(process.env.URUN_LIVE_PAGE_FILE, JSON.stringify({ url: "http://127.0.0.1:4321/call#t=abc", pid: process.pid }));
			continue;
		}
		out({ type: "extension_ui_request", id: "ui_1", method: "input", title: "uRun API key" });
	} else if (frame.type === "extension_ui_response" && frame.id === "ui_1" && frame.cancelled) {
		out({ type: "extension_ui_request", id: "ui_2", method: "notify", message: "No uRun API key. Run /urun-live key (or set URUN_API_KEY).", notifyType: "warning" });
		process.exit(0);
	}
}
