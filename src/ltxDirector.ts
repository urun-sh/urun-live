// THE LTX VOICE DIRECTOR — the pure logic behind the LTX playground's voice
// input (staff only). The voice agent streams text in a line protocol (reused
// from the qwen-avatar shot contract, urun-sh/examples
// qwen-avatar/backend/qwen_avatar_runtime/persona.py); this module merges
// those lines into one scene, schedules timed shots on the runtime's chunk
// clock and composes the prompt the playground writes to the `controls` doc
// (the typed prompt's own path). No React, no SDK, no clock of its own: the
// caller feeds complete lines and the status doc's chunk number.
//
// Design: handoffs/org/ltx-voice-input/DESIGN.md §4-§5.
//
//   SCENE|SUBJECT|STYLE|CAMERA|ACTION|SAY|SOUND: <text>   replace one field
//   <FIELD>+: <clause>                                     append a clause
//   <FIELD>-:                                              clear it
//   SHOT: @<t>s[+<len>s] | <camera> | <action> [| SAY: <words>] [| SOUND: <sound>]
//   HOLD                                                   end of the plan
//
// CLIPS. The runtime renders one clip per chunk (examples
// ltx-realtime/backend/README.md, Clips): every clip starts from the clean
// still of its reference (`ref`), runs `frames` frames, and with `loop` ends
// on that still too. The director writes those three keys with every prompt.
//
// THE CLOCK. The runtime snapshots `controls` at the top of each clip and
// then publishes status {phase:"denoising", chunk:N, clip:{frames,...}}, so a
// write made while the status shows chunk N lands at chunk N+1. `tick(N)`
// returns that write. A write that bumps `turn` is the exception: the runtime
// abandons the clip in flight and reruns it, so the turn and every write
// before the runtime takes it land at chunk N (`turnTaken`). Shots are timed
// in content seconds: a SHOT's `+<len>s`
// sets the clip length (`frames`, one of LTX_SHOT_FRAMES), and the status
// echo of the length each clip runs keeps the clock.
//
// CUT OR CONTINUE. A change to the scene, the subject or the style cuts: the
// runtime drops its stills and draws a new one from the new prompt. Camera,
// action, sound and dialogue continue: the next clip starts from the same
// still. On a runtime that does not advertise continuation (status `caps`),
// every prompt change cuts there, so dialogue is written whole per shot
// instead of sliced per clip. A complete line is written at the next
// boundary, cut or not: lines apply only when their newline arrives, so
// nothing half-said reaches the doc.
//
// ONE SET. An avatar (speaker `avatar`) is one person in one set at one
// framing, like a video call: STYLE, SUBJECT, SCENE and CAMERA are refused,
// and its SHOTs drop the camera and the cut verb. Every avatar clip loops on
// the avatar's still (A to A), listening or replying, so clips splice on the
// same frame.
//
// A NEW LOOK. With `looks` on and a runtime that advertises `to_ref`, an
// avatar's SUBJECT, SCENE or STYLE change is a look change, not a cut: the
// next clip is one transition from the current still to a new one (`to_ref`,
// `ref_prompts`: the new look at rest), and every clip after it starts and
// ends on the new still. Any look is taken (a rabbit, an old man, a beach at
// sunset); only CAMERA stays fixed. A look that keeps the avatar's person and
// set (a hat, new hair) carries its face and room (the runtime's `look_carry`,
// the session's choice); a new person, place or style is drawn from its text
// (`look_carry` false for that transition), and a new person turns FaceID off
// (`id_lora` false): the old face would hold. Otherwise SUBJECT, SCENE and
// STYLE are refused like the camera.

/** The runtime's frame rate. */
export const LTX_FPS = 24;

/**
 * What the realtime tab offers, in one place: prod ltx-realtime v0.1.56's own
 * bounds (examples ltx-realtime/backend/app.py main: `CFG.clip_frames_bounds`
 * = (121, 121), `chunk_frames` 121, 960x544 at 24 fps). A 193-frame decode asks
 * the decode GPU for one 52.7 GB allocation and OOMs, so 121 is also the
 * longest clip. Every frame / chunk option the tab shows is derived from this:
 * raise `maxFrames` here (once tiled decode lands) and the options follow.
 */
export const LTX_REALTIME_LIMITS: Readonly<{
  minFrames: number;
  maxFrames: number;
  defaultFrames: number;
  width: number;
  height: number;
  fps: number;
  /** Whether the pod accepts the control doc's `mode` (examples#2381, v0.1.57; v0.1.56
   * has none). While false the mode selector is hidden and nothing is sent. */
  acceptsMode: boolean;
}> = {
  minFrames: 121,
  maxFrames: 121,
  defaultFrames: 121,
  width: 960,
  height: 544,
  fps: LTX_FPS,
  acceptsMode: true,
};

/** How a clip continues the stream (control doc `mode`): every clip a cut from the ref's
 * still (`clips`, the default), from the still and back to it (`loop`, avatar / puppet), or from
 * the last latent frame of the previous clip (`rolling`, known to degrade over a session). */
export const LTX_CONTINUATION_MODES = ["clips", "loop", "rolling"] as const;
export type LtxContinuationMode = (typeof LTX_CONTINUATION_MODES)[number];
export const LTX_DEFAULT_MODE: LtxContinuationMode = "clips";

/** The chunk length `rolling` starts at (8k + 1). The pod's bounds still apply, so it
 * runs at `minFrames` until they admit 65. */
export const LTX_ROLLING_FRAMES = 65;

/** The clip length a mode defaults to, inside the pod's bounds. */
export const ltxModeFrames = (
  mode: LtxContinuationMode,
  limits: Pick<typeof LTX_REALTIME_LIMITS, "minFrames" | "maxFrames" | "defaultFrames"> = LTX_REALTIME_LIMITS,
): number =>
  mode === "rolling"
    ? Math.min(limits.maxFrames, Math.max(limits.minFrames, LTX_ROLLING_FRAMES))
    : limits.defaultFrames;

