/**
 * Create mode's page state, from the bot's frames, with no React in it: the workspace the bot sends
 * as `timeline` after every change, clip and export bytes reassembled from `clip-data` chunks, and
 * the program's clock for playing and seeking across its clips.
 *
 * Bot to page: `timeline {on, version, title, seconds, clips, program, overlays, exports}` |
 * `clip-data {id, kind, seq, last, b64}` | `create-refused {version, reason}` | `create-seek {clip, clipTime, at}`.
 * Page to bot: `create {on}` | `create-play {id}` | `create-edit {version, op}` | `create-export {aspect}`.
 */

export const CREATE_ASPECTS = ["9:16", "1:1", "16:9"] as const;
export type CreateAspect = (typeof CREATE_ASPECTS)[number];

export type CreateClip = {
  id: string;
  label: string;
  prompt: string;
  state: "recording" | "ready" | "failed";
  /** The recorded length (0 while recording), and the program's in and out points in it, seconds. */
  seconds: number;
  in: number;
  out: number;
  error?: string;
  /** A JPEG data URL; the bot drops it from a large timeline, so the last one seen is kept. */
  thumb?: string;
};

export type CreateOverlay = { id: string; label: string; start: number; seconds: number };

export type CreateExport = {
  id: string;
  aspect: CreateAspect;
  state: "rendering" | "ready" | "failed";
  bytes?: number;
  error?: string;
};

export type CreateTimeline = {
  on: boolean;
  /** Bumped by every change; an edit names the version it was made on. */
  version: number;
  title: string;
  /** The program's running time. */
  seconds: number;
  clips: CreateClip[];
  /** Clip ids in program order (ready clips only). */
  program: string[];
  overlays: CreateOverlay[];
  exports: CreateExport[];
};

export type CreateEditOp =
  | { kind: "move"; clip: string; to: number }
  | { kind: "trim"; clip: string; in: number; out: number }
  | { kind: "delete"; clip: string };

const CLIP_STATES: Record<string, true> = { recording: true, ready: true, failed: true };
const EXPORT_STATES: Record<string, true> = { rendering: true, ready: true, failed: true };

function isAspect(value: unknown): value is CreateAspect {
  return (CREATE_ASPECTS as readonly unknown[]).includes(value);
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
    : [];
}

/**
 * A `timeline` frame as the page's state, or null when it is not one. A clip the frame sends
 * without a thumb keeps the one `previous` had.
 */
export function timelineOf(frame: Record<string, unknown>, previous: CreateTimeline | null): CreateTimeline | null {
  if (typeof frame.version !== "number" || !Array.isArray(frame.clips) || !Array.isArray(frame.program)) return null;
  const thumbs = new Map(previous?.clips.flatMap((clip) => (clip.thumb ? [[clip.id, clip.thumb] as const] : [])));
  const clips: CreateClip[] = [];
  for (const entry of records(frame.clips)) {
    const id = str(entry.id);
    if (!id || !Object.hasOwn(CLIP_STATES, str(entry.state))) continue;
    const thumb =
      typeof entry.thumb === "string" && entry.thumb.startsWith("data:image/") ? entry.thumb : thumbs.get(id);
    clips.push({
      id,
      label: str(entry.label) || id,
      prompt: str(entry.prompt),
      state: entry.state as CreateClip["state"],
      seconds: num(entry.seconds),
      in: num(entry.in),
      out: num(entry.out),
      ...(typeof entry.error === "string" && entry.error ? { error: entry.error } : {}),
      ...(thumb ? { thumb } : {}),
    });
  }
  const known = new Set(clips.map((clip) => clip.id));
  return {
    on: frame.on === true,
    version: frame.version,
    title: str(frame.title),
    seconds: num(frame.seconds),
    clips,
    program: (frame.program as unknown[]).filter((id): id is string => typeof id === "string" && known.has(id)),
    overlays: records(frame.overlays).flatMap((entry) =>
      typeof entry.id === "string"
        ? [{ id: entry.id, label: str(entry.label) || entry.id, start: num(entry.start), seconds: num(entry.seconds) }]
        : [],
    ),
    exports: records(frame.exports).flatMap((entry) =>
      typeof entry.id === "string" && isAspect(entry.aspect) && Object.hasOwn(EXPORT_STATES, str(entry.state))
        ? [
            {
              id: entry.id,
              aspect: entry.aspect,
              state: entry.state as CreateExport["state"],
              ...(typeof entry.bytes === "number" ? { bytes: entry.bytes } : {}),
              ...(typeof entry.error === "string" && entry.error ? { error: entry.error } : {}),
            },
          ]
        : [],
    ),
  };
}

export type CreateMedia = { id: string; kind: "clip" | "export"; blob: Blob };

/**
 * Puts `clip-data` chunks back together, one mp4 per id. The socket keeps them in order, so a
 * chunk out of sequence means some were lost: that id's chunks so far are dropped, and a `seq: 0`
 * starts it over.
 */
export class MediaAssembler {
  #parts = new Map<string, { next: number; chunks: Uint8Array<ArrayBuffer>[] }>();

  /** One `clip-data` frame; the whole mp4 once its last chunk is in, else null. */
  push(frame: Record<string, unknown>): CreateMedia | null {
    const { id, seq, b64 } = frame;
    const kind = frame.kind === "export" ? "export" : frame.kind === "clip" ? "clip" : null;
    if (typeof id !== "string" || !kind || typeof seq !== "number" || typeof b64 !== "string") return null;
    const part = seq === 0 ? { next: 0, chunks: [] } : this.#parts.get(id);
    if (!part || part.next !== seq) {
      this.#parts.delete(id);
      return null;
    }
    const raw = atob(b64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    part.chunks.push(bytes);
    part.next += 1;
    if (frame.last !== true) {
      this.#parts.set(id, part);
      return null;
    }
    this.#parts.delete(id);
    return { id, kind, blob: new Blob(part.chunks, { type: "video/mp4" }) };
  }
}

/** One program clip on the program's clock: it plays from `start` to `end`, program seconds. */
export type ProgramSpan = { clip: CreateClip; start: number; end: number };

/** The program's ready clips in order, each placed on the program's clock. */
export function programSpans(timeline: CreateTimeline): ProgramSpan[] {
  const byId = new Map(timeline.clips.map((clip) => [clip.id, clip]));
  const spans: ProgramSpan[] = [];
  let start = 0;
  for (const id of timeline.program) {
    const clip = byId.get(id);
    if (clip?.state !== "ready" || clip.out <= clip.in) continue;
    const end = start + clip.out - clip.in;
    spans.push({ clip, start, end });
    start = end;
  }
  return spans;
}

/**
 * Where program time `at` falls: the span's index and the time within its clip's file. Before the
 * start is the first frame, past the end is the last span's out point; null for an empty program.
 */
export function seekProgram(spans: ProgramSpan[], at: number): { index: number; clipTime: number } | null {
  if (spans.length === 0) return null;
  const index = Math.max(0, spans.findLastIndex((span) => span.start <= at));
  const span = spans[index];
  return { index, clipTime: span.clip.in + Math.min(Math.max(0, at - span.start), span.end - span.start) };
}
