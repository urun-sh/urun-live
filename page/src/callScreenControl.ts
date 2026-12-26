"use client";

import { type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent, useEffect, useRef } from "react";

import type { HostInput } from "./callHost";

/** Modifier bits of an `input` key frame (CDP's): Alt 1, Ctrl 2, Meta 4, Shift 8. */
function modifierBits(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
}

/**
 * Where a client point falls on the bot's shared screen: fractions of its video frame, from the
 * screen element (a video or canvas shown with object-fit: contain, zoomed or not). `inside` is false
 * over the letterbox, where the point is clamped to the frame's edge.
 */
export function screenPoint(
  screen: Element,
  clientX: number,
  clientY: number,
): { x: number; y: number; inside: boolean } | null {
  const video = screen instanceof HTMLVideoElement;
  const canvas = screen instanceof HTMLCanvasElement;
  const width = video ? screen.videoWidth : canvas ? screen.width : 0;
  const height = video ? screen.videoHeight : canvas ? screen.height : 0;
  const rect = screen.getBoundingClientRect();
  if (!width || !height || !rect.width || !rect.height) return null;
  const scale = Math.min(rect.width / width, rect.height / height);
  const x = (clientX - rect.left - (rect.width - width * scale) / 2) / (width * scale);
  const y = (clientY - rect.top - (rect.height - height * scale) / 2) / (height * scale);
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  return { x: clamp(x), y: clamp(y), inside: x >= 0 && x <= 1 && y >= 0 && y <= 1 };
}

/** A touch that moves this far (CSS px) is a drag, not a tap. */
const TAP_SLOP_PX = 8;
/** A wheel delta in lines (deltaMode 1), in pixels. */
const LINE_PX = 40;
/** The shared frame's height in pixels: two-finger scrolls go as wheel deltas of the frame's pixels. */
const FRAME_HEIGHT_PX = 720;

type FramePoint = { x: number; y: number };
type StageEvent = ReactPointerEvent<HTMLElement> | ReactWheelEvent<HTMLElement>;

/**
 * The stage's pointer handlers while the caller drives the bot's screen. A mouse clicks, drags and
 * hovers as itself (moves at most once a frame) and its wheel scrolls; a touch is a click when it
 * lifts without moving, a drag once it moves (a captcha's slider), and two fingers scroll.
 */