/** The control-doc keys a mode pick writes: `mode` and the mode's default `frames`, or nothing
 * while the pod does not accept `mode`. */
export const ltxModePatch = (
  mode: LtxContinuationMode,
  limits: typeof LTX_REALTIME_LIMITS = LTX_REALTIME_LIMITS,
): Record<string, unknown> => (limits.acceptsMode ? { mode, frames: ltxModeFrames(mode, limits) } : {});

/** Whether a chunk length is inside what the pod serves. */
export const ltxFramesInBounds = (frames: number): boolean =>
  frames >= LTX_REALTIME_LIMITS.minFrames && frames <= LTX_REALTIME_LIMITS.maxFrames;

/** The resident chunk: 121 frames at 24 fps (5.04 s). */
export const LTX_CHUNK_SECONDS = LTX_REALTIME_LIMITS.defaultFrames / LTX_FPS;

/** The runtime truncates `prompt` past this (app.py max_prompt_chars). */
export const LTX_PROMPT_MAX_CHARS = 800;

/** Speech runs about 2.4 words a second (persona.py). */
export const LTX_WORDS_PER_SECOND = 2.4;

/** Words one default clip's audio can say: 2.4 words/s × 5.04 s. */
export const LTX_WORDS_PER_CHUNK = 12;

/** The clip lengths a SHOT may ask for (`frames`, 8k + 1): the ones `LTX_REALTIME_LIMITS` admits.
 * Today that is 121 alone (5.04 s). A small set, so no shot stalls a member on a new CUDA-graph shape. */
export const LTX_SHOT_FRAMES: readonly number[] = [65, 97, 121, 193, 241].filter(ltxFramesInBounds);

/** The allowed clip length nearest `seconds`. */
export const ltxShotFrames = (seconds: number): number =>
  LTX_SHOT_FRAMES.reduce<number>(
    (best, frames) => (Math.abs(frames / LTX_FPS - seconds) < Math.abs(best / LTX_FPS - seconds) ? frames : best),
    LTX_SHOT_FRAMES[0]!,
  );

/** A shot holds the screen at least this many clips before the rest state returns. */
export const LTX_MIN_SHOT_CHUNKS = 1;

/** The still a scene's clips start from (the runtime's default `ref`). */
export const LTX_SCENE_REF = "scene";

/** The still an avatar's clips start and end on. */
export const LTX_AVATAR_REF = "avatar";

/** How a clip continues the stream (the runtime's `mode`): `loop` starts and ends on its still (avatars), `clips` is generated on its own from its prompt and still (every story beat), `rolling` from the last frames of the clip before it (the rolling preset). */
export type LtxClipMode = "loop" | "clips" | "rolling";

/** Who speaks a SAY line: the on-camera avatar, to the lens, or a character in the scene. */
export type LtxSpeaker = "avatar" | "character";

/** What the runtime advertises on its status doc (`caps`). */
export interface LtxRuntimeCaps {
  /** `prompt_cut_rev`: a prompt change without a `cut` bump keeps the clip's still. */
  continuation: boolean;
  /** `prompt_prefix`: the runtime caches the conditioner over `prompt_prefix`. */
  prefix: boolean;
  /** `to_ref`: a loop clip may end on another ref's still, so an avatar can change its look. Absent means no. */
  looks?: boolean;
  /**
   * `turn`: a `turn` bump abandons the clip in flight and reruns it with the new controls. Absent means no. A runtime that
   * also advertises `turn_interrupt` lets the clip in flight finish unless the session sends "abandon" (the playground's
   * opt-in "Replies cut in"), so this client sends a turn on the reply's first line either way.
   */
  turn?: boolean;
}

export const LTX_CAPS_NONE: LtxRuntimeCaps = { continuation: false, prefix: false };

export const readLtxRuntimeCaps = (status: Record<string, unknown>): LtxRuntimeCaps => {
  const caps = Array.isArray(status.caps) ? status.caps : [];
  return {
    continuation: caps.includes("prompt_cut_rev"),
    prefix: caps.includes("prompt_prefix"),
    ...(caps.includes("to_ref") ? { looks: true } : {}),
    ...(caps.includes("turn") && !caps.includes("turn_interrupt") ? { turn: true } : {}),
  };
};

/** The scene the director holds: stable fields lead the prompt, volatile ones end it. */
export interface LtxScene {
  style: string;
  subject: string;
  scene: string;
  camera: string;
  action: string;
  say: string;
  sound: string;
}

export type LtxSceneField = keyof LtxScene;

export type LtxDirective =
  | { kind: "field"; field: LtxSceneField; op: "set" | "append" | "clear"; value: string }
  | {
      kind: "shot";
      /** Seconds from the reply's anchor chunk. */
      at: number;
      /** The clip length it asks for, in seconds (`@at+length`); null keeps the current one. */
      length: number | null;
      verb: "cut" | "chain" | null;
      camera: string;
      action: string;
      say: string;
      sound: string;
    }
  | { kind: "hold" };

export type LtxParsedLine = { ok: true; directive: LtxDirective } | { ok: false; reason: string };

const FIELD_LABELS: Readonly<Record<string, LtxSceneField>> = {
  STYLE: "style",
  SUBJECT: "subject",
  SCENE: "scene",
  CAMERA: "camera",
  ACTION: "action",
  SAY: "say",
  SOUND: "sound",
};

const STABLE = ["style", "subject", "scene", "camera"] as const;
/** The fields whose change cuts. */
const SCENE_DEFINING = ["style", "subject", "scene"] as const;

const squash = (text: string): string => text.split(/\s+/).filter(Boolean).join(" ");

/** Only the spoken line may carry a quote (LTX's negative prompt names added dialogue). */
const quoteFault = (field: string, value: string): LtxParsedLine | null =>
  value.includes('"') ? { ok: false, reason: `a quote inside ${field}: only SAY is spoken` } : null;

/** The pass-through hold token: the agent writes it while the user's words are not yet a complete ask. */
export const LTX_WAIT = "<wait>";

