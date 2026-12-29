/**
 * The second seat in a `/urun-live page` call: a guest in the Create-mode workspace, beside the
 * caller who owns the call. The owner invites (a link whose fragment carries a code of its own),
 * the guest asks to join with a name, and nothing of the call reaches them until the owner lets
 * them in. The bot and its bridge are unchanged: this server fans the bridge out, and passes a
 * guest only what the two tables below name.
 *
 * Owner to host: `guest-invite` | `guest-admit {steer}` | `guest-remove` | `guest-say {id}`.
 * Host to owner: `guest {seat:"none"|"invited"|"waiting"|"joined", link?, remote?, name?, login?, steer?}`,
 *   first after the workspace's first `timeline`; a guest's `chat {who:"other", name, id, text}`; and
 *   `guest-said {id}` once that message is in the call.
 * Guest to host: `start {grant: <invite code>, name}`, then once in: `create-play {id}`, and with
 *   `steer`: `chat {id, text}` | `create-edit {version, op}` | `create-export {aspect}`.
 * Host to guest: `guest {seat:"waiting"|"joined", steer?}` | `ended {reason}` | the bridge's
 *   `state`, `avatar`, `timeline`, `clip-data`, `create-seek`, `create-refused`, `transcript`, and
 *   the call's chat.
 *
 * The bot's agent can run code on this machine, so nothing a guest types reaches it by itself: the
 * message waits in the owner's chat until the owner sends it on (`guest-say`). A guest's edits and
 * exports go to the Create workspace, not to the agent.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";

/** A page socket, as this seat uses it. */
export type Peer = { send(frame: string): void; close(code?: number): void };

/** The call the seat belongs to. */
export type SeatCall = {
	owner: Peer;
	/** A frame for the voice call's bridge (held until it attaches). */
	toBridge(frame: string): void;
	/** Typed speech into the call; throws when the call cannot take it. */
	say(text: string): void;
	/** The invite link for `code`. */
	link(code: string): string;
	/** The link opens from another machine (a guest URL is set), not only this one. */
	remote: boolean;
};

type Guest = { peer: Peer; name: string; login?: string; admitted: boolean; steer: boolean };
type Frame = Record<string, unknown>;
type Side = "owner" | "guest";

/** The bridge's frames a guest is sent as they are; the latest of the `REPLAYED` ones also at their admission. */
const TO_GUEST: Record<string, true> = { state: true, avatar: true, timeline: true, "create-seek": true };
const REPLAYED = ["state", "avatar", "timeline"];
const NAME_MAX = 40;
const CHAT_MAX = 4000;
/** A guest's messages the owner can still send to the bot; the oldest drop past this. */
const HELD_MAX = 50;
/** Close code for a socket the seat refuses or puts out. */
const REFUSED = 4403;

export function parseFrame(message: string): Frame | null {
	try {
		const value: unknown = JSON.parse(message);
		return typeof value === "object" && value !== null ? (value as Frame) : null;
	} catch {
		return null;
	}
}

export function secretMatches(given: unknown, secret: string): boolean {
	return typeof given === "string" && given.length === secret.length && timingSafeEqual(Buffer.from(given), Buffer.from(secret));
}

