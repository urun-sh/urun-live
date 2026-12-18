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
	/** Turns the bot's camera on in the call (its picture is page-video.ts's camera canvas); true once on. */
	cameraOn?(tab: CdpTab): Promise<boolean>;
	/** Presents the screen the page's getDisplayMedia answers with (page-video.ts); true once presenting. */
	startPresenting?(tab: CdpTab): Promise<boolean>;
	/** Stops presenting; true once the client shows it stopped. */
	stopPresenting?(tab: CdpTab): Promise<boolean>;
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

export interface JoinArgs {
	link: string;
	/** The name to ask to join under (`--name`, the rest of the words up to the next flag). */
	name?: string;
	/** A call host's relay socket (`--relay <ws-url>`). */
	relay?: string;
}

/** `<link> [--name <name>] [--relay <ws-url>]`; undefined without a link or with a bad relay. */
export function parseJoinArgs(text: string): JoinArgs | undefined {
	const words = text.trim().split(/\s+/).filter(Boolean);
	const link = words.shift();
	if (!link || link.startsWith("--")) return undefined;
	const args: JoinArgs = { link };
	while (words.length > 0) {
		const flag = words.shift();
		if (flag === "--relay") {
			const relay = (words.shift() ?? "").replace(/^<(.*)>$/, "$1");
			if (!/^wss?:\/\/[^\s/]+/.test(relay)) return undefined;
			args.relay = relay;
		} else if (flag === "--name") {
			const end = words.findIndex(word => word.startsWith("--"));
			const name = words.splice(0, end < 0 ? words.length : end).join(" ");
			if (!name) return undefined;
			args.name = name;
		} else {
			return undefined;
		}
	}
	return args;
}
