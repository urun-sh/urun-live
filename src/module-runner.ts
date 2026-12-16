/**
 * Runs a module's code on the shown screen (⚡ fast mode). The code is the body of an async function
 * whose parameters are the helpers below, DOM and CDP first; `dexter` is the pixel action (the held
 * Dexter session sees the screen and does one mouse gesture). The host (the controller) owns the
 * screen, so the caller taking control aborts the run between helper calls.
 */
import { setTimeout as sleep } from "node:timers/promises";
import type { Module } from "./module";

/** What a module's code can do on the shown screen. */
export interface ModuleHost {
	/** Opens `url` in the shared browser (a bare host gets https://). */
	goto(url: string): Promise<void>;
	/** Clicks the control with that accessible role and name. */
	click(role: string, name: string): Promise<void>;
	/** Replaces the text of a field. */
	fill(role: string, name: string, text: string): Promise<void>;
	/** Presses one key or chord ("Enter", "Control+a"). */
	press(key: string): Promise<void>;
	/** Types text into the focused element. */
	type(text: string): Promise<void>;
	/** Runs a JavaScript expression in the page and returns its value. */
	evaluate(expression: string): Promise<unknown>;
	/** One mouse gesture by Dexter, which sees only the screen: "Click the \"Comments\" link under the first story". */
	dexter(instruction: string): Promise<void>;
}

/** A module's code gets this long. */
export const MODULE_TIMEOUT_MS = 60_000;

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...values: unknown[]) => Promise<unknown>;

/** `url` as an address the browser opens: a bare host gets https://. */
export function pageUrl(url: string): string {
	const trimmed = url.trim();
	return /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

/** Runs `module.code`; rejects with what failed (a thrown error, the timeout, or `signal`). */
export async function runModule(module: Module, host: ModuleHost, signal: AbortSignal, timeoutMs: number = MODULE_TIMEOUT_MS): Promise<void> {
	const guard = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
		if (signal.aborted) throw new Error("preempted by the user");
		return fn(...args);
	};
	const helpers = {
		goto: guard((url: string) => host.goto(pageUrl(String(url)))),
		click: guard((role: string, name: string) => host.click(String(role), String(name))),
		fill: guard((role: string, name: string, text: string) => host.fill(String(role), String(name), String(text))),
		press: guard((key: string) => host.press(String(key))),
		type: guard((text: string) => host.type(String(text))),
		evaluate: guard((expression: string) => host.evaluate(String(expression))),
		dexter: guard((instruction: string) => host.dexter(String(instruction))),
		sleep: guard((ms: number) => sleep(Math.min(Math.max(0, Number(ms) || 0), 10_000))),
	};
	let body: (...values: unknown[]) => Promise<unknown>;
	try {
		body = new AsyncFunction(...Object.keys(helpers), module.code);
	} catch (error) {
		throw new Error(`${module.name}: the code does not compile: ${error instanceof Error ? error.message : String(error)}`);
	}
	const timer = AbortSignal.timeout(timeoutMs);
	const stopped = new Promise<never>((_, reject) => {
		const stop = (reason: string) => () => reject(new Error(reason));
		timer.addEventListener("abort", stop(`${module.name} ran past ${timeoutMs / 1000} s`));
		signal.addEventListener("abort", stop("preempted by the user"));
	});
	await Promise.race([body(...Object.values(helpers)), stopped]);
}