/**
 * What every pass-through voice line teaches its agent. The engine hands it the
 * user's words a few at a time; `<wait>` holds the line (no steer, no beat)
 * until more words arrive, and only a real line starts generation.
 */
export const LTX_WAIT_PROTOCOL =
  "The user's words reach you a few at a time while they are still speaking. " +
  "Until what they have said so far is a complete ask or sentence, output only <wait> and nothing else: more words are coming. " +
  "Output <wait> too when nothing new has been asked. Write lines only once the ask is complete; never act on half a sentence.\n";

/** Agent text with every `<wait>` removed: the token holds the line and never reaches LTX or speech. */
export const dropWait = (text: string): string => text.split(LTX_WAIT).join("");

/** Split a streamed text buffer into complete lines and the unfinished rest. */
export const takeCompleteLines = (buffer: string, delta: string): { lines: string[]; rest: string } => {
  const text = buffer + delta;
  const cut = text.lastIndexOf("\n");
  if (cut < 0) return { lines: [], rest: text };
  return { lines: text.slice(0, cut).split("\n").filter((line) => line.trim()), rest: text.slice(cut + 1) };
};

const parseShot = (body: string): LtxParsedLine => {
  const [offset = "", cameraPart = "", action = "", ...extras] = body.split("|").map((part) => squash(part));
  // The @ is optional: a reply that drops it ("SHOT: 0s | ...", prod v0.1.66) still means a time, and refusing it lost the line's speech.
  const at = /^@?(\d+(?:\.\d+)?)s?(?:\s*\+\s*(\d+(?:\.\d+)?)s?)?$/.exec(offset);
  if (!at) return { ok: false, reason: "a SHOT must open with its offset, like @2.5s (or @2.5s+4s with a length)" };
  if (!action) return { ok: false, reason: "a SHOT needs @offset | camera | action" };
  let say = "";
  let sound = "";
  for (const extra of extras) {
    const tagged = /^(SAY|SOUND):\s*(.*)$/.exec(extra);
    if (!tagged) return { ok: false, reason: `unknown SHOT field "${extra.slice(0, 40)}"` };
    const [, tag, value = ""] = tagged;
    if (tag === "SAY") say = value;
    else sound = value;
  }
  const verbMatch = /^(cut|chain)\s*(?:,\s*|$)/i.exec(cameraPart);
  const camera = verbMatch ? cameraPart.slice(verbMatch[0].length) : cameraPart;
  const fault = quoteFault("the camera", camera) ?? quoteFault("the action", action) ?? quoteFault("SOUND", sound);
  if (fault) return fault;
  return {
    ok: true,
    directive: {
      kind: "shot",
      at: Number(at[1]),
      length: at[2] === undefined ? null : Number(at[2]),
      verb: verbMatch ? (verbMatch[1]?.toLowerCase() as "cut" | "chain") : null,
      camera,
      action,
      say,
      sound,
    },
  };
};

/** One complete protocol line; null for a blank line. */
export const parseDirectorLine = (line: string): LtxParsedLine | null => {
  // "SUBJECT+ : ..." and "SHOT : ..." (prod v0.1.67) mean the same line: drop spaces inside the label.
  const text = line.trim().replace(/^([A-Z]+)\s*([+-]?)\s*:/, "$1$2:");
  if (!text) return null;
  if (text === "HOLD") return { ok: true, directive: { kind: "hold" } };
  if (text.startsWith("SHOT:")) return parseShot(text.slice("SHOT:".length));
  const match = /^([A-Z]+)([+-]?):\s*(.*)$/.exec(text);
  const [, label = "", sign = "", rest = ""] = match ?? [];
  const field = FIELD_LABELS[label];
  if (!match || !field) return { ok: false, reason: `unknown directive "${text.slice(0, 40)}"` };
  // The state block shows an empty field as "(none)" (ltxStateBlock): a line restating it clears the field, it does not
  // set the text "(none)" (prod main after #4638: an echoed "STYLE: (none)" was a new style, drawn from text). The echo
  // also comes bare: "STYLE: none" (prod v0.1.69, p69t-look-1).
  const op = sign === "+" ? "append" : sign === "-" || /^\(?none\)?\.?$/i.test(rest.trim()) ? "clear" : "set";
  const value = op === "clear" ? "" : squash(rest);
  if (op !== "clear" && !value) return { ok: false, reason: `${label} needs a value (${label}-: clears it)` };
  if (field !== "say") {
    const fault = quoteFault(label, value);
    if (fault) return fault;
  }
  return { ok: true, directive: { kind: "field", field, op, value } };
};

const applyField = (current: string, op: "set" | "append" | "clear", value: string): string => {
  if (op === "clear") return "";
  if (op === "set" || !current) return value;
  return `${current.replace(/[\s,.]+$/, "")}, ${value}`;
};

/** Words that do not say who someone is: left out when a new look is checked against the avatar's person. */
const PERSON_FILLER = new Set(["a", "an", "the", "in", "of", "and"]);

/**
 * Who an avatar is: the words of its SUBJECT before the first comma,
 * "with" or "wearing" ("A friendly woman in her thirties with short dark curly
 * hair, wearing ..." is friendly, woman, her, thirties). A look that drops any is a new person.
 */
