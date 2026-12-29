/**
 * `/urun-live page`: the call page on this machine. A loopback server hands the browser the call
 * page (page/dist, the same CallRoom a hosted call page renders) and stands in for its call host:
 * the page's `/voice/call` socket and the voice call's bridge socket (`/bridge/<nonce>`, dialed by
 * this extension) meet here, and text frames pass between them both ways. Media never does: the page
 * plays the bot's voice, avatar and shared screen from their rooms and sends the mic into the
 * voice session's room, and this server offers no WebRTC peer. The one exception is the mic while
 * ⚡ fast mode is on, which the bot must hear too: the page's binary frames, passed to the bridge.
 *
 * The page proves it came from this server's own link with the code in that link's fragment (sent
 * back as the start frame's `grant`): random per server, never in a request line. Requests must name
 * this server as their Host, and the page's socket must come from its origin, so another site in
 * the browser cannot reach it.
 *
 * A guest joins the same call's Create-mode workspace on an invite of its own (page-guest.ts, which
 * says what reaches them). The server listens on loopback only; a guest on another machine comes
 * through a proxy the owner runs (`guestUrl`, e.g. `tailscale serve`), and from that origin only an
 * invited guest gets in.
 *
 * Chat is the one bridge frame this server answers itself, as a hosted call host does: the caller's
 * typed `chat {id, text}` (the page's chat panel, or the desktop app's "control computer" bar) goes
 * into the call as typed speech, the way the caller's voice does, and is echoed back as
 * `chat {who: "you", id, text}` once it is in; when it cannot go in, a `chat {who: "bot"}` says why.
 */
import { randomBytes } from "node:crypto";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { GuestSeat, parseFrame, secretMatches } from "./page-guest";

