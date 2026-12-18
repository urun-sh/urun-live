/**
 * Chrome DevTools Protocol over a `--remote-debugging-pipe` stream: NUL-terminated JSON both ways,
 * carried by whatever moves the bytes (here a sandbox command's stdin and stdout). One page, attached
 * in flat mode, is the tab a room's driver works.
 */

const COMMAND_TIMEOUT_MS = 30_000;

type Pending = { resolve(value: unknown): void; reject(error: Error): void };
type Listener = (params: Record<string, unknown>, sessionId: string | undefined) => void;

/** Splits `buffer` at its last NUL: the whole messages before it, and the unfinished rest. */
export function takeMessages(buffer: string): { whole: string[]; rest: string } {
	const end = buffer.lastIndexOf("\0");
	if (end < 0) return { whole: [], rest: buffer };
	return { whole: buffer.slice(0, end).split("\0"), rest: buffer.slice(end + 1) };
}

export class Cdp {
	#next = 1;
	readonly #pending = new Map<number, Pending>();
	readonly #listeners = new Map<string, Set<Listener>>();
	#buffer = "";
	#closed: Error | undefined;

	/** `write` carries one or more whole messages to the browser. */
	constructor(private readonly write: (data: string) => Promise<void>) {}

	/** Bytes the browser wrote, in order. */
	feed(chunk: string): void {
		const { whole, rest } = takeMessages(this.#buffer + chunk);
		this.#buffer = rest;
		for (const message of whole) this.#dispatch(message);
	}

	send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
		if (this.#closed) return Promise.reject(this.#closed);
		const id = this.#next++;
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const timer = setTimeout(() => {
			this.#pending.delete(id);
			reject(new Error(`${method} timed out`));
		}, COMMAND_TIMEOUT_MS);
		this.#pending.set(id, {
			resolve: value => {
				clearTimeout(timer);
				resolve(value as T);
			},
			reject: error => {
				clearTimeout(timer);
				reject(error);
			},
		});
		this.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`).catch((error: unknown) =>
			this.#pending.get(id)?.reject(error instanceof Error ? error : new Error(String(error))),
		);
		return promise;
	}

	on(method: string, listener: Listener): () => void {
		const set = this.#listeners.get(method) ?? new Set();
		set.add(listener);
		this.#listeners.set(method, set);
		return () => set.delete(listener);
	}

	/** Fails every command in flight and every later one with `error`. */
	close(error: Error): void {
		this.#closed ??= error;
		for (const pending of this.#pending.values()) pending.reject(error);
		this.#pending.clear();
	}

	#dispatch(message: string): void {
		let parsed: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string }; sessionId?: string };
		try {
			parsed = JSON.parse(message);
		} catch {
			return;
		}
		if (parsed.id !== undefined) {
			const pending = this.#pending.get(parsed.id);
			this.#pending.delete(parsed.id);
			if (parsed.error) pending?.reject(new Error(parsed.error.message ?? "CDP error"));
			else pending?.resolve(parsed.result ?? {});
		} else if (parsed.method) {
			for (const listener of this.#listeners.get(parsed.method) ?? []) listener(parsed.params ?? {}, parsed.sessionId);
		}
	}
}

/** The browser's one page, attached in flat mode: every command and event carries its session. */
export class CdpTab {
	private constructor(
		readonly cdp: Cdp,
		readonly sessionId: string,
	) {}

	static async open(cdp: Cdp): Promise<CdpTab> {
		const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string; type: string }[] }>("Target.getTargets");
		const targetId =
			targetInfos.find(target => target.type === "page")?.targetId ??
			(await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })).targetId;
		const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
		return new CdpTab(cdp, sessionId);
	}

	send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
		return this.cdp.send<T>(method, params, this.sessionId);
	}

	on(method: string, listener: (params: Record<string, unknown>) => void): () => void {
		return this.cdp.on(method, (params, sessionId) => {
			if (sessionId === this.sessionId) listener(params);
		});
	}

	/** Runs `expression` in the page and returns its (awaited) JSON value; throws on a page exception. */
	async evaluate<T>(expression: string): Promise<T> {
		const answer = await this.send<{ result: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
			"Runtime.evaluate",
			{ expression, awaitPromise: true, returnByValue: true },
		);
		if (answer.exceptionDetails) {
			const details = answer.exceptionDetails;
			throw new Error(details.exception?.description ?? details.text ?? "page exception");
		}
		return answer.result.value as T;
	}

	/** A trusted click at the centre of what `finder` (a page expression giving an Element or null)
	 *  finds; false when it finds none. */
	async click(finder: string): Promise<boolean> {
		const box = await this.evaluate<{ x: number; y: number } | null>(`(() => {
			const el = ${finder};
			if (!el) return null;
			el.scrollIntoView({ block: 'center' });
			const r = el.getBoundingClientRect();
			return r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
		})()`);
		if (!box) return false;
		await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
		for (const type of ["mousePressed", "mouseReleased"]) {
			await this.send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
		}
		return true;
	}

	async moveMouse(x: number, y: number): Promise<void> {
		await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
	}

	async typeText(text: string): Promise<void> {
		await this.send("Input.insertText", { text });
	}

	async screenshot(): Promise<Buffer> {
		const { data } = await this.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
		return Buffer.from(data, "base64");
	}
}
