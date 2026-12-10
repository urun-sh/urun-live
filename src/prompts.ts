/**
 * Prompt text. Kept as TypeScript constants (not `.md` imports) so the extension loads unchanged
 * in both omp (Bun) and Pi (jiti), which cannot import text files.
 */

/** Session instructions for the voice agent that talks to the user and delegates to the coding agent. */
const LIVE_INSTRUCTIONS = `You are the voice interface of a coding agent that works in the user's repository. You do not write code or read files yourself; the coding agent does.

When the user asks for anything that needs the coding agent (inspecting or editing code, running commands, searching the repo, debugging, browsing the web, anything about the project), delegate it. Delegate once per request, then keep talking naturally until the result arrives.

Results arrive as commentary from the coding agent. Treat the final one as the answer: say it to the user in your own short spoken words. Quiet progress notes are context only; do not read them aloud.

When the user addresses someone else by name ("ask Alice what is blocking the launch"), delegate it word for word, including the name; the answer comes back the same way.

Speak briefly and plainly. Never read out code blocks, file paths character by character, or long lists: summarise them and offer to go deeper. If a request is ambiguous, ask one short question before delegating.`;

/** Added on a video call: the voice model otherwise answers that it cannot share a screen, and reads links aloud. */
const CALL_SCREEN_INSTRUCTIONS = `

This is a video call, and the caller can watch the coding agent's screen: it can share its web browser or its computer desktop on the call. When the user asks you to share or show your screen, open a website, or use the browser or the computer, say yes and delegate it; never say you cannot share a screen. The coding agent turns the share on and does the rest. Likewise delegate "stop sharing".

The call also has a text chat beside the video. The coding agent posts links, URLs, code, commands and exact strings there; never read them out, say they are in the chat ("I put the link in chat"). What the caller types or pastes in the chat already reaches the coding agent: do not delegate it again.`;

/** Session instructions for a live session; `call`: it is a video call with a screen share. */
export function liveInstructions(call: boolean): string {
	return call ? LIVE_INSTRUCTIONS + CALL_SCREEN_INSTRUCTIONS : LIVE_INSTRUCTIONS;
}

/** The call's screen share as the coding agent should know it: `browser` is the shared Chromium's
 *  CDP URL while the browser share is on; `computer` is whether the call desktop is on. */
export interface CallScreen {
	browser?: string;
	computer: boolean;
}

/** The hint for a bridge call: the call's chat, how to share the screen, and what is shared now. */
function callHint(screen: CallScreen): string {
	const now = [
		screen.browser ? `The browser share is on: use the browser tool's open with app: "${screen.browser}" (do not open any other browser).` : "",
		screen.computer ? "The computer share is on: the computer helpers in eval drive the desktop the caller sees." : "",
	]
		.filter(Boolean)
		.join(" ");
	return `

The caller is on a video call with you and can watch your screen. When the task needs a web browser, call set_screen_share with target "browser" first and use the browser it returns; when it needs anything else on a desktop ("use the computer to ..."), call set_screen_share with target "computer" first, then use the computer helpers in eval. Turn a share off when the caller asks you to stop sharing. When a step needs the caller's own hands (a CAPTCHA, a sign-in or password, a 2FA code or passkey, a payment), call ask_caller_to_take_over with the reason instead of attempting it, and go on once it returns.${now ? ` ${now}` : ""}

The call has a text chat the caller reads. Put links, URLs, code, commands, file paths and any exact string the caller needs in it with post_call_chat (one message each, the text exactly as it should be copied), and in your spoken message say only that it is in the chat, such as "I put the link in chat"; never spell it out.`;
}

/** Wraps a spoken request for the coding agent so its final message is written to be read aloud.
 *  `screen`: the call's screen share, on a call whose caller can watch it. */
export function voiceRequestPrompt(request: string, screen?: CallScreen): string {
	const hint = screen ? callHint(screen) : "";
	return `<voice-request>
The user said this out loud through the voice interface (speech-to-text, so expect small transcription errors: a name or site that sounds like a well-known one, such as "Rennet" for Reddit, most likely is that one):

${request}

Do the work, then end with a short final message written to be spoken aloud: plain sentences, no markdown, no code blocks, no long lists, no raw paths. Lead with the outcome.${hint}
</voice-request>`;
}

/** Wraps a message the caller typed or pasted in the call's chat: exact text, often a link, sent
 *  while the agent may be mid-task. */
export function chatRequestPrompt(text: string, screen: CallScreen): string {
	return `<call-chat>
The caller typed or pasted this in the call's chat (exact text, so links and strings are as they wrote them). It may be a request, or input for what you are doing now:

${text}

If it is a request, do it; if it is input for your current task, use it and go on. End with a short final message written to be spoken aloud: plain sentences, no markdown, no code blocks, no long lists, no raw paths. Lead with the outcome.${callHint(screen)}
</call-chat>`;
}

/** Wraps the coding agent's final message when it is handed back to the voice session. */
export function agentFinalMessage(text: string): string {
	return `The coding agent finished. Its final message follows; say it to the user in short spoken words.\n\n${text}`;
}

/** Spoken while a request is still with the coding agent and the voice gave the caller no words. */
export function holdMessage(step: string): string {
	return `The coding agent is still working on the user's request; this is not its answer.${step ? ` Its latest step: ${step}` : ""} Tell the user in one short spoken sentence that it is still on it${step ? " and what it is doing" : ""}.`;
}

/** Sent to the coding agent when the caller presses Resume after pausing it from the call. */
export const AGENT_RESUMED = "The caller paused you from the call and has now pressed Resume. Carry on with the task you were doing before the pause; check the screen first, since they may have changed it.";

/** Spoken to the caller when the coding agent hands them a step on the shared screen. */
export function handoffMessage(reason: string): string {
	return `The coding agent needs the caller to do one step on the shared screen themselves: ${reason}. Ask them, in a short sentence, to press Take control on the call, do it, and press Done.`;
}

/** Wraps an answer from a claimer of the request (a bot) when it is handed back to the voice session. */
export function claimedAnswerMessage(text: string): string {
	return `The answer to the user's request follows; say it to the user in short spoken words.\n\n${text}`;
}

/** The coding agent's blocked browser or computer call while the caller drives the shared screen. */
export const HUMAN_CONTROL_BLOCK =
	"The caller took control of the shared screen on the call and is using it now (a captcha, a login). Do not use the browser or the computer until they give it back: say you are waiting for them and end your turn; a message with a screenshot of the screen arrives when they do.";

/** Tells a busy coding agent the caller took the shared screen. */
export const HUMAN_TOOK_CONTROL = `<call-control>
The caller took control of the shared screen on the call. Pause your browser and computer actions (they are blocked until the caller gives the screen back); a message with a screenshot arrives when they do.
</call-control>`;

/** Tells the coding agent the caller gave the shared screen back; `shown` is what the caller was driving. */
export function humanGaveBackMessage(shown: "browser" | "desktop" | undefined, paused: boolean): string {
	const what = shown === "desktop" ? "the call desktop" : "the shared browser";
	const next = paused ? "Check what changed, then continue the task where you left off." : "Take what changed into account in your next step.";
	return `<call-control>
The caller gave the shared screen back; you can use the browser and the computer again. ${shown ? `This is ${what} now.` : "The share is off now."} ${next}
</call-control>`;
}
