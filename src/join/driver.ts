/**
 * A meeting service the bot can join as a guest from a link. Each driver is one file: it knows its
 * links, and drives the service's web client through the vendored Vexa join layer (vexa/). The page's
 * ears and mouth are shared (page-media.ts) and installed before any driver runs.
 */
import type { Page } from "playwright-core";
import { googleMeet } from "./google-meet";
import { jitsi } from "./jitsi";
import { teams } from "./teams";
import type { Platform } from "./vexa";
import { zoom } from "./zoom";

export type JoinOutcome =
	| { outcome: "admitted"; ms: number }
	| { outcome: "host_denied" | "lobby_timeout" | "ended" | "join_failure"; detail: string };

export interface JoinRequest {
	url: string;
	/** The name to ask to join under. */
	name: string;
	/** Each step, for the person who asked. */
	onStatus(text: string): void;
	/** The join layer's own log lines. */
	log(line: string): void;
	/** A diagnostic screenshot the join layer takes at a checkpoint. */
	onCheckpoint(page: Page, name: string): Promise<void>;
}

/** One message someone else posted in the meeting's own chat. */
export interface MeetingChatMessage {
	from: string;
	text: string;
	/** Epoch ms the room heard of it. */
	at: number;
}

export type ChatSendOutcome = { outcome: "sent" } | { outcome: "failed"; detail: string };

export interface JoinDriver {
	/** What people call the service ("Google Meet"); also the call's `by`. */
	readonly label: string;
	/** Hosts it takes, for the refusal that lists what is supported. */
	readonly hosts: string;
	/** Vexa's name for the service: what its client offers the bot (Present on Google Meet and Teams). */
	readonly platform?: Platform;
	/** The link normalised to the one this driver opens, or null when it is not this service's. */
	match(link: string): string | null;
	/** Opens the link in `page` and asks to join, then waits for the host's answer. */
	join(page: Page, request: JoinRequest): Promise<JoinOutcome>;
	/** Calls `onGone` once the bot is no longer in the call; returns a stop. */
	watch(page: Page, onGone: (why: string) => void): () => void;
	/** How many people other than the bot are in the call, or undefined when the page can't tell. */
	others?(page: Page): Promise<number | undefined>;
	/** Leaves the call as a guest (never ends it for everyone). */
	leave(page: Page): Promise<void>;
	/** Streams each message others post in the meeting chat from now on (never the bot's own, posted
	 *  as `name`) to `onMessage`; resolves once it watches, with the function that stops it. */
	readChat?(page: Page, name: string, onMessage: (message: MeetingChatMessage) => void): Promise<() => void>;
	/** Posts `text` in the meeting chat, as one or more messages, each checked to have landed. */
	sendChat?(page: Page, text: string): Promise<ChatSendOutcome>;
}

/** Every service a link may name, first match wins. */
export const DRIVERS: readonly JoinDriver[] = [googleMeet, zoom, teams, jitsi];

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