export function useControlPointer(send: ((input: HostInput) => void) | null) {
  const touches = useRef(new Map<number, FramePoint>());
  /** The touch that may still be a tap: where it went down, on the frame and on the page. */
  const pendingTap = useRef<{ id: number; at: FramePoint; clientX: number; clientY: number } | null>(null);
  const dragging = useRef<number | null>(null);
  const pressed = useRef(new Set<number>());
  const nextMove = useRef<HostInput | null>(null);
  const moveFrame = useRef(0);

  function at(event: StageEvent) {
    const screen = event.currentTarget.querySelector(".oc-screen");
    return screen ? screenPoint(screen, event.clientX, event.clientY) : null;
  }
  /** The shared frame's width over its height (16:9 until its video has a size). */
  function frameRatio(event: StageEvent) {
    const screen = event.currentTarget.querySelector(".oc-screen");
    const video = screen instanceof HTMLVideoElement && screen.videoWidth && screen.videoHeight ? screen : null;
    return video ? video.videoWidth / video.videoHeight : 16 / 9;
  }
  function flushMove() {
    cancelAnimationFrame(moveFrame.current);
    moveFrame.current = 0;
    if (nextMove.current) send?.(nextMove.current);
    nextMove.current = null;
  }
  function move(point: FramePoint) {
    nextMove.current = { kind: "pointer", action: "move", x: point.x, y: point.y, button: 0 };
    if (!moveFrame.current) moveFrame.current = requestAnimationFrame(flushMove);
  }
  const button = (event: ReactPointerEvent<HTMLElement>) => (event.button === 1 ? 1 : event.button === 2 ? 2 : 0);

  function onPointerDown(event: ReactPointerEvent<HTMLElement>) {
    const point = at(event);
    if (!send || !point) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    if (event.pointerType === "touch") {
      touches.current.set(event.pointerId, point);
      if (touches.current.size === 1 && point.inside) {
        pendingTap.current = { id: event.pointerId, at: point, clientX: event.clientX, clientY: event.clientY };
        return;
      }
      // A second finger: the gesture scrolls, so the first finger's tap or drag ends here.
      pendingTap.current = null;
      if (dragging.current !== null) {
        flushMove();
        send({ kind: "pointer", action: "up", x: point.x, y: point.y, button: 0 });
        dragging.current = null;
      }
      return;
    }
    if (!point.inside) return;
    flushMove();
    pressed.current.add(button(event));
    send({ kind: "pointer", action: "down", x: point.x, y: point.y, button: button(event) });
  }

  function onPointerMove(event: ReactPointerEvent<HTMLElement>) {
    const point = at(event);
    if (!send || !point) return;
    if (event.pointerType !== "touch") return move(point);
    const before = touches.current.get(event.pointerId);
    if (!before) return;
    touches.current.set(event.pointerId, point);
    if (touches.current.size >= 2) {
      // Each finger carries half the scroll; dragging content up scrolls down, as on the phone. The
      // frame's width in pixels follows its shape (the call's: portrait on a phone held upright).
      const dy = ((before.y - point.y) * FRAME_HEIGHT_PX) / 2;
      const dx = ((before.x - point.x) * FRAME_HEIGHT_PX * frameRatio(event)) / 2;
      send({ kind: "wheel", x: point.x, y: point.y, dx, dy });
      return;
    }
    const tap = pendingTap.current;
    if (tap?.id === event.pointerId) {
      if (Math.hypot(event.clientX - tap.clientX, event.clientY - tap.clientY) < TAP_SLOP_PX) return;
      send({ kind: "pointer", action: "down", x: tap.at.x, y: tap.at.y, button: 0 });
      pendingTap.current = null;
      dragging.current = event.pointerId;
    }
    if (dragging.current === event.pointerId) move(point);
  }

  function onPointerEnd(event: ReactPointerEvent<HTMLElement>) {
    const point = at(event);
    touches.current.delete(event.pointerId);
    if (!send || !point) return;
    if (event.pointerType === "touch") {
      const tap = pendingTap.current;
      if (tap?.id === event.pointerId && event.type === "pointerup") {
        send({ kind: "pointer", action: "down", x: tap.at.x, y: tap.at.y, button: 0 });
        send({ kind: "pointer", action: "up", x: tap.at.x, y: tap.at.y, button: 0 });
      } else if (dragging.current === event.pointerId) {
        flushMove();
        send({ kind: "pointer", action: "up", x: point.x, y: point.y, button: 0 });
        dragging.current = null;
      }
      if (tap?.id === event.pointerId) pendingTap.current = null;
      return;
    }
    if (!pressed.current.delete(button(event))) return;
    flushMove();
    send({ kind: "pointer", action: "up", x: point.x, y: point.y, button: button(event) });
  }

  function onWheel(event: ReactWheelEvent<HTMLElement>) {
    const point = at(event);
    if (!send || !point) return;
    const scale = event.deltaMode === 1 ? LINE_PX : 1;
    send({ kind: "wheel", x: point.x, y: point.y, dx: event.deltaX * scale, dy: event.deltaY * scale });
  }

  return { onPointerDown, onPointerMove, onPointerEnd, onWheel };
}

/** Keys a phone keyboard types through `beforeinput` rather than a usable keydown. */
const TYPED_KEYS = new Set(["Backspace", "Enter", "Unidentified", "Process"]);

/**
 * While the caller drives the bot's screen (`active`), their keyboard drives it too: every key goes
 * to the bot instead of the page, and a paste goes as text. A phone has no keyboard until one is
 * asked for: `typing` is the hidden field its Keyboard button focuses, whose typing (insertText,
 * Backspace, Enter) goes as the matching frames.
 */
