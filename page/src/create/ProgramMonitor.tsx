"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { type CreateTimeline, programSpans, seekProgram } from "./createTimeline";

/** What the monitor plays: the program from `at` seconds, or one export. */
export type MonitorSource = { kind: "program"; at: number } | { kind: "export"; id: string };

/**
 * A clip's out point counts as reached this close to it. Playback is checked every animation frame,
 * since `timeupdate` comes only every 250 ms and would play that much of a trimmed tail.
 */
const OUT_SLACK_S = 0.02;

function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/**
 * Create mode's monitor, over the stage: the program played clip after clip, each from its in point
 * to its out point, with a scrubber across the whole program; or an export, with the video's own
 * controls and a Download. Clip and export files come from the bot on request (`media` holds the
 * ones in, as object URLs); a clip not in yet shows as loading. Live goes back to the bot's video.
 */
export function ProgramMonitor(props: {
  timeline: CreateTimeline;
  source: MonitorSource;
  media: Record<string, string>;
  /** Ask the bot for a clip's or export's file; asking twice is harmless. */
  request: (id: string) => void;
  onClose: () => void;
}) {
  const { timeline, source, media, request } = props;
  const spans = useMemo(() => programSpans(timeline), [timeline]);
  const total = spans.at(-1)?.end ?? 0;
  const video = useRef<HTMLVideoElement | null>(null);
  /** Where the video goes once its clip's file is loaded. */
  const target = useRef(seekProgram(spans, source.kind === "program" ? source.at : 0));
  const [index, setIndex] = useState(target.current?.index ?? 0);
  const [at, setAt] = useState(source.kind === "program" ? source.at : 0);
  const [playing, setPlaying] = useState(true);
  const span = spans[index];
  const exportJob = source.kind === "export" ? timeline.exports.find((job) => job.id === source.id) : undefined;
  const wanted = source.kind === "export" ? source.id : spans.map((entry) => entry.clip.id).join(" ");
  const src = source.kind === "export" ? media[source.id] : span ? media[span.clip.id] : undefined;

  useEffect(() => {
    for (const id of wanted.split(" ")) if (id && !media[id]) request(id);
  }, [wanted, media, request]);

  // An edit moves the clips under the playhead: the program plays on from the same time.
  useEffect(() => seek(Math.min(at, total)), [spans]);

  useEffect(() => {
    const element = video.current;
    if (!element || !src || element.readyState < 1) return;
    if (playing) void element.play().catch(() => setPlaying(false));
    else element.pause();
  }, [playing, src]);

  useEffect(() => {
    if (!playing || !src || !span) return;
    let frame = 0;
    const check = () => {
      const element = video.current;
      const settled = element && !element.seeking && element.readyState >= 1;
      if (settled && element.currentTime >= span.clip.out - OUT_SLACK_S) {
        element.pause();
        return advance();
      }
      frame = requestAnimationFrame(check);
    };
    frame = requestAnimationFrame(check);
    return () => cancelAnimationFrame(frame);
  }, [playing, src, span, index]);

  function seek(to: number) {
    const next = seekProgram(spans, to);
    if (!next) return;
    target.current = next;
    setAt(to);
    setIndex(next.index);
    const element = video.current;
    if (element && next.index === index && element.readyState >= 1) element.currentTime = next.clipTime;
  }

  function advance() {
    const next = spans[index + 1];
    if (!next) {
      setPlaying(false);
      setAt(total);
      return;
    }
    target.current = { index: index + 1, clipTime: next.clip.in };
    setIndex(index + 1);
    setAt(next.start);
  }

  if (source.kind === "export") {
    const name = `${(timeline.title || "export").replace(/[^\w-]+/g, "-")}-${exportJob?.aspect.replace(":", "x") ?? "video"}.mp4`;
    return (
      <div className="oc-monitor" aria-label="Export">
        {src ? <video src={src} controls autoPlay playsInline /> : <p>Loading the export…</p>}
        <div className="oc-monitor-bar">
          <b>{exportJob ? `${exportJob.aspect} export` : "Export"}</b>
          {src ? (
            <a href={src} download={name}>
              Download
            </a>
          ) : null}
          <button type="button" onClick={props.onClose}>
            Live
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="oc-monitor" aria-label="Program">
      {src ? (
        <video
          ref={video}
          src={src}
          playsInline
          onLoadedMetadata={(event) => {
            const element = event.currentTarget;
            if (target.current?.index === index) element.currentTime = target.current.clipTime;
            if (playing) void element.play().catch(() => setPlaying(false));
          }}
          onTimeUpdate={(event) => {
            const element = event.currentTarget;
            if (!span || element.seeking) return;
            if (element.currentTime >= span.clip.out - OUT_SLACK_S) return advance();
            setAt(span.start + Math.max(0, element.currentTime - span.clip.in));
          }}
          onEnded={advance}
        />
      ) : (
        <p>{span ? `Loading ${span.clip.label}…` : "The program is empty."}</p>
      )}
      <div className="oc-monitor-bar">
        <button
          type="button"
          aria-label={playing ? "Pause" : "Play"}
          disabled={!span}
          onClick={() => {
            if (!playing && at >= total) seek(0);
            setPlaying(!playing);
          }}
        >
          {playing ? "Pause" : "Play"}
        </button>
        <input
          type="range"
          aria-label="Program position"
          min={0}
          max={total}
          step={0.04}
          value={Math.min(at, total)}
          onChange={(event) => seek(Number(event.target.value))}
        />
        <span>
          {clock(at)} / {clock(total)}
        </span>
        <button type="button" onClick={props.onClose}>
          Live
        </button>
      </div>
    </div>
  );
}
