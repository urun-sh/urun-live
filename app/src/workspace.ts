/**
 * The folder the agent works in. A fresh install has no setting and must not ask: it gets a
 * default folder of its own, created on first use. Choosing another folder is an optional setting.
 *
 * Plain Node, no Electron, so it runs under `node --test`.
 */
import * as fs from "node:fs";

export interface WorkspaceOptions {
	/** `URUN_LIVE_WORKSPACE`: a developer's override, used as given. */
	fromEnv?: string;
	/** The folder the caller chose in the File menu, if any. */
	saved?: string;
	/** The app's own folder, used when nothing else applies or the chosen one is gone. */
	defaultDir: string;
}

function isDirectory(dir: string): boolean {
	try {
		return fs.statSync(dir).isDirectory();
	} catch {
		return false;
	}
}

export function resolveWorkspace({ fromEnv, saved, defaultDir }: WorkspaceOptions): string {
	const given = fromEnv?.trim();
	if (given) return given;
	if (saved && isDirectory(saved)) return saved;
	fs.mkdirSync(defaultDir, { recursive: true });
	return defaultDir;
}
