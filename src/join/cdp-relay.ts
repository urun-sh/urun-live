/**
 * Chromium's --remote-debugging-pipe (NUL-terminated JSON both ways, carried by a sandbox command's
 * stdin and stdout) as a loopback WebSocket, so playwright-core's connectOverCDP drives the remote
 * browser as if it were local. One client at a time; it listens on 127.0.0.1 and serves only that name.
 */
import type { Server, ServerWebSocket } from "bun";

/** Splits `buffer` at its last NUL: the whole messages before it, and the unfinished rest. */
export function takeMessages(buffer: string): { whole: string[]; rest: string } {
	const end = buffer.lastIndexOf("\0");
	if (end < 0) return { whole: [], rest: buffer };
	return { whole: buffer.slice(0, end).split("\0"), rest: buffer.slice(end + 1) };
}

/** The relay's own command id: far above any a client counts to, so its answer is never a client's. */
const PROBE_ID = 2_000_000_000;
const PROBE_TIMEOUT_MS = 30_000;

export class CdpRelay {
	readonly #server: Server<undefined>;
	#client: ServerWebSocket<undefined> | undefined;
	#buffer = "";
	#probe: ((ok: true) => void) | undefined;

	/** `write` carries whole NUL-terminated messages to the browser, in order (one input stream). */
	constructor(private readonly write: (data: string) => Promise<void>) {
		this.#server = Bun.serve<undefined>({
			hostname: "127.0.0.1",
			port: 0,
			// A sandbox's public address for a port has no access check and can reach loopback, with the public
			// name (an upgrade) or <sandbox id>.envd.internal as Host. connectOverCDP sends the URL's.
			fetch: (request, server) => {
				if (request.headers.get("host") !== `127.0.0.1:${server.port}`) return new Response("Forbidden", { status: 403 });
				return server.upgrade(request) ? undefined : new Response("CDP relay", { status: 426 });
			},
			websocket: {
				open: socket => {
					this.#client?.close(1000, "replaced");
					this.#client = socket;
				},
				// A write the browser never got ends the client's session; it must not reject unheard and end the process.
				message: (socket, message) =>
					void this.#send(typeof message === "string" ? message : message.toString("utf8")).catch(() => socket.close(1011, "the meeting browser's input closed")),
				close: socket => {
					if (this.#client === socket) this.#client = undefined;
				},
			},
		});
	}

	/** Where connectOverCDP connects. */
	get url(): string {
		return `ws://127.0.0.1:${this.#server.port}/devtools/browser`;
	}

	/** Bytes the browser wrote, in order. */
	feed(chunk: string): void {
		const { whole, rest } = takeMessages(this.#buffer + chunk);
		this.#buffer = rest;
		for (const message of whole) {
			if (this.#probe && message.startsWith(`{"id":${PROBE_ID},`)) {
				this.#probe(true);
				continue;
			}
			this.#client?.send(message);
		}
	}

	/** Resolves once the browser answers a command; rejects after 30 s. */
	async ready(): Promise<void> {
		const answered = Promise.withResolvers<true>();
		this.#probe = answered.resolve;
		const timer = setTimeout(() => answered.reject(new Error("the meeting browser did not answer CDP")), PROBE_TIMEOUT_MS);
		try {
			await this.#send(JSON.stringify({ id: PROBE_ID, method: "Browser.getVersion" }));
			await answered.promise;
		} finally {
			clearTimeout(timer);
			this.#probe = undefined;
		}
	}

	close(): void {
		this.#client?.close(1000, "closed");
		this.#server.stop(true);
	}

	#send(message: string): Promise<void> {
		return this.write(`${message}\0`);
	}
}
