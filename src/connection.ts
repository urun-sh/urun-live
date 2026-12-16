/** WebSocket transport for one uRun GPT-Live session. */
import { parseServerEvent, type ServerEvent, type SessionConfig, sessionClose, sessionStart } from "./protocol";

/** The server drops a socket whose first frame is late (10 s); the queue wait for a voice slot is separate. */
const START_TIMEOUT_MS = 90_000;

type HeaderWebSocket = new (url: string, init: { headers: Record<string, string> }) => WebSocket;

export interface ConnectionHandlers {
	/** Every server event after `session.started`. */
	onEvent(event: ServerEvent): void;
	/** The socket ended; `reason` is the server's close reason (or the local failure). */
	onClose(code: number, reason: string): void;
}

export interface ConnectOptions {
	url: string;
	apiKey: string;
	config: SessionConfig;
	/** Progress while waiting for a voice slot (`session.queued`). */
	onQueued?: (position: number | null, depth: number | null) => void;
	/** Abandons the dial before `session.started`: the socket closes and `connect` rejects. */
	signal?: AbortSignal;
}

export class LiveConnection {
	#socket: WebSocket;
	#closed = false;
	sessionId = "";

	private constructor(socket: WebSocket) {
		this.#socket = socket;
	}

	/** Opens the socket, sends `session.start` and resolves once the server answers `session.started`. */
	static async connect(options: ConnectOptions, handlers: ConnectionHandlers): Promise<LiveConnection> {
		const Ctor = WebSocket as unknown as HeaderWebSocket;
		const socket = new Ctor(options.url, { headers: { Authorization: `Bearer ${options.apiKey}` } });
		const connection = new LiveConnection(socket);
		const started = Promise.withResolvers<void>();
		let isStarted = false;
		const timer = setTimeout(() => {
			started.reject(new Error(`uRun Live did not start within ${START_TIMEOUT_MS / 1000}s`));
			socket.close();
		}, START_TIMEOUT_MS);
		options.signal?.addEventListener("abort", () => {
			if (isStarted) return;
			clearTimeout(timer);
			started.reject(new Error("dial abandoned"));
			socket.close();
		});

		socket.addEventListener("open", () => {
			socket.send(sessionStart(options.config));
		});
		socket.addEventListener("message", message => {
			const data = message.data;
			const raw = typeof data === "string" ? data : Buffer.from(data as ArrayBuffer).toString("utf8");
			const event = parseServerEvent(raw);
			if (!event) return;
			if (!isStarted) {
				if (event.type === "session.queued") options.onQueued?.(event.position, event.depth);
				else if (event.type === "session.started") {
					isStarted = true;
					connection.sessionId = event.sessionId;
					clearTimeout(timer);
					started.resolve();
				} else if (event.type === "error") {
					clearTimeout(timer);
					started.reject(new Error(`${event.code || event.errorType}: ${event.message}`));
				}
				return;
			}
			handlers.onEvent(event);
		});
		socket.addEventListener("error", () => {
			// The close event that follows carries the code; a failed upgrade reports through it.
		});
		socket.addEventListener("close", event => {
			clearTimeout(timer);
			connection.#closed = true;
			if (!isStarted) {
				started.reject(new Error(`connection closed before the session started (${event.code} ${event.reason})`));
			} else {
				handlers.onClose(event.code, event.reason);
			}
		});
		await started.promise;
		return connection;
	}

	get open(): boolean {
		return !this.#closed && this.#socket.readyState === WebSocket.OPEN;
	}

	send(frame: string): void {
		if (this.open) this.#socket.send(frame);
	}

	close(): void {
		if (this.#closed) return;
		try {
			this.#socket.send(sessionClose());
		} catch {
			// Already closing; the plain close below still ends the call.
		}
		this.#socket.close(1000, "client_close");
	}
}