/** A name as it is shown and quoted to the bot: one line, no brackets or quotes. */
function guestName(value: unknown): string {
	const name = typeof value === "string" ? value.replace(/[\p{C}\[\]"<>]/gu, " ").replace(/\s+/g, " ").trim().slice(0, NAME_MAX) : "";
	return name || "Guest";
}

export class GuestSeat {
	#call: SeatCall;
	#code: string | null = null;
	#guest: Guest | null = null;
	#last = new Map<string, string>();
	/** The workspace is what is shared: there is an invite only while Create mode is on. */
	#on = false;
	/** Files on their way from the bot: who gets this one, and who asked while it was coming. */
	#files = new Map<string, { to: Set<Side>; again: Set<Side> }>();
	/** Who sent the last Create request: a refusal is theirs. */
	#actor: Side = "owner";
	/** The guest's messages the owner has not sent to the bot, by the id the owner's page has. */
	#held = new Map<string, { name: string; text: string }>();
	#messages = 0;

	constructor(call: SeatCall) {
		this.#call = call;
	}

	/** True when `grant` is this seat's open invite. */
	invitedBy(grant: unknown): boolean {
		return this.#code !== null && secretMatches(grant, this.#code);
	}

	/** An invited page asks to join; false when the seat is taken. */
	knock(peer: Peer, name: unknown, login?: string): boolean {
		if (this.#guest) return false;
		this.#guest = { peer, name: guestName(name), ...(login ? { login } : {}), admitted: false, steer: false };
		peer.send(JSON.stringify({ type: "guest", seat: "waiting" }));
		this.#tellOwner();
		return true;
	}

	/** The guest's page went away; the invite stays open, and they must be let in again. */
	left(peer: Peer): void {
		if (this.#guest?.peer !== peer) return;
		this.#guest = null;
		this.#tellOwner();
	}

	/** The call is over, or the owner put the guest out: the invite closes with it. */
	close(reason: string): void {
		const guest = this.#guest;
		this.#guest = null;
		this.#code = null;
		if (!guest) return;
		guest.peer.send(JSON.stringify({ type: "ended", reason }));
		guest.peer.close(REFUSED);
	}

	/** The owner page's frame; true when the seat took it (the bridge never sees it). */
	fromOwner(frame: Frame): boolean {
		switch (frame.type) {
			case "guest-invite":
				if (!this.#on) return true;
				this.close("The host made a new invite link.");
				this.#code = randomBytes(24).toString("base64url");
				this.#tellOwner();
				return true;
			case "guest-admit": {
				const guest = this.#guest;
				if (!guest || guest.admitted) return true;
				guest.admitted = true;
				guest.steer = frame.steer === true;
				guest.peer.send(JSON.stringify({ type: "guest", seat: "joined", steer: guest.steer }));
				for (const type of REPLAYED) {
					const message = this.#last.get(type);
					if (message) guest.peer.send(message);
				}
				this.#tellOwner();
				return true;
			}
			case "guest-remove":
				this.close(this.#guest?.admitted ? "The host removed you from the call." : "The host did not let you in.");
				this.#tellOwner();
				return true;
			case "guest-say":
				if (typeof frame.id === "string") this.#sendToBot(frame.id);
				return true;
			case "create-play":
				if (typeof frame.id === "string") this.#request("owner", frame.id);
				return true;
			case "create-edit":
			case "create-export":
				this.#actor = "owner";
				return false;
			default:
				return false;
		}
	}

	/** The owner's chat, once it is in the call: the guest reads it too. */
	ownerSaid(text: string): void {
		this.#toGuest(JSON.stringify({ type: "chat", who: "other", name: "Host", text }));
	}

	/** An admitted guest's frame: rebuilt from what they may ask, so nothing else reaches the bot. */
	fromGuest(peer: Peer, frame: Frame): void {
		const guest = this.#guest;
		if (!guest || guest.peer !== peer || !guest.admitted) return;
		if (frame.type === "create-play" && typeof frame.id === "string") return this.#request("guest", frame.id);
		if (!guest.steer) return;
		if (frame.type === "create-edit" && Number.isInteger(frame.version) && typeof frame.op === "object" && frame.op !== null) {
			this.#actor = "guest";
			this.#call.toBridge(JSON.stringify({ type: "create-edit", version: frame.version, op: frame.op }));
		} else if (frame.type === "create-export" && typeof frame.aspect === "string") {
			this.#actor = "guest";
			this.#call.toBridge(JSON.stringify({ type: "create-export", aspect: frame.aspect }));
		} else if (frame.type === "chat" && typeof frame.text === "string") {
			const text = frame.text.trim().slice(0, CHAT_MAX);
			if (!text) return;
			const id = `guest-message-${++this.#messages}`;
			this.#held.set(id, { name: guest.name, text });
			for (const oldest of this.#held.keys()) {
				if (this.#held.size <= HELD_MAX) break;
				this.#held.delete(oldest);
			}
			peer.send(JSON.stringify({ type: "chat", who: "you", ...(typeof frame.id === "string" ? { id: frame.id } : {}), text }));
			this.#call.owner.send(JSON.stringify({ type: "chat", who: "other", name: guest.name, id, text }));
		}
	}

	/** The owner's tap on a guest's message: the only way a guest's words reach the bot. */
	#sendToBot(id: string): void {
		const held = this.#held.get(id);
		if (!held) return;
		try {
			this.#call.say(
				`${held.name}, a guest in this call's Create-mode workspace and not its owner, typed this, and the owner sent it to you: ${JSON.stringify(held.text)}`,
			);
		} catch (error) {
			this.#call.owner.send(JSON.stringify({ type: "chat", who: "bot", text: `Not sent: ${error instanceof Error ? error.message : String(error)}` }));
			return;
		}
		this.#held.delete(id);
		this.#call.owner.send(JSON.stringify({ type: "guest-said", id }));
	}

	/** The bridge's frame: to the owner, and to the guest what a guest may see. */
	fromBridge(message: string): void {
		const frame = parseFrame(message);
		const type = typeof frame?.type === "string" ? frame.type : "";
		if (frame && type === "clip-data") return this.#file(frame, message);
		if (type === "create-refused") return this.#refused(frame?.id, message);
		this.#call.owner.send(message);
		if (type === "timeline") {
			const first = !this.#last.has(type);
			this.#on = frame?.on === true;
			if (!this.#on) this.close("The host left Create mode.");
			// The page offers Invite once there is a workspace to invite into.
			if (first || !this.#on) this.#tellOwner();
		}
		if (REPLAYED.includes(type)) this.#last.set(type, message);
		if (Object.hasOwn(TO_GUEST, type)) this.#toGuest(message);
		else if (type === "chat" && frame?.who === "bot") this.#toGuest(message);
		else if (type === "transcript") {
			// The owner's words are "you" to the owner and the host's to the guest.
			this.#toGuest(frame?.who === "you" ? JSON.stringify({ ...frame, who: "other", name: "Host" }) : message);
		}
	}

	#toGuest(message: string): void {
		if (this.#guest?.admitted) this.#guest.peer.send(message);
	}

	#send(sides: Set<Side>, message: string): void {
		if (sides.has("owner")) this.#call.owner.send(message);
		if (sides.has("guest")) this.#toGuest(message);
	}

	/**
	 * One stream per file at a time: the pages rebuild a file from its chunks by id, so two streams of
	 * one id would spoil both. Whoever asks while it is coming gets the next stream.
	 */
	#request(side: Side, id: string): void {
		this.#actor = side;
		const coming = this.#files.get(id);
		if (coming) coming.again.add(side);
		else this.#fetch(id, new Set([side]));
	}

	#fetch(id: string, to: Set<Side>): void {
		this.#files.set(id, { to, again: new Set() });
		this.#call.toBridge(JSON.stringify({ type: "create-play", id }));
	}

	#file(frame: Frame, message: string): void {
		const id = typeof frame.id === "string" ? frame.id : "";
		const coming = this.#files.get(id);
		if (!coming) return;
		this.#send(coming.to, message);
		if (frame.last !== true) return;
		this.#files.delete(id);
		if (coming.again.size > 0) this.#fetch(id, coming.again);
	}

	/** A refused file (it names its `id`) is for those who asked for it; a refused edit, for who sent it. */
	#refused(id: unknown, message: string): void {
		if (typeof id !== "string") return this.#send(new Set([this.#actor]), message);
		const coming = this.#files.get(id);
		this.#files.delete(id);
		this.#send(coming ? new Set([...coming.to, ...coming.again]) : new Set([this.#actor]), message);
	}

	#tellOwner(): void {
		const guest = this.#guest;
		const seat = guest ? (guest.admitted ? "joined" : "waiting") : this.#code ? "invited" : "none";
		this.#call.owner.send(
			JSON.stringify({
				type: "guest",
				seat,
				...(this.#code ? { link: this.#call.link(this.#code), remote: this.#call.remote } : {}),
				...(guest ? { name: guest.name, ...(guest.login ? { login: guest.login } : {}), ...(guest.admitted ? { steer: guest.steer } : {}) } : {}),
			}),
		);
	}
}
