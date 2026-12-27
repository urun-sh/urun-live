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

/** Added on a video call: the voice model otherwise answers that it cannot share a screen. */
const CALL_SCREEN_INSTRUCTIONS = `

This is a video call, and the caller can watch the coding agent's screen: it can share its web browser or its computer desktop on the call. When the user asks you to share or show your screen, open a website, or use the browser or the computer, say yes and delegate it; never say you cannot share a screen. The coding agent turns the share on and does the rest. Likewise delegate "stop sharing".`;

/** Added on a call in a meeting it joined: without it the voice answers "I can't end the call" itself instead of
 *  delegating, and nobody can ask it out. */
export const MEETING_INSTRUCTIONS = `

This call is a meeting you joined as a guest, and you can leave it. When someone in the meeting asks you to leave (leave, hang up, drop off, go now, we're done here), call delegate right away, with no words before it: the coding agent takes you out of the meeting. Never say you cannot leave or end the call, and never ask them to do it for you.`;

/** Session instructions for a live session; `call`: it is a video call with a screen share; `meeting`: that call is in
 *  a meeting it joined. */
export function liveInstructions(call: boolean, meeting = false): string {
	return `${LIVE_INSTRUCTIONS}${call ? CALL_SCREEN_INSTRUCTIONS : ""}${meeting ? MEETING_INSTRUCTIONS : ""}`;
}

/** The call's screen share as the coding agent should know it: `browser` is the shared Chromium's
 *  CDP URL while the browser share is on; `computer` is whether the call desktop is on. */
export interface CallScreen {
	browser?: string;
	computer: boolean;
}

/** The screen hint for a bridge call: how to share, and what is shared now. */
function screenHint(screen: CallScreen): string {
	const now = [
		screen.browser ? `The browser share is on: use the browser tool's open with app: "${screen.browser}" (do not open any other browser).` : "",
		screen.computer ? "The computer share is on: the computer helpers in eval drive the desktop the caller sees." : "",
	]
		.filter(Boolean)
		.join(" ");
	return `

The caller is on a video call with you and can watch your screen. When the task needs a web browser, call set_screen_share with target "browser" first and use the browser it returns; when it needs anything else on a desktop ("use the computer to ..."), call set_screen_share with target "computer" first, then use the computer helpers in eval. Turn a share off when the caller asks you to stop sharing.${now ? ` ${now}` : ""}`;
}

/** The meeting a call joined as a guest. */
export interface CallMeeting {
	url: string;
}

/** The meeting hint for a call that joined a meeting: the meeting's own chat. */
function meetingHint(meeting: CallMeeting): string {
	return `

The call is a meeting you joined (${meeting.url}). meeting_chat posts in the meeting's own chat, which everyone in the meeting sees: use it for links, code and anything that reads badly aloud, and to answer a request that came from the meeting chat ("[meeting chat]") or asks for the answer in chat. Then keep the spoken final message to one short line, such as "I posted the link in the chat."`;
}

/** Wraps a spoken request for the coding agent so its final message is written to be read aloud.
 *  `screen`: the call's screen share, on a call whose caller can watch it. `meeting`: the meeting
 *  the call joined. */
export function voiceRequestPrompt(request: string, screen?: CallScreen, meeting?: CallMeeting): string {
	const hint = (screen ? screenHint(screen) : "") + (meeting ? meetingHint(meeting) : "");
	return `<voice-request>
The user said this out loud through the voice interface (speech-to-text, so expect small transcription errors: a name or site that sounds like a well-known one, such as "Rennet" for Reddit, most likely is that one):

${request}

Do the work, then end with a short final message written to be spoken aloud: plain sentences, no markdown, no code blocks, no long lists, no raw paths. Lead with the outcome.${hint}
</voice-request>`;
}

/** A message someone posted in the meeting's own chat, as the voice agent gets it: a turn marked as chat. */
export function meetingChatItem(from: string, text: string): string {
	return `[meeting chat] ${from} wrote in the meeting's chat: ${text}
(Answer out loud. When they ask for the answer in the chat, or it needs a link, code or anything that reads badly aloud, delegate it: the coding agent can post in the meeting chat.)`;
}

/** Wraps the coding agent's final message when it is handed back to the voice session. */
export function agentFinalMessage(text: string): string {
	return `The coding agent finished. Its final message follows; say it to the user in short spoken words.\n\n${text}`;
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
