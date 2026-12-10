/**
 * Voice routing hook. A spoken request normally becomes a coding-agent turn. Before that, it is
 * offered on omp's shared event bus as `urun-live:request`; an extension that owns the request
 * (for example one that routes "ask Alice ..." to a teammate) calls `claim()` synchronously, then answers through the returned
 * responder. A claimed request never reaches the coding agent. With no listener, or none claiming,
 * nothing changes.
 */

export const VOICE_REQUEST_EVENT = "urun-live:request";

/** How a claimer talks back into the voice session for its request. */
export interface VoiceResponder {
	/** Quiet context for the voice model (not spoken). */
	progress(text: string): void;
	/** The final answer: spoken to the user, and it closes the request. */
	answer(text: string): void;
}

export interface VoiceRequest {
	text: string;
	/** The first caller gets the responder and owns the request; later callers get undefined. */
	claim(): VoiceResponder | undefined;
}

/** Offers `text` to listeners on `emit`; returns the responder when one claimed it. */
export function offerVoiceRequest(
	emit: (channel: string, data: VoiceRequest) => void,
	text: string,
	makeResponder: () => VoiceResponder,
): VoiceResponder | undefined {
	let claimed: VoiceResponder | undefined;
	emit(VOICE_REQUEST_EVENT, {
		text,
		claim: () => {
			if (claimed) return undefined;
			claimed = makeResponder();
			return claimed;
		},
	});
	return claimed;
}
