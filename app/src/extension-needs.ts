/**
 * What the packaged extension asks of the app, in an `app.json` beside its `src/`
 * (scripts/stage-extension.mjs). This repo's own extension has none and asks for nothing.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export interface ExtensionNeeds {
	/** It acts on this computer's own screen: on macOS the caller is asked for what that takes before the call page. */
	ownScreen?: boolean;
	/** Set for the agent's process, over the caller's own environment. */
	env?: Record<string, string>;
}

/** The needs of the extension whose entry (`<dir>/src/index.ts`) is `entry`. */
export function extensionNeeds(entry: string): ExtensionNeeds {
	const file = path.join(path.dirname(entry), "..", "app.json");
	return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as ExtensionNeeds) : {};
}
