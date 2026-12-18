/**
 * A meeting service the bot can join as a guest from a link. Each driver is one file: it knows its
 * links, and how a guest gets into and out of its web client. The page's ears and mouth are shared
 * (page-media.ts) and installed before any driver runs, so a driver only works the client's UI.
 */
import type { CdpTab } from "./cdp";
import { googleMeet } from "./google-meet";

export type JoinOutcome =
	| { outcome: "admitted"; ms: number }
	| { outcome: "host_denied" | "lobby_timeout" | "ended" | "join_failure"; detail: string };

export interface JoinDriver {
	/** What people call the service ("Google Meet"); also the call's `by`. */
	readonly label: string;
	/** Hosts it takes, for the refusal that lists what is supported. */
	readonly hosts: string;
	/** The link normalised to the one this driver opens, or null when it is not this service's. */
	match(link: string): string | null;
	/** Opens `url` in `tab` and asks to join as `name`, camera off and microphone on, then waits for
	 *  the host's answer. `onStatus` hears each step for the person who asked. */
	join(tab: CdpTab, url: string, name: string, onStatus: (text: string) => void, signal: AbortSignal): Promise<JoinOutcome>;
	/** Why the bot is no longer in the call, or null while it still is. */
	gone(tab: CdpTab): Promise<string | null>;
	/** Leaves the call as a guest (never ends it for everyone). */
	leave(tab: CdpTab): Promise<void>;
}

/** Every service a link may name, first match wins. */
export const DRIVERS: readonly JoinDriver[] = [googleMeet];

/** The driver for `link` and its normalised URL, or why it cannot be joined. */
export function driverFor(link: string, drivers: readonly JoinDriver[] = DRIVERS): { driver: JoinDriver; url: string } | { refused: string } {
	for (const driver of drivers) {
		const url = driver.match(link);
		if (url) return { driver, url };
	}
	return { refused: `I can't join that link. Supported: ${drivers.map(driver => `${driver.label} (${driver.hosts})`).join(", ")}.` };
}
