/**
 * The voices a call can pick: only those uRun's `voice-agent` model speaks. Each id is its
 * `audio.output.voice` string; each one returned audio in its own voice (inference.urun.sh,
 * 2026-12-09). `input` clones the caller from their own last seconds of call audio (a rolling
 * 3 s window rebuilt at every reply). The model has no speed setting.
 */
export interface VoiceOption {
	id: string;
	label: string;
	hint?: string;
}

/** The voice agent's default voice: what a session with no voice pick speaks. */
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
