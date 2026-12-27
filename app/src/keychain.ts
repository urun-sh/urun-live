/**
 * Keeps the uRun API key encrypted with the operating system's store (the macOS Keychain, DPAPI on
 * Windows, the desktop's secret service on Linux): the file holds only ciphertext. Where no such
 * store exists the key is not saved at all and the caller is asked again at the next launch.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { safeStorage } from "electron";

function available(): boolean {
	if (!safeStorage.isEncryptionAvailable()) return false;
	// Linux without a secret service falls back to a hard-coded password: that is not a store.
	return !(process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text");
}

export function loadKey(file: string): string | undefined {
	// No file, no key: and no reason to touch the store, which on macOS is a Keychain call that can
	// block (a locked keychain, a runner with none) before the first run has even asked for anything.
	if (!fs.existsSync(file)) return undefined;
	try {
		return available() ? safeStorage.decryptString(fs.readFileSync(file)) || undefined : undefined;
	} catch {
		return undefined;
	}
}

/** Whether the key was kept. */
export function storeKey(file: string, key: string): boolean {
	if (!available()) return false;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, safeStorage.encryptString(key), { mode: 0o600 });
		return true;
	} catch {
		return false;
	}
}