export function useControlKeyboard(
  active: boolean,
  send: (input: HostInput) => void,
  typing: () => HTMLTextAreaElement | null,
) {
  useEffect(() => {
    if (!active) return;
    const field = typing();
    const inField = (event: Event) => field !== null && event.target === field;
    // The page's own fields (the browser's address bar, the call chat) keep their keys and pastes.
    const inPageField = (event: Event) =>
      event.target instanceof Element && event.target !== field && event.target.closest("input, textarea, [contenteditable]") !== null;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || inPageField(event)) return;
      // Typing in the phone's field comes through beforeinput; shortcuts and arrows still come here.
      const typed = TYPED_KEYS.has(event.key) || ([...event.key].length === 1 && !event.ctrlKey && !event.metaKey);
      if (inField(event) && typed) return;
      // Ctrl/Cmd+V pastes the caller's own clipboard, as text (the paste event below).
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") return;
      event.preventDefault();
      const action = event.type === "keydown" ? "down" : "up";
      send({ kind: "key", action, key: event.key, code: event.code, mods: modifierBits(event) });
    };
    const onPaste = (event: ClipboardEvent) => {
      if (inPageField(event)) return;
      const text = event.clipboardData?.getData("text/plain");
      event.preventDefault();
      if (text) send({ kind: "text", text: text.slice(0, 2000) });
    };
    const press = (key: string) => {
      send({ kind: "key", action: "down", key, code: key, mods: 0 });
      send({ kind: "key", action: "up", key, code: key, mods: 0 });
    };
    const onBeforeInput = (event: InputEvent) => {
      event.preventDefault();
      if (event.inputType === "insertText" && event.data) send({ kind: "text", text: event.data });
      else if (event.inputType === "deleteContentBackward") press("Backspace");
      else if (event.inputType === "insertLineBreak" || event.inputType === "insertParagraph") press("Enter");
    };
    // A phone keyboard's composition (autocorrect, CJK) commits its text at the end.
    const onCompositionEnd = (event: CompositionEvent) => {
      if (event.data) send({ kind: "text", text: event.data });
      if (field) field.value = "";
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKey, true);
    window.addEventListener("paste", onPaste, true);
    field?.addEventListener("beforeinput", onBeforeInput);
    field?.addEventListener("compositionend", onCompositionEnd);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKey, true);
      window.removeEventListener("paste", onPaste, true);
      field?.removeEventListener("beforeinput", onBeforeInput);
      field?.removeEventListener("compositionend", onCompositionEnd);
    };
  }, [active, send, typing]);
}

/** Keys that never take the bot's screen: bare modifiers, and the page's own Escape (leaves full screen) and Tab (moves focus). */
const PAGE_KEYS = new Set(["Escape", "Tab", "Shift", "Control", "Alt", "Meta", "CapsLock", "Fn", "Unidentified", "Process"]);

/**
 * While the bot's screen is shown and the bot drives it (`take`), a key the caller presses outside
 * the page's own controls takes the screen with that key: `take` sends it, and the bot takes control
 * before it lands. Browser shortcuts (Ctrl, Cmd, Alt) stay the page's. The key's release goes with
 * `send` unless control arrived first, when useControlKeyboard sends it.
 */
export function useKeyTakesControl(take: ((input: HostInput) => void) | null, send: (input: HostInput) => void) {
  useEffect(() => {
    if (!take) return;
    const taken = new Set<string>();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.repeat || event.ctrlKey || event.metaKey || event.altKey || PAGE_KEYS.has(event.key)) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, select, button, a, [contenteditable], [role=button]")) return;
      event.preventDefault();
      taken.add(event.code);
      take({ kind: "key", action: "down", key: event.key, code: event.code, mods: modifierBits(event) });
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (!taken.delete(event.code)) return;
      event.preventDefault();
      send({ kind: "key", action: "up", key: event.key, code: event.code, mods: modifierBits(event) });
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
    };
  }, [take, send]);
}
