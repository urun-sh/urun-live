"use client";

import { type ReactNode, useState } from "react";

import {
  CREATE_ASPECTS,
  type CreateAspect,
  type CreateClip,
  type CreateEditOp,
  type CreateTimeline,
  programSpans,
} from "./createTimeline";

/** Shortest a trimmed clip may run; the bot refuses less. */
const MIN_CLIP_SECONDS = 0.5;

function seconds(value: number): string {
  return `${value.toFixed(1)} s`;
}

/**
 * Create mode's strip under the stage: the program's clips in order (a tap selects one, Play plays
 * the program from it on the stage), then the shots still recording and those that failed. A
 * selected clip moves earlier or later, trims its in and out points, or leaves the program. Export
 * renders the program in one aspect; a ready export opens on the stage with its Download.
 *
 * Every edit names the timeline version it was made on, so one made on a stale strip is refused by
 * the bot, which sends the strip it has.
 */
export function CreateStrip(props: {
  timeline: CreateTimeline;
  onPlay: (at: number) => void;
  onEdit: (op: CreateEditOp) => void;
  onExport: (aspect: CreateAspect) => void;
  onOpenExport: (id: string) => void;
  /** A guest who only watches: they play the program and the exports, and change nothing. */
  readOnly?: boolean;
  /** The second seat's line, under the head. */
  guest?: ReactNode;
}) {
  const { timeline } = props;
  const [picked, setPicked] = useState<string | null>(null);
  const spans = programSpans(timeline);
  const pending = timeline.clips.filter((clip) => clip.state !== "ready");
  const selected = spans.findIndex((span) => span.clip.id === picked);
  const span = selected >= 0 ? spans[selected] : null;
  const failed = timeline.clips.find((clip) => clip.id === picked && clip.state === "failed");

  return (
    <section className="oc-create" aria-label="Create">
      <header className="oc-create-head">
        <b>{timeline.title || "Untitled"}</b>
        <span>
          {spans.length} {spans.length === 1 ? "clip" : "clips"} · {seconds(timeline.seconds)}
        </span>
        <button type="button" disabled={spans.length === 0} onClick={() => props.onPlay(0)}>
          Play
        </button>
        {props.readOnly ? null : (
          <span className="oc-create-exports">
            {CREATE_ASPECTS.map((aspect) => (
              <button
                key={aspect}
                type="button"
                disabled={spans.length === 0}
                title={`Export ${aspect}`}
                onClick={() => props.onExport(aspect)}
              >
                {aspect}
              </button>
            ))}
          </span>
        )}
      </header>
      {props.guest}
      <ol className="oc-create-strip">
        {spans.map(({ clip, start }) => (
          <li key={clip.id}>
            <ClipTile
              clip={clip}
              picked={clip.id === picked}
              onClick={() => (clip.id === picked ? props.onPlay(start) : setPicked(clip.id))}
            />
          </li>
        ))}
        {pending.map((clip) => (
          <li key={clip.id}>
            <ClipTile
              clip={clip}
              picked={clip.id === picked}
              onClick={() => setPicked(clip.id === picked ? null : clip.id)}
            />
          </li>
        ))}
        {spans.length === 0 && pending.length === 0 ? (
          <li className="oc-create-empty">Ask for a shot: each one lands here as a clip.</li>
        ) : null}
      </ol>
      {span ? (
        <div className="oc-create-clip" key={`${span.clip.id}-${timeline.version}`}>
          <b title={span.clip.prompt}>{span.clip.label}</b>
          <button type="button" onClick={() => props.onPlay(span.start)}>
            Play from here
          </button>
          {props.readOnly ? null : (
            <>
              <button
                type="button"
                aria-label="Move earlier"
                disabled={selected === 0}
                onClick={() => props.onEdit({ kind: "move", clip: span.clip.id, to: selected - 1 })}
              >
                ◀
              </button>
              <button
                type="button"
                aria-label="Move later"
                disabled={selected === spans.length - 1}
                onClick={() => props.onEdit({ kind: "move", clip: span.clip.id, to: selected + 1 })}
              >
                ▶
              </button>
              <form
                className="oc-create-trim"
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = new FormData(event.currentTarget);
                  const from = Number(form.get("in"));
                  const to = Number(form.get("out"));
                  if (Number.isFinite(from) && Number.isFinite(to)) {
                    props.onEdit({ kind: "trim", clip: span.clip.id, in: from, out: to });
                  }
                }}
              >
                <label>
                  In
                  <input
                    name="in"
                    type="number"
                    min={0}
                    max={span.clip.seconds - MIN_CLIP_SECONDS}
                    step={0.1}
                    defaultValue={span.clip.in}
                  />
                </label>
                <label>
                  Out
                  <input
                    name="out"
                    type="number"
                    min={MIN_CLIP_SECONDS}
                    max={span.clip.seconds}
                    step={0.1}
                    defaultValue={span.clip.out}
                  />
                </label>
                <button type="submit">Trim</button>
              </form>
              <button
                type="button"
                className="oc-create-delete"
                onClick={() => props.onEdit({ kind: "delete", clip: span.clip.id })}
              >
                Delete
              </button>
            </>
          )}
        </div>
      ) : null}
      {failed ? (
        <div className="oc-create-clip">
          <b title={failed.prompt}>{failed.label}</b>
          <span>{failed.error ?? "failed"}</span>
          {props.readOnly ? null : (
            <button
              type="button"
              className="oc-create-delete"
              onClick={() => props.onEdit({ kind: "delete", clip: failed.id })}
            >
              Delete
            </button>
          )}
        </div>
      ) : null}
      {timeline.exports.length > 0 ? (
        <ul className="oc-create-exportlist" aria-label="Exports">
          {timeline.exports.map((job) => (
            <li key={job.id} data-state={job.state}>
              {job.state === "ready" ? (
                <button type="button" onClick={() => props.onOpenExport(job.id)}>
                  {job.aspect} export
                </button>
              ) : (
                <span title={job.error}>
                  {job.aspect} {job.state === "rendering" ? "rendering…" : "failed"}
                </span>
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function ClipTile(props: { clip: CreateClip; picked: boolean; onClick: () => void }) {
  const { clip } = props;
  const length = clip.state === "ready" ? seconds(clip.out - clip.in) : clip.state === "recording" ? "recording" : "failed";
  return (
    <button
      type="button"
      className="oc-create-tile"
      data-state={clip.state}
      aria-pressed={props.picked}
      title={clip.error ?? clip.prompt}
      onClick={props.onClick}
    >
      {clip.thumb ? <img src={clip.thumb} alt="" /> : <i aria-hidden="true" />}
      <span>{clip.label}</span>
      <small>{length}</small>
    </button>
  );
}
