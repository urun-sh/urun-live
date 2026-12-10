/**
 * The voices a call can pick: only those the prod `voice-agent` member speaks. Each id is the
 * member's `audio.output.voice` string; each one returned audio in its own voice from prod
 * (inference.urun.sh, 2026-12-09, reply pitch per voice in urun-sh/factory's PR). `input` clones
 * the caller from their own last seconds of call audio (the member's qwen3 clone mouth, a rolling
 * 3 s window rebuilt at every reply). Kokoro voices are left out: the prod mouth is qwen3. The
 * member has no speed setting.
 */
export interface VoiceOption {
	id: string;
	label: string;
	hint?: string;
}

/** The member's default qwen3 design: what a session with no voice speaks. */
export const DEFAULT_VOICE = "Graham";

export const VOICES: readonly VoiceOption[] = [
	{ id: "Graham", label: "Graham", hint: "Male, default" },
	{ id: "Cole", label: "Cole", hint: "Male" },
	{ id: "Nigel", label: "Nigel", hint: "Male, deep" },
	{ id: "Diana", label: "Diana", hint: "Female" },
	{ id: "Ava", label: "Ava", hint: "Female" },
	{ id: "Mackenzie", label: "Mackenzie", hint: "Female" },
	{ id: "input", label: "My voice", hint: "Answers in your voice, copied from the last 3 s you said" },
];

export function isVoice(id: string): boolean {
	return VOICES.some(voice => voice.id === id);
}
