import { useEffect, useRef } from "react";

import type { Confirm } from "./confirmPress";

/** A press begun this soon after the button appears was aimed at what was there before. */
const ARM_MS = 500;

/**
 * The bot's confirm button, with what it is about in plain text. Only the caller's own click, tap or
 * key press on it counts: it takes no focus and has no shortcut. Key it by `confirm.id`, so a new
 * ask is a new button.
 */
export function ConfirmCard({ confirm, onShown, onPress }: { confirm: Confirm; onShown: () => void; onPress: () => void }) {
  const armedAt = useRef(Number.POSITIVE_INFINITY);
  /** When the pointer or key now down went down on the button. */
  const downAt = useRef<number | null>(null);

  useEffect(() => {
    // Two frames on, the button has been painted. A hidden page gets no frames, so it reports nothing.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        armedAt.current = performance.now() + ARM_MS;
        onShown();
      });
    });
    return () => cancelAnimationFrame(frame);
    // Once for each button.
  }, []);

  return (
    <section className="oc-confirm" role="alert" data-kind={confirm.kind}>
      <div className="oc-confirm-body">
        <p className="oc-confirm-summary" dir="auto">
          {confirm.summary}
        </p>
        {confirm.lines.length > 0 ? (
          <dl>
            {confirm.lines.map((line, index) => (
              <div key={index}>
                <dt>{line.label}</dt>
                <dd dir="auto">{line.text}</dd>
              </div>
            ))}
          </dl>
        ) : null}
      </div>
      <button
        type="button"
        disabled={confirm.pressed}
        onPointerDown={() => {
          downAt.current = performance.now();
        }}
        onKeyDown={(event) => {
          // A key held since before counts as down since before.
          downAt.current = event.repeat ? 0 : performance.now();
        }}
        onClick={(event) => {
          const began = downAt.current ?? performance.now();
          downAt.current = null;
          // A click a script makes is not the caller's.
          if (event.nativeEvent.isTrusted && began >= armedAt.current) onPress();
        }}
      >
        {confirm.button}
      </button>
    </section>
  );
}