export const ltxAvatarPerson = (subject: string): string[] =>
  subject
    .toLowerCase()
    .replace(/(,| with | wearing ).*$/, "")
    .split(/[^a-z0-9']+/)
    .filter((word) => word && !PERSON_FILLER.has(word));

/** Whether `subject` still names `person` (every word of it). */
const keepsPerson = (person: readonly string[], subject: string): boolean => {
  const words = new Set(subject.toLowerCase().split(/[^a-z0-9']+/));
  return person.every((word) => words.has(word));
};

/** Words that say whose a person is, not who: a new person is never "named" by one. */
const PRONOUNS = new Set(["he", "his", "him", "she", "her", "hers", "they", "their", "them"]);
/** Words of a STYLE line that say nothing of the style: the user saying one is no ask for it. */
const STYLE_FILLER = new Set(["and", "the", "with", "for", "from", "look", "like", "style"]);

/** A word without a plural "s", so "rabbits" said names "a rabbit". */
const stem = (word: string): string => word.replace(/s$/, "");

/** A look's words, for comparing two: lower case, single spaces, no trailing punctuation. */
const lookWords = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").replace(/[\s,.]+$/, "").trim();

/** What a look line says the avatar wears: a SUBJECT+ clause without its "wearing", or a full SUBJECT's text after it. */
const lookWorn = (op: "set" | "append" | "clear", value: string): string => {
  const text = value.trim().replace(/[\s,.]+$/, "");
  if (op === "append") return text.replace(/^wearing\s+/i, "");
  const at = text.search(/\bwearing\s/i);
  return at < 0 ? "" : text.slice(at).replace(/^wearing\s+/i, "");
};

// Sentence ends first, then phrase marks (, ; : and dashes), words only for a
// phrase longer than a clip (into even parts); short sentences share a clip.
// A slice cut mid-phrase left its rest to the next clip's audio, heard over a
// clip whose prompt has no line: voice-over (owner, "what is RSI?").
/** A spoken line split at word boundaries, `perChunk` words a clip. */
export const sliceDialogue = (say: string, perChunk: number = LTX_WORDS_PER_CHUNK): string[] => {
  const words = (text: string) => text.split(" ").filter(Boolean);
  const even = (phrase: string): string[] => {
    const all = words(phrase);
    if (all.length <= perChunk) return [phrase];
    const size = Math.ceil(all.length / Math.ceil(all.length / perChunk));
    const out: string[] = [];
    for (let i = 0; i < all.length; i += size) out.push(all.slice(i, i + size).join(" "));
    return out;
  };
  const pieces = squash(say)
    .split(/(?<=[.!?…])\s+/)
    .flatMap((sentence) =>
      words(sentence).length <= perChunk ? [sentence] : sentence.split(/(?<=[,;:\u2013\u2014])\s+|\s+(?=[\u2013\u2014-]\s)/).flatMap(even),
    );
  const slices: string[] = [];
  for (const piece of pieces) {
    const last = slices[slices.length - 1];
    if (last !== undefined && words(last).length + words(piece).length <= perChunk) slices[slices.length - 1] = `${last} ${piece}`;
    else if (piece) slices.push(piece);
  }
  return slices;
};

/** The avatar between turns: still, attentive, mouth closed. */
export const LTX_AVATAR_LISTENING =
  "listening quietly with a soft, attentive gaze on the viewer, slow natural blinking, mouth closed and relaxed, no head motion";

/** The avatar the moment the user stops speaking, before the reply's own lines arrive. It has no line, so its mouth stays shut: "lips parting" invites LTX to speak. */
export const LTX_AVATAR_ANSWERING =
  "about to answer, drawing a small breath with an engaged look at the viewer, eyebrows lifting slightly, mouth closed";

/**
 * Who an avatar puts on screen before anything changes it (qwen-avatar's default appearance): the playground's Avatar
 * and Puppet presets, and the Orca call's avatar (factory orca/omp/extensions/urun-live vendors this file whole).
 */
export const LTX_AVATAR_START: Omit<LtxScene, "say" | "sound"> = {
  style: "",
  subject: "A friendly woman in her thirties with short dark curly hair, wearing a plain forest-green sweater",
  scene: "seated in a bright, cosy room",
  camera: "medium close-up, static camera",
  action: LTX_AVATAR_LISTENING,
};

/** Drop the last clause of a comma list (or the last word when it has none). */
const dropClause = (text: string): string => {
  const comma = text.lastIndexOf(", ");
  if (comma > 0) return text.slice(0, comma);
  const space = text.lastIndexOf(" ");
  return space > 0 ? text.slice(0, space) : "";
};

/**
 * The prompt for one clip: the stable prefix (style, subject, scene,
 * camera) first, so a conditioner can cache it, then the action, the sound,
 * and the spoken line (or the no-dialogue clause) last. `prompt` always starts
 * with `prefix + ", "`. Over the runtime's cap the scene loses clauses first,
 * then the subject, the style, the camera and the action; the spoken line is
 * never trimmed.
 */
export const composeLtxPrompt = (scene: LtxScene, speaker: LtxSpeaker): { prompt: string; prefix: string } => {
  const parts: LtxScene = { ...scene };
  // The speaking and silent tails (persona.py SPEECH_TAIL / SILENT_TAIL); a quote inside the line would end it early.
  // An avatar's silent clip also shuts its mouth: with the no-dialogue clause alone, a gesture like "nods, ready to
  // explain" still spoke in 2 of 6 clips on prod v0.1.68; with the mouth closed, 0 of 12 (item 3839, same-lines A/B).
  const line = squash(scene.say).replace(/"/g, "'");
  const silent = "no one is speaking and there is no dialogue in this shot";
  const tail = !line
    ? speaker === "avatar"
      ? `mouth closed and still, silent, not talking, ${silent}`
      : silent
    : speaker === "avatar"
      ? `their lips moving naturally in time with the words, speaking directly to camera and saying, "${line}"`
      : `speaking the words, "${line}"`;
  const build = () => {
    const prefix = STABLE.map((field) => parts[field]).filter(Boolean).join(", ");
    const volatile = [parts.action, parts.sound ? `with the sound of ${parts.sound}` : "", tail].filter(Boolean);
    return { prompt: [prefix, ...volatile].filter(Boolean).join(", "), prefix };
  };
  const trimOrder: LtxSceneField[] = ["scene", "subject", "style", "camera", "action", "sound"];
  let out = build();
  for (const field of trimOrder) {
    while (out.prompt.length > LTX_PROMPT_MAX_CHARS && parts[field]) {
      parts[field] = dropClause(parts[field]);
      out = build();
    }
  }
  return out;
};

/** One write for the `controls` doc, landing at `chunk`. */
export interface LtxDirectorWrite {
  prompt: string;
  /** The cached head (`prompt_prefix`); null when the runtime has no prefix cache. */
  prefix: string | null;
  /** Bump the runtime's `cut` key (a cut or the baseline on a runtime with continuation): the runtime drops its stills. */
  cut: boolean;
  /** Bump the runtime's `turn` key: this write starts a reply, and the clip in flight gives way to it at once. */
  turn: boolean;
  /** `look`: an avatar's new look, the transition clip to `toRef` (no cut: the stills stay). */
  steer: "baseline" | "cut" | "continue" | "look";
  chunk: number;
  /** A new clip length (`frames`, from a SHOT's length), or null to leave the doc's. */
  frames: number | null;
  /** The still the clip starts from (`ref`). */
  ref: string;
  /** How the clip continues the stream (`mode`). */
  mode: LtxClipMode;
  /** The still a look change's transition clip ends on (`to_ref`); null on every other clip. */
  toRef?: string | null;
  /** The text each look's still is made from (`ref_prompts`); null until the avatar first changes its look. */
  refPrompts?: Record<string, string> | null;
  /** The transition's new still is drawn from its text (`look_carry` false): a new person, place or style, which the
   * transition's last frame would not show. False on a carried look (a hat, new hair) and on every other clip. */
  redraw?: boolean;
  /** The avatar is someone else now: FaceID's reference face is turned off (`id_lora` false), or it would hold. */
  dropFace?: boolean;
  /** FaceID's reference face for a story's character across clips (a data URL). Not in the patch: the story line writes
   * it as its own `{id_lora, id_reference}` write and sends a fresh frame until the runtime has it on (ltxStoryLine.ts). */
  idReference?: string;
}

/** The `cut` value after `controls` (the doc's current state): one past the last, so any writer's bump registers. */
export const ltxNextCut = (controls: Record<string, unknown>): number =>
  (typeof controls.cut === "number" ? controls.cut : 0) + 1;

/** The `turn` value after `controls`, the same way. */
export const ltxNextTurn = (controls: Record<string, unknown>): number =>
  (typeof controls.turn === "number" ? controls.turn : 0) + 1;

/** The `controls` doc patch for a director write. */
export const ltxDirectorPatch = (write: LtxDirectorWrite, controls: Record<string, unknown>): Record<string, unknown> => ({
  prompt: write.prompt,
  ...(write.prefix !== null ? { prompt_prefix: write.prefix } : {}),
  ...(write.cut ? { cut: ltxNextCut(controls) } : {}),
  ...(write.turn ? { turn: ltxNextTurn(controls) } : {}),
  ...(write.frames !== null ? { frames: write.frames } : {}),
  ref: write.ref,
  mode: write.mode,
  // Once the avatar has a second look every write carries both keys, so `to_ref` is cleared after its one clip.
  ...(write.refPrompts ? { to_ref: write.toRef ?? "", ref_prompts: write.refPrompts } : {}),
  ...(write.redraw ? { look_carry: false } : {}),
  ...(write.dropFace ? { id_lora: false } : {}),
});

interface PendingShot {
  /** Content seconds the shot is due at. */
  at: number;
  shot: Extract<LtxDirective, { kind: "shot" }>;
}

/** The volatile layer on screen now: a shot, a one-field delta, or the rest state. */
interface Volatile {
  camera: string;
  action: string;
  say: string;
  sound: string;
  /** The landing chunk its dialogue starts at (null until it is first written). */
  start: number | null;
  /** True for a shot's layer: after the reply ends it gives way to the rest state. */
  fromShot: boolean;
}

export class LtxDirector {
  private readonly speaker: LtxSpeaker;
  private caps: LtxRuntimeCaps;
  private stable: Pick<LtxScene, (typeof STABLE)[number]>;
  private volatile: Volatile;
  private pending: PendingShot[] = [];
  /** The open reply's anchor, in content seconds (the start of the chunk after its first line); null between replies. */
  private anchor: number | null = null;
  private pendingCutVerb = false;
  /** The next write starts a reply (`beginTurn`). */
  private pendingTurn = false;
  /** The reply has started but none of its SHOT or HOLD lines has arrived: its turn waits for them (`beginTurn`). */
  private awaitingPlan = false;
  /** The status chunk the last turn write reruns, until the runtime takes it (`turnTaken`); null otherwise. */
  private turnChunk: number | null = null;
  private lastWritten: { prompt: string; defining: string } | null = null;
  /** The clip length the director last wrote (`frames`); null until a SHOT sets one. */
  private frames: number | null = null;
  /** Content seconds at the start of status chunk `chunk`, and the length clips run now. */
  private clock: { chunk: number | null; at: number; secs: number } = { chunk: null, at: 0, secs: LTX_CHUNK_SECONDS };
  /** The session lets the avatar change its look (the panel's switch); the runtime must also advertise `to_ref`. */
  private readonly looks: boolean;
  /** The still an avatar's clips start and end on now. */
  private ref = LTX_AVATAR_REF;
  /** The looks so far, by ref: the text each one's still is made from. */
  private refPrompts: Record<string, string> | null = null;
  /** The avatar's SUBJECT, SCENE or STYLE changed since the last write: the next write is the transition. */
  private pendingLook = false;
  /** That transition's new still is drawn from its text (a new person, place or style): `LtxDirectorWrite.redraw`. */
  private pendingRedraw = false;
  /** The avatar became someone else since the last write: `LtxDirectorWrite.dropFace`. */
  private pendingDropFace = false;
  /** The transition clip: its landing chunk, the stills it runs between and whether its new still is drawn from text. A rewrite of that landing stays the transition; the next landing moves `ref` to the new still even if the prompt holds. */
  private transition: { landing: number; from: string; to: string; redraw: boolean } | null = null;
  /** What a carried look change's transition clip ends the shot wearing: its last frame becomes the new still. */
  private lookEnd = "";
  /** Words of a line a clip says (× its seconds): fewer is slower speech over more clips, more crowds a clip. */
  private readonly wordsPerSecond: number;
  /** Who the avatar is now (`ltxAvatarPerson` of its SUBJECT): a SUBJECT that drops it is a new person. */
  private person: string[];
  /** The words of the user's last two utterances (stemmed): a new person is taken only when the user named one. */
  private said: Set<string>[] = [];

  constructor(opts: { speaker: LtxSpeaker; initial: LtxScene; caps?: LtxRuntimeCaps; looks?: boolean; wordsPerSecond?: number }) {
    this.speaker = opts.speaker;
    this.caps = opts.caps ?? LTX_CAPS_NONE;
    this.looks = opts.looks ?? false;
    this.wordsPerSecond = opts.wordsPerSecond ?? LTX_WORDS_PER_SECOND;
    const { style, subject, scene, camera, action, say, sound } = opts.initial;
    this.stable = { style, subject, scene, camera };
    this.person = ltxAvatarPerson(subject);
    this.volatile = { camera: "", action, say, sound, start: null, fromShot: false };
  }

  /** Whether an avatar's SUBJECT line changes its look now (the switch is on and the runtime can). */
  get looksOn(): boolean {
    return this.speaker === "avatar" && this.looks && this.caps.looks === true;
  }

  setCaps(caps: LtxRuntimeCaps): void {
    this.caps = caps;
  }

  /** One utterance of the user, transcribed: the last two say whether a new person or style was asked for. */
  heard(text: string): void {
    this.said = [...this.said, new Set(text.toLowerCase().split(/[^a-z0-9']+/).filter(Boolean).map(stem))].slice(-2);
  }

  /** Whether the user named the person `subject` makes the avatar: one of its new person words, pronouns aside. */
  private named(subject: string): boolean {
    const fresh = ltxAvatarPerson(subject).filter((word) => !this.person.includes(word) && !PRONOUNS.has(word));
    return fresh.some((word) => this.said.some((words) => words.has(stem(word))));
  }

  /** Whether the user asked for the style `style`: one of its words, filler aside, in their last two utterances. */
  private askedStyle(style: string): boolean {
    const words = style.toLowerCase().split(/[^a-z0-9']+/).filter((word) => word.length > 2 && !STYLE_FILLER.has(word));
    return words.some((word) => this.said.some((said) => said.has(stem(word))));
  }

  /** The scene as merged so far (the stable fields plus what is on screen). */
  get scene(): LtxScene {
    const { action, say, sound } = this.volatile;
    return { ...this.stable, action, say, sound };
  }

  /** Apply one complete protocol line received while the status shows `chunk`. */
  receive(line: string, chunk: number): LtxParsedLine | null {
    const parsed = parseDirectorLine(line);
    if (!parsed?.ok) return parsed;
    const d = parsed.directive;
    if (this.speaker === "avatar" && d.kind === "field" && (STABLE as readonly string[]).includes(d.field)) {
      const field = d.field as (typeof STABLE)[number];
      if (field !== "camera" && this.looksOn) {
        // A reply restating the state block's SUBJECT (or SCENE, STYLE) is not a new look (prod v0.1.65, "what is RSI?":
        // three unasked transitions, each to a new still, a new face and a new room).
        const current = this.stable[field];
        // A SUBJECT that only says what the avatar wears adds to the look (prod v0.1.68: "SUBJECT: wearing ..." was
        // refused as a new person, twice in one run, and no look happened).
        const op = field === "subject" && d.op === "set" && /^wearing\s/i.test(d.value.trim()) ? "append" : d.op;
        const next = applyField(current, op, d.value);
        const restated = op === "append" ? lookWords(current).includes(lookWords(d.value)) : lookWords(next) === lookWords(current);
        if (restated) return parsed;
        // Any new look is taken (prod v1.5.49 / v0.1.68, item 3839: "become a rabbit" was refused). A new person, place or
        // style is drawn from its text: a carried transition's last frame would keep the old face and room.
        const newPerson = field === "subject" && !keepsPerson(this.person, next);
        // A new person only when the user named them (prod v0.1.69, p69-look-3: asked for a beanie, the agent restated SUBJECT
        // as "a friendly man", its own persona, and the woman became a man in a new room).
        if (newPerson && !this.named(next)) return { ok: false, reason: "the avatar stays the same person: the user did not name a new one" };
        if (newPerson) this.person = ltxAvatarPerson(next);
        // A new style only when the user asked for one (prod v0.1.69, p69k-look-2 and p69-pup-1: "Hi, who are you?" drew
        // "STYLE: 35mm film, warm grade", the protocol's example, and the woman and room changed with nothing asked).
        if (field === "style" && next && !this.askedStyle(next)) return { ok: false, reason: "the style stays: the user did not ask for one" };
        this.stable = { ...this.stable, [field]: next };
        this.pendingLook = this.lastWritten !== null;
        this.pendingRedraw ||= field !== "subject" || newPerson;
        this.pendingDropFace ||= newPerson;
        this.lookEnd = field === "subject" && !newPerson ? lookWorn(op, d.value) : "";
        return parsed;
      }
      // An avatar is one person in one set at one framing: a new place, look or camera is a cut to a new still.
      return {
        ok: false,
        reason: this.looksOn
          ? "the avatar keeps its framing: CAMERA is fixed"
          : "the avatar stays in its set: STYLE, SUBJECT, SCENE and CAMERA are fixed",
      };
    }
    if (d.kind === "hold") {
      this.endReply();
    } else if (d.kind === "shot") {
      this.awaitingPlan = false;
      if (this.anchor === null) {
        // A new reply's plan replaces whatever an earlier reply still had queued. A reply's turn lands on the chunk in flight.
        this.anchor = this.startOf(this.landingAt(chunk));
        this.pending = [];
      }
      // An avatar's SHOT moves its expression and gesture only: no camera, no cut (a cut drops its still).
      const shot = this.speaker === "avatar" ? { ...d, camera: "", verb: null } : d;
      this.pending.push({ at: this.anchor + d.at, shot });
      this.pending.sort((a, b) => a.at - b.at);
    } else if (d.field === "style" || d.field === "subject" || d.field === "scene" || d.field === "camera") {
      this.stable = { ...this.stable, [d.field]: applyField(this.stable[d.field], d.op, d.value) };
    } else {
      const next = applyField(this.volatile[d.field], d.op, d.value);
      this.volatile = { ...this.volatile, [d.field]: next, ...(d.field === "say" ? { start: null } : {}) };
      if (d.field === "say" && next) this.awaitingPlan = false;
    }
    return parsed;
  }

  /** The reply is complete: its last shot plays out, then the rest state returns. */
  endReply(): void {
    this.anchor = null;
    this.awaitingPlan = false;
  }

  /** The user cut in: drop the plan; the avatar listens, a scene character goes quiet. */
  interrupt(): void {
    this.pending = [];
    this.anchor = null;
    this.pendingCutVerb = false;
    this.pendingTurn = false;
    this.awaitingPlan = false;
    this.volatile = this.restState();
  }

  /**
   * A reply starts: the next write bumps the runtime's `turn`, so the clip in
   * flight gives way to it. `action` puts the avatar in it at once, before the
   * reply's own lines arrive (they replace it); it gives way to the rest state
   * like a shot. Without one an avatar's turn waits for the reply's first SHOT,
   * SAY or HOLD line when the runtime reruns the clip in flight: a turn written
   * on its ACTION line alone ran a clip with no line, and LTX spoke in it anyway
   * (prod v0.1.68, item 3839: "nods, ready to explain" said "On that one sea, we
   * have"). A runtime that lets the clip in flight finish gets the turn at once:
   * held, it missed the next clip's start in 4 of 8 turns and waited a whole
   * clip (prod v0.1.69, reply frame p50 7.4-7.8 s to 9.8-10.1 s), and the
   * line-less clip keeps its mouth closed (`composeLtxPrompt`).
   */
  beginTurn(action?: string): void {
    this.pendingTurn = true;
    this.awaitingPlan = !action && this.speaker === "avatar" && this.caps.turn === true;
    if (action) this.volatile = { camera: "", action, say: "", sound: "", start: null, fromShot: true };
    // The last answer's line is done: kept, a new turn's first ACTION line said it again (dev i120, 2026-12-09).
    else this.volatile = { ...this.volatile, say: "", start: null };
  }

  /**
   * The status shows the runtime running the last turn write at status chunk
   * `chunk`. It reruns the clip in flight, so that is normally the chunk the
   * turn was written at; a clip that finished first moves the reply on by the
   * difference. Writes from here on land at the next chunk again, and the
   * caller writes that chunk now: left alone, it ran the turn's controls again
   * and said the reply's first line twice (prod v0.1.68, item 3839). Returns
   * whether a turn was waiting to be taken.
   */
  turnTaken(chunk: number): boolean {
    if (this.turnChunk === null) return false;
    const shift = chunk - this.turnChunk;
    this.turnChunk = null;
    if (shift > 0) {
      if (this.volatile.start !== null) this.volatile.start += shift;
      const secs = shift * this.clock.secs;
      if (this.anchor !== null) this.anchor += secs;
      this.pending = this.pending.map((p) => ({ ...p, at: p.at + secs }));
    }
    return true;
  }

  /** The chunk a write made while the status shows `chunk` lands at: the next, or this one while a turn reruns it. */
  private landingAt(chunk: number): number {
    return this.caps.turn && (this.pendingTurn || this.turnChunk === chunk) ? chunk : chunk + 1;
  }

  private restState(): Volatile {
    return this.speaker === "avatar"
      ? { camera: "", action: LTX_AVATAR_LISTENING, say: "", sound: "", start: null, fromShot: false }
      : { ...this.volatile, say: "", start: null, fromShot: false };
  }

  /**
   * The status of `chunk` echoes the `to_ref` its clip ran. A transition whose write missed that clip (the runtime took
   * its controls first) runs on the next one, to the same still: moving `ref` to a still that was never made has the
   * runtime draw it from text, a new face and room (prod v0.1.69 p68g-look-3, v0.1.68 p68e-look-2).
   */
  landed(chunk: number, toRef: string | null): void {
    const t = this.transition;
    if (t === null || t.landing !== chunk || toRef === t.to) return;
    this.transition = { ...t, landing: chunk + 1 };
    this.ref = t.from;
    this.pendingLook = true;
  }

  /** The write to make while the status shows `chunk` (it lands at chunk + 1, or at chunk for a turn), or null. */
  tick(chunk: number, chunkFrames?: number): LtxDirectorWrite | null {
    this.advanceClock(chunk, chunkFrames);
    if (this.turnChunk !== null && chunk > this.turnChunk) this.turnChunk = null;
    if (this.pendingTurn && this.awaitingPlan) return null;
    const landing = this.landingAt(chunk);
    const landingAt = this.startOf(landing);
    // Due once the landing chunk starts closer to the shot's time than one chunk later would.
    const due = this.pending.filter((p) => landingAt > p.at - this.clock.secs / 2);
    // Every line is said whole and in order, one clip-sized slice a clip: a
    // due shot waits while the line on screen has slices to go, and of several
    // due shots the first with a line plays (silent ones in between give way).
    // Taking the last dropped the earlier lines of a long answer.
    const { say: onScreen, start: saidFrom } = this.volatile;
    const speaking =
      this.caps.continuation && onScreen !== "" && saidFrom !== null && landing - saidFrom < this.slices(onScreen).length;
    // A reply's lines run back to back: once the line on screen is said, its next line plays now, not at its @time.
    // Waiting ran a clip of the last shot's gesture with no line between every two (item 3839).
    const said = this.caps.continuation && !speaking && onScreen !== "" && saidFrom !== null;
    const ready = due.length > 0 || !said ? due : this.pending.slice(0, this.pending.findIndex((p) => p.shot.say) + 1);
    const last = speaking ? undefined : (ready.find((p) => p.shot.say) ?? ready[ready.length - 1]);
    let framesOut: number | null = null;
    if (last) {
      const { shot } = last;
      const skipped = ready.slice(0, ready.indexOf(last) + 1);
      this.pending = this.pending.filter((p) => !skipped.includes(p));
      this.volatile = {
        camera: shot.camera,
        action: shot.action,
        say: shot.say,
        sound: shot.sound,
        start: null,
        fromShot: true,
      };
      if (shot.verb === "cut") this.pendingCutVerb = true;
      const frames = shot.length === null ? null : ltxShotFrames(shot.length);
      if (frames !== null && frames !== this.frames) framesOut = frames;
    } else if (
      this.anchor === null &&
      this.pending.length === 0 &&
      this.volatile.fromShot &&
      this.volatile.start !== null &&
      // Its dialogue has had its chunks (a silent shot holds the minimum).
      landing - this.volatile.start >= Math.max(this.slices(this.volatile.say).length, LTX_MIN_SHOT_CHUNKS)
    ) {
      // The plan played out: back to the rest state.
      this.volatile = this.restState();
    }

    const start = this.volatile.start ?? landing;
    let say = this.volatile.say;
    // The landing clip runs a new length from this write on; the status echoes it from the next tick.
    const secs = framesOut !== null ? framesOut / LTX_FPS : this.clock.secs;
    if (say && this.caps.continuation) say = this.slices(say, secs)[landing - start] ?? "";
    const scene: LtxScene = {
      ...this.stable,
      camera: this.volatile.camera || this.stable.camera,
      // A carried look's transition ends wearing the new look (prod v0.1.68: the glasses went on mid-clip and were
      // gone by its last frame, the new still, in 2 of 3 runs).
      action:
        this.lookEnd && !this.pendingRedraw && (this.pendingLook || (this.transition?.landing === landing && !this.transition.redraw))
          ? [this.volatile.action, `ending the shot wearing ${this.lookEnd}`].filter(Boolean).join(", ")
          : this.volatile.action,
      say,
      sound: this.volatile.sound,
    };
    const { prompt, prefix } = composeLtxPrompt(scene, this.speaker);
    const look = this.pendingLook;
    const t = this.transition;
    const inTransition = t !== null && t.landing === landing;
    // A look change, and the clip after its transition, write even when the prompt is unchanged; so does a turn's
    // first shot, or the turn stays pending: a new reply opening on the line on screen wrote nothing, and the runtime
    // said that line in three clips running (prod v0.1.68, item 3839).
    const lookWrite = look || (t !== null && !inTransition);
    if (!lookWrite && !(this.pendingTurn && last)) {
      if (this.lastWritten?.prompt === prompt && !this.pendingCutVerb && framesOut === null) return null;
    }

    const defining = SCENE_DEFINING.map((field) => this.stable[field]).join("\u0000");
    const steer: LtxDirectorWrite["steer"] =
      this.lastWritten === null
        ? "baseline"
        : look || inTransition
          ? "look"
          : this.pendingCutVerb || defining !== this.lastWritten.defining
            ? "cut"
            : "continue";
    this.pendingCutVerb = false;
    const turn = this.pendingTurn;
    this.pendingTurn = false;
    if (turn && this.caps.turn) this.turnChunk = chunk;
    this.volatile.start = start;
    this.lastWritten = { prompt, defining };
    if (framesOut !== null) this.frames = framesOut;
    const avatar = this.speaker === "avatar";
    let from = this.ref;
    let toRef: string | null = null;
    let redraw = false;
    if (look) {
      // A second look before the transition lands replaces its end still rather than chaining a still nobody saw.
      const to = inTransition ? t.to : `${LTX_AVATAR_REF}-${Object.keys(this.refPrompts ?? {}).length + 1}`;
      if (inTransition) from = t.from;
      redraw = this.pendingRedraw || (inTransition && t.redraw);
      // The new look's still is made from it at rest, not from the transition's action.
      const rest = composeLtxPrompt({ ...this.stable, action: LTX_AVATAR_LISTENING, say: "", sound: "" }, "avatar");
      this.refPrompts = { ...this.refPrompts, [to]: rest.prompt };
      this.transition = { landing, from, to, redraw };
      this.ref = to;
      toRef = to;
    } else if (inTransition) {
      from = t.from;
      toRef = t.to;
      redraw = t.redraw;
    } else {
      this.transition = null;
    }
    const dropFace = this.pendingDropFace;
    this.pendingLook = false;
    this.pendingRedraw = false;
    this.pendingDropFace = false;
    const write: LtxDirectorWrite = {
      prompt,
      prefix: this.caps.prefix ? prefix : null,
      cut: this.caps.continuation && (steer === "baseline" || steer === "cut"),
      turn,
      steer,
      chunk: landing,
      frames: framesOut,
      ref: avatar ? LTX_AVATAR_REF : LTX_SCENE_REF,
      mode: avatar ? "loop" : "clips",
      toRef,
      refPrompts: this.refPrompts,
      redraw,
      dropFace,
    };
    // After a look change the avatar's clips start (and loop) on its newest still.
    if (avatar) write.ref = from;
    return write;
  }

  /** Move the content clock to status chunk `chunk`; `chunkFrames` is the length the status echoes it runs. */
  private advanceClock(chunk: number, chunkFrames?: number): void {
    if (this.clock.chunk === null) {
      this.clock = { chunk, at: chunk * LTX_CHUNK_SECONDS, secs: this.clock.secs };
    } else if (chunk > this.clock.chunk) {
      this.clock = { chunk, at: this.clock.at + (chunk - this.clock.chunk) * this.clock.secs, secs: this.clock.secs };
    }
    if (typeof chunkFrames === "number" && chunkFrames > 0) this.clock.secs = chunkFrames / LTX_FPS;
  }

  /** Content seconds at the start of `chunk`; later chunks are assumed to run the current length. */
  private startOf(chunk: number): number {
    const { chunk: at0, at, secs } = this.clock;
    return at0 === null ? chunk * secs : at + (chunk - at0) * secs;
  }

  /** Dialogue split for a clip length of `secs`: about 2.4 words a second. */
  private slices(say: string, secs: number = this.clock.secs): string[] {
    return sliceDialogue(say, Math.max(1, Math.round(secs * this.wordsPerSecond)));
  }
}