// Not `import.meta.dir`: that is Bun's, and Pi runs on Node, where it failed the whole extension at load.
const DIST = fileURLToPath(new URL("../page/dist", import.meta.url));
/** Frames the page sends before the bridge attaches (mute, camera on): a few at most. */
const EARLY_FRAMES_MAX = 64;
/** The most a guest sends in one frame: a chat message of the longest kind. */
const GUEST_FRAME_MAX = 16 * 1024;
/** Close code for a socket this server refuses. */
const REFUSED = 4403;

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>uRun Live</title>
<link rel="stylesheet" href="/call.css">
</head>
<body>
<div id="call"></div>
<script type="module" src="/call.js"></script>
</body>
</html>
`;

/** A page's socket: the owner's once it starts a call (`call`), a guest's once it knocks (`seat`). */
type PageLeg = { kind: "page"; remote: boolean; login?: string; call: Call | null; seat: GuestSeat | null };
type Leg = PageLeg | { kind: "bridge"; nonce: string };

/** What this server uses of a Bun server socket. */
type Socket = { data: Leg; send(message: string | Uint8Array): void; close(code?: number): void };

/** One call: the page's socket, the bridge's once the voice call dials it, and the guest's seat. */
type Call = {
	nonce: string;
	page: Socket;
	bridge: Socket | null;
	early: string[];
	seat: GuestSeat;
};

export interface PageHost {
	/** The page's link, its code in the fragment. */
	readonly url: string;
	stop(): void;
}

export interface PageHostOptions {
	/** The loopback port; OS-picked when left out. */
	port?: number;
	/** The https origin of the owner's proxy to `port`, where guests on other machines open their invite. */
	guestUrl?: string;
}

/** `guestUrl` as an origin; throws when a guest could not be reached through it. */
function guestOrigin({ guestUrl, port }: PageHostOptions): URL | undefined {
	if (!guestUrl) return undefined;
	const url = URL.canParse(guestUrl) ? new URL(guestUrl) : null;
	if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) throw new Error(`The guest URL is not an http(s) address: ${guestUrl}`);
	if (!port) throw new Error("A guest URL needs the page's port set too (URUN_LIVE_PAGE_PORT), for the proxy to reach it.");
	return url;
}

/**
 * Serves the call page on 127.0.0.1. A page's start frame runs `startCall(bridgeUrl)`, which starts
 * the voice call on that bridge; it rejects when no call can start (one is already running, no
 * key), and the page is told why. A chat frame on a started call runs `say(text)`, which throws when
 * the call cannot take it.
 */
export function servePage(startCall: (bridgeUrl: string) => Promise<void>, say: (text: string) => void, options: PageHostOptions = {}): PageHost {
	const guest = guestOrigin(options);
	const code = randomBytes(24).toString("base64url");
	const calls = new Map<string, Call>();

	const end = (call: Call, reason?: string) => {
		calls.delete(call.nonce);
		call.seat.close("The host ended the call.");
		if (reason) call.page.send(JSON.stringify({ type: "ended", reason }));
		call.page.close(1000);
		call.bridge?.close(1000);
	};

	const refuse = (page: Socket, reason: string) => {
		page.send(JSON.stringify({ type: "ended", reason }));
		page.close(REFUSED);
	};

	/** A frame for the bridge, held while it is not attached yet. */
	const toBridge = (call: Call, frame: string) => {
		if (call.bridge) call.bridge.send(frame);
		else if (call.early.length < EARLY_FRAMES_MAX) call.early.push(frame);
	};

	const sayIn = (call: Call, text: string) => {
		if (!call.bridge) throw new Error("the call is still connecting");
		say(text);
	};

	/** The owner's start frame carries this server's code; a guest's carries an open invite's and a name. */
	const onStart = (page: Socket, leg: PageLeg, frame: Record<string, unknown>) => {
		if (leg.call || leg.seat) return;
		if (!leg.remote && secretMatches(frame.grant, code)) return startOwner(page, leg);
		const invited = [...calls.values()].find(call => call.seat.invitedBy(frame.grant));
		if (invited) {
			if (!invited.seat.knock(page, frame.name, leg.login)) return refuse(page, "Someone is already using this invite.");
			leg.seat = invited.seat;
			return;
		}
		refuse(
			page,
			leg.remote || typeof frame.name === "string"
				? "This invite is not open any more. Ask the host for a new link."
				: "This call link is not from this server. Run /urun-live page again.",
		);
	};

	const startOwner = (page: Socket, leg: PageLeg) => {
		const nonce = randomBytes(16).toString("base64url");
		const call: Call = {
			nonce,
			page,
			bridge: null,
			early: [],
			seat: new GuestSeat({
				owner: page,
				toBridge: frame => toBridge(call, frame),
				say: text => sayIn(call, text),
				link: invite => `${guest?.origin ?? `http://127.0.0.1:${server.port}`}/call#g=${invite}`,
				remote: guest !== undefined,
			}),
		};
		leg.call = call;
		calls.set(nonce, call);
		startCall(`ws://127.0.0.1:${server.port}/bridge/${nonce}`).catch((error: unknown) =>
			end(call, error instanceof Error ? error.message : String(error)),
		);
	};

	/** A chat frame goes into the call as typed speech; true when `frame` was one. */
	const onChat = (call: Call, frame: Record<string, unknown>): boolean => {
		if (frame.type !== "chat" || typeof frame.text !== "string") return false;
		const text = frame.text.trim();
		const id = typeof frame.id === "string" ? { id: frame.id } : {};
		if (!text) return true;
		try {
			sayIn(call, text);
		} catch (error) {
			call.page.send(JSON.stringify({ type: "chat", who: "bot", text: `Not sent: ${error instanceof Error ? error.message : String(error)}` }));
			return true;
		}
		call.page.send(JSON.stringify({ type: "chat", who: "you", ...id, text }));
		call.seat.ownerSaid(text);
		return true;
	};

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: options.port ?? 0,
		async fetch(request, server) {
			const url = new URL(request.url);
			const local = `127.0.0.1:${server.port}`;
			const host = request.headers.get("host");
			if (host !== local && host !== guest?.host) return new Response("Forbidden", { status: 403 });
			if (url.pathname === "/voice/call") {
				const origin = request.headers.get("origin");
				// The origin says which page this is: some proxies rewrite Host to the loopback one.
				const remote = guest !== undefined && origin === guest.origin;
				if (!remote && !(host === local && origin === `http://${local}`)) return new Response("Forbidden", { status: 403 });
				// Tailscale names its users' requests, and strips a client's own copy of the header.
				const login = remote && guest.hostname.endsWith(".ts.net") ? request.headers.get("tailscale-user-login") : null;
				const data: PageLeg = { kind: "page", remote, ...(login ? { login } : {}), call: null, seat: null };
				return server.upgrade(request, { data }) ? undefined : new Response("Upgrade required", { status: 426 });
			}
			const bridge = /^\/bridge\/([\w-]+)$/.exec(url.pathname);
			if (bridge) {
				const call = host === local ? calls.get(bridge[1]) : undefined;
				if (!call || call.bridge) return new Response("Not found", { status: 404 });
				return server.upgrade(request, { data: { kind: "bridge", nonce: call.nonce } }) ? undefined : new Response("Upgrade required", { status: 426 });
			}
			if (request.method !== "GET") return new Response("Not found", { status: 404 });
			if (url.pathname === "/" || url.pathname === "/call") {
				return new Response(INDEX_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
			}
			if (url.pathname === "/call.js" || url.pathname === "/call.css") {
				const file = Bun.file(path.join(DIST, url.pathname.slice(1)));
				if (!(await file.exists())) return new Response("Not found", { status: 404 });
				return new Response(file, { headers: { "cache-control": "no-store" } });
			}
			return new Response("Not found", { status: 404 });
		},
		websocket: {
			data: {} as Leg,
			open(socket) {
				const leg = socket.data;
				if (leg.kind !== "bridge") return;
				const call = calls.get(leg.nonce);
				if (!call || call.bridge) return socket.close(REFUSED);
				call.bridge = socket;
				for (const frame of call.early.splice(0)) socket.send(frame);
			},
			message(socket, message) {
				const leg = socket.data;
				if (typeof message !== "string") {
					// Only the owner's mic goes on to the bot.
					if (leg.kind === "page") leg.call?.bridge?.send(message);
					return;
				}
				if (leg.kind === "bridge") {
					calls.get(leg.nonce)?.seat.fromBridge(message);
					return;
				}
				if (leg.seat) {
					const frame = message.length <= GUEST_FRAME_MAX ? parseFrame(message) : null;
					if (frame) leg.seat.fromGuest(socket, frame);
					return;
				}
				const call = leg.call;
				if (!call) {
					const frame = parseFrame(message);
					if (frame?.type === "start") onStart(socket, leg, frame);
					return;
				}
				// Only these can be the host's own; the rest pass to the bridge unread.
				const frame = message.includes('"chat"') || message.includes('"guest-') || message.includes('"create-') ? parseFrame(message) : null;
				if (frame && (call.seat.fromOwner(frame) || onChat(call, frame))) return;
				toBridge(call, message);
			},
			close(socket) {
				const leg = socket.data;
				if (leg.kind === "page" && leg.seat) return leg.seat.left(socket);
				const call = leg.kind === "bridge" ? calls.get(leg.nonce) : leg.call;
				if (call && calls.has(call.nonce)) end(call);
			},
		},
	});

	return {
		url: `http://127.0.0.1:${server.port}/call#t=${code}`,
		stop() {
			for (const call of [...calls.values()]) end(call, "The call page's server stopped.");
			server.stop(true);
		},
	};
}
