#!/usr/bin/env node
// Stands in for `omp --mode rpc` with the urun-live extension. It answers `/urun-live page` as
// omp 19.6 does: by writing the link to URUN_LIVE_PAGE_FILE, then a `response` and a
// `prompt_result` for the prompt. With FAKE_OMP_NO_KEY it first asks for a key (a dialog the app
// must cancel), then warns and finishes the prompt without a page, and stays up, as omp does. With
// FAKE_OMP_SILENT it never answers.
import * as fs from "node:fs";
import * as readline from "node:readline";

const out = frame => process.stdout.write(`${JSON.stringify(frame)}\n`);
const finish = id => {
	out({ type: "response", id, command: "prompt", success: true });
	out({ type: "prompt_result", id, agentInvoked: false, status: "completed", sessionSettled: true });
};
if (!process.env.FAKE_OMP_SILENT) out({ type: "ready", protocolVersion: 1 });
let pageId;
for await (const line of readline.createInterface({ input: process.stdin })) {
	if (process.env.FAKE_OMP_SILENT) continue;
	const frame = JSON.parse(line);
	if (frame.type === "prompt" && frame.message === "/urun-live page") {
		pageId = frame.id;
		if (!process.env.FAKE_OMP_NO_KEY) {
			fs.writeFileSync(process.env.URUN_LIVE_PAGE_FILE, JSON.stringify({ url: "http://127.0.0.1:4321/call#t=abc", pid: process.pid }));
			finish(pageId);
			continue;
		}
		out({ type: "extension_ui_request", id: "ui_1", method: "input", title: "uRun API key" });
	} else if (frame.type === "extension_ui_response" && frame.id === "ui_1" && frame.cancelled) {
		out({ type: "extension_ui_request", id: "ui_0", method: "notify", message: "omp's memory backend (mnemopi) is on beside urun-live's home.", notifyType: "info" });
		out({ type: "extension_ui_request", id: "ui_2", method: "notify", message: "No uRun API key. Run /urun-live key (or set URUN_API_KEY).", notifyType: "warning" });
		finish(pageId);
	}
}
