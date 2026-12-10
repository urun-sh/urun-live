import { spawn } from "node:child_process";

export interface RunOptions {
	/** Written to the child's stdin, which is closed after it. */
	input?: Buffer;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	/** Killed past this; the promise rejects. */
	timeoutMs?: number;
}

/** Runs `bin` to completion and resolves its stdout; rejects with its last stderr lines on failure. */
export function run(bin: string, args: string[], options: RunOptions = {}): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const child = spawn(bin, args, { cwd: options.cwd, env: options.env, stdio: [options.input ? "pipe" : "ignore", "pipe", "pipe"] });
	let out = "";
	let err = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		out += chunk.toString();
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		err += chunk.toString();
	});
	const timer = options.timeoutMs ? setTimeout(() => child.kill("SIGKILL"), options.timeoutMs) : undefined;
	child.on("error", error => {
		clearTimeout(timer);
		reject(error);
	});
	child.on("close", (code, signal) => {
		clearTimeout(timer);
		if (code === 0) resolve(out);
		else {
			const why = signal ? `was killed (${signal})` : `exited ${code}`;
			// npx's update notices and HyperFrames' machine-readable lines come last and hide the error.
			const lines = (err || out).split("\n").filter(line => line.trim() && !/^(npm (notice|warn)|@hf-)/.test(line.trim()));
			reject(new Error(`${bin} ${why}: ${lines.slice(-3).join(" ").trim()}`));
		}
	});
	if (options.input && child.stdin) {
		// The child may exit before it reads everything (an error); the close event reports that.
		child.stdin.on("error", () => {});
		child.stdin.end(options.input);
	}
	return promise;
}
