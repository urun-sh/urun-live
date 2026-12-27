// The bot's confirm button: one step it holds until the caller presses it, at most one at a time.
// `confirm {id, kind, summary, lines, button, digest, expiresInMs}` asks for it and `confirm-end {id}`
// takes it away. The page answers `confirm-shown {id}` once the button is on screen and
// `confirm-press {id, digest}` when the caller presses it, once for each id.

export type Confirm = {
  id: string;
  /** `sends`, `deletes`, `changes`, `allows` or `stops`: the button's colour only. */
  kind: string;
  summary: string;
  lines: { label: string; text: string }[];
  /** The button's words. */
  button: string;
  /** The caller has pressed it; it stays on screen, greyed, until the bot takes it away. */
  pressed: boolean;
};

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

/** A `confirm` frame's ask, or null for one that cannot be shown whole. */
function askOf(frame: Record<string, unknown>) {
  const { id, kind, summary, lines, button, digest, expiresInMs } = frame;
  if (!isText(id) || !isText(summary) || !isText(button) || !isText(digest)) return null;
  if (typeof expiresInMs !== "number" || !(expiresInMs > 0) || !Array.isArray(lines)) return null;
  const whole = lines.every(
    (line): line is { label: string; text: string } => typeof line?.label === "string" && typeof line?.text === "string",
  );
  if (!whole) return null;
  return {
    confirm: { id, kind: typeof kind === "string" ? kind : "", summary, lines, button, pressed: false },
    digest,
    expiresInMs,
  };
}

export function createConfirmPress(send: (frame: object) => void, onChange: (confirm: Confirm | null) => void) {
  let open: { confirm: Confirm; digest: string; deadline: number; shown: boolean } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pressed = new Set<string>();

  function close() {
    if (!open) return;
    open = null;
    clearTimeout(timer);
    onChange(null);
  }

  function until(expiresInMs: number) {
    clearTimeout(timer);
    timer = setTimeout(close, expiresInMs);
    return performance.now() + expiresInMs;
  }

  return {
    close,
    /** A `confirm` frame. One for the id on screen (sent again) moves its time and nothing else. */
    ask(frame: Record<string, unknown>) {
      const next = askOf(frame);
      if (open && frame.id === open.confirm.id) {
        if (!next) return;
        open.deadline = until(next.expiresInMs);
        if (open.shown) send({ type: "confirm-shown", id: open.confirm.id });
        return;
      }
      // A newer ask ends the older one, even one the page cannot show.
      if (!next) return close();
      const confirm = { ...next.confirm, pressed: pressed.has(next.confirm.id) };
      open = { confirm, digest: next.digest, deadline: until(next.expiresInMs), shown: false };
      onChange(confirm);
    },
    end(id: unknown) {
      if (open?.confirm.id === id) close();
    },
    shown(id: string) {
      if (open?.confirm.id !== id) return;
      open.shown = true;
      send({ type: "confirm-shown", id });
    },
    press(id: string) {
      // The deadline, not only the timer: a background tab's timers run late.
      if (open?.confirm.id !== id || pressed.has(id) || performance.now() >= open.deadline) return;
      pressed.add(id);
      send({ type: "confirm-press", id, digest: open.digest });
      open.confirm = { ...open.confirm, pressed: true };
      onChange(open.confirm);
    },
  };
}
