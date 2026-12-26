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
 * Chat is the one frame this server answers itself, as a hosted call host does: the caller's typed
 * `chat {id, text}` (the page's chat panel, or the desktop app's "control computer" bar) goes into
 * the call as typed speech, the way the caller's voice does, and is echoed back as
 * `chat {who: "you", id, text}` once it is in; when it cannot go in, a `chat {who: "bot"}` says why.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// Not `import.meta.dir`: that is Bun's, and Pi runs on Node, where it failed the whole extension at load.
const DIST = fileURLToPath(new URL("../page/dist", import.meta.url));
/** Frames the page sends before the bridge attaches (mute, camera on): a few at most. */
const EARLY_FRAMES_MAX = 64;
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

type Leg = { kind: "page"; call: Call | null } | { kind: "bridge"; nonce: string };

/** What this server uses of a Bun server socket. */
type Socket = { data: Leg; send(message: string | Uint8Array): void; close(code?: number): void };

/** One call: the page's socket, and the bridge's once the voice call dials it. */
type Call = {
	nonce: string;
	page: Socket;
	bridge: Socket | null;
	early: string[];
};

export interface PageHost {
	/** The page's link, its code in the fragment. */
	readonly url: string;
	stop(): void;
}

/**
 * Serves the call page on 127.0.0.1 (an OS-picked port). A page's start frame runs
 * `startCall(bridgeUrl)`, which starts the voice call on that bridge; it rejects when no call can
 * start (one is already running, no key), and the page is told why. A chat frame on a started call
 * runs `say(text)`, which throws when the call cannot take it.
 */
export function servePage(startCall: (bridgeUrl: string) => Promise<void>, say: (text: string) => void): PageHost {
	const code = randomBytes(24).toString("base64url");
	const calls = new Map<string, Call>();

	const codeMatches = (grant: unknown) =>
		typeof grant === "string" && grant.length === code.length && timingSafeEqual(Buffer.from(grant), Buffer.from(code));

	const end = (call: Call, reason?: string) => {
		calls.delete(call.nonce);
		if (reason) call.page.send(JSON.stringify({ type: "ended", reason }));
		call.page.close(1000);
		call.bridge?.close(1000);
	};

	const onStart = (page: Socket, leg: Extract<Leg, { kind: "page" }>, frame: Record<string, unknown>) => {
		if (leg.call) return;
		if (!codeMatches(frame.grant)) {
			page.send(JSON.stringify({ type: "ended", reason: "This call link is not from this server. Run /urun-live page again." }));
			page.close(REFUSED);
			return;
		}
		const call: Call = { nonce: randomBytes(16).toString("base64url"), page, bridge: null, early: [] };
		leg.call = call;
		calls.set(call.nonce, call);
		startCall(`ws://127.0.0.1:${server.port}/bridge/${call.nonce}`).catch((error: unknown) =>
			end(call, error instanceof Error ? error.message : String(error)),
		);
	};

	/** A chat frame goes into the call as typed speech; true when `message` was one. */
	const onChat = (call: Call, message: string): boolean => {
		let frame: unknown;
		try {
			frame = JSON.parse(message);
		} catch {
			return false;
		}
		const record = typeof frame === "object" && frame !== null ? (frame as Record<string, unknown>) : null;
		if (record?.type !== "chat" || typeof record.text !== "string") return false;
		const text = record.text.trim();
		const id = typeof record.id === "string" ? { id: record.id } : {};
		if (!text) return true;
		try {
			if (!call.bridge) throw new Error("the call is still connecting");
			say(text);
		} catch (error) {
			call.page.send(JSON.stringify({ type: "chat", who: "bot", text: `Not sent: ${error instanceof Error ? error.message : String(error)}` }));
			return true;
		}
		call.page.send(JSON.stringify({ type: "chat", who: "you", ...id, text }));
		return true;
	};

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request, server) {
			const url = new URL(request.url);
			if (request.headers.get("host") !== `127.0.0.1:${server.port}`) return new Response("Forbidden", { status: 403 });
			if (url.pathname === "/voice/call") {
				if (request.headers.get("origin") !== `http://127.0.0.1:${server.port}`) return new Response("Forbidden", { status: 403 });
				return server.upgrade(request, { data: { kind: "page", call: null } }) ? undefined : new Response("Upgrade required", { status: 426 });
			}
			const bridge = /^\/bridge\/([\w-]+)$/.exec(url.pathname);
			if (bridge) {
				const call = calls.get(bridge[1]);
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
					if (leg.kind === "page") leg.call?.bridge?.send(message);
					return;
				}
				if (leg.kind === "bridge") {
					calls.get(leg.nonce)?.page.send(message);
					return;
				}
				const call = leg.call;
				if (!call) {
					let frame: unknown;
					try {
						frame = JSON.parse(message);
					} catch {
						return;
					}
					if (typeof frame === "object" && frame !== null && (frame as Record<string, unknown>).type === "start") {
						onStart(socket, leg, frame as Record<string, unknown>);
					}
					return;
				}
				if (message.includes('"chat"') && onChat(call, message)) return;
				if (call.bridge) call.bridge.send(message);
				else if (call.early.length < EARLY_FRAMES_MAX) call.early.push(message);
			},
			close(socket) {
				const leg = socket.data;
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
