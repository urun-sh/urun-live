"use client";

import {
  type CSSProperties,
  Fragment,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { CallBar } from "./CallBar";
import { chatText } from "./callChatText";
import { useControlKeyboard, useControlPointer, useKeyTakesControl } from "./callScreenControl";
import { ConfirmCard } from "./ConfirmCard";
import { ConfirmPanel } from "./ConfirmPanel";
import type { Confirm } from "./confirmPress";
import { CreateStrip } from "./create/CreateStrip";
import type { CreateTimeline } from "./create/createTimeline";
import { type MonitorSource, ProgramMonitor } from "./create/ProgramMonitor";
import { useFaceFraming } from "./faceFrame";
import { GuestRow, KnockCard } from "./create/GuestSeat";
import { useCreateMedia } from "./create/useCreateMedia";
import {
  CHAT_MAX_CHARS,
  prewarmCall,
  startCall,
  type AgentState,
  type BrowserTab,
  type CallState,
  type HostInput,
  type CallVoice,
  type HostCall,
  type CallNotice,
  type GuestSeatState,
} from "./callHost";
import {
  captionAnchor,
  CIRCLE_D,
  BOX_H,
  BOX_W,
  CURSOR,
  DEFAULT_MARK_STYLE,
  arrowPath,
  freehandPath,
  loadMarkStyle,
  MARK_COLORS,
  MARK_STYLE_KEY,
  type MarkStyle,
  SCREEN_H,
  SCREEN_W,
  type ScreenOverlay,
  TEXT_SCALES,
  TEXT_SIZE,
} from "./screenOverlay";
import type { DesktopBridge, DesktopCommand } from "./desktop";

type Phase = "connecting" | "live" | "ended";
/** `at`: when its latest words came. */
export type Line = { who: "you" | "bot" | "other"; name?: string; text: string; at: number };
type LogLine = { id: number; kind: "step" | "action"; text: string };
/** A chat message; the caller's own is "sending" until the bot echoes its id, "failed" if the call had no socket.
 *  `other` is the other person in the Create workspace, `name` theirs. */
export type ChatMessage = {
  key: string;
  who: "you" | "bot" | "other";
  name?: string;
  text: string;
  at: number;
  state: "sending" | "sent" | "failed";
  /** A guest's message on the owner's page: the id it is sent to the bot by, and whether it has been. */
  held?: string;
  forwarded?: boolean;
};
type CallRoomProps = {
  hostUrl: string;
  /** The link's c1 call grant: the host verifies it with the botId. */
  grant: string;
  botId: string;
  botName: string;
  /** The pre-warmed bridge from the link's ?w=; the host takes it once. */
  warmId?: string;
  /** Shown when the host cannot be reached; says where calls work from. */
  unreachable?: string;
  /** Starts a new call from this page; without it the ended page says to ask for a new link. */
  onAgain?: () => void;
  /** Says `text` in the machine's own voice, for what the call cannot speak itself; "" stops it. */
  speak?: (text: string) => void;
  /** What the bot's video costs, said before it is turned on. */
  videoPrice?: string;
  /**
   * Fast mode works the caller's own Mac, in uRun Live's own window (CallBar.tsx); `price` is what a minute of it adds,
   * `perMinute` the published credits a minute of each thing the call is charged for.
   */
  ownScreen?: { price: string; perMinute: { talking: number; fastMode: number; botVideo: number } };
  /**
   * The viewer is the caller whose call this is, signed in: the bot's confirm button shows to them
   * and they can press it. Off, the page draws none and never says one was shown.
   */
  canConfirm?: boolean;
  /** The desktop app's commands, when the page runs in it (desktop.ts). */
  desktop?: DesktopBridge;
};

const CAPTION_LINES = 2;
/** The action log shows this many lines, each for this long. */
const LOG_LINES = 3;
/** A speaker quiet for this long starts a new caption line. */
const CAPTION_PAUSE_MS = 2_000;
const CREDITS_URL = "https://console.urun.sh/settings/credits";
/** The extension's words while it gets a lost call back. */
const RECONNECTING = "reconnecting…";
const LOG_LINE_MS = 12_000;
/** ⚡'s marks that are words to the caller: what it is doing or asking, and what came of it. */
const SAID_MARKS = ["fast-line", "fast-caption"];
/** A trail with no pointer before it starts this far (0-1 of the frame) below and left of its target. */
const TRAIL_FROM = 0.08;
/** A trail is gone this long after it starts (its dot and ring fade well before), reduced motion or not. */
const TRAIL_MS = 1_200;

/** The caption lines with `text` in: it grows the last line while the same speaker goes on. */
export function captionsAfter(lines: Line[], who: Line["who"], name: string | undefined, text: string): Line[] {
  const at = Date.now();
  const last = lines[lines.length - 1];
  const next =
    last && last.who === who && at - last.at < CAPTION_PAUSE_MS
      ? [...lines.slice(0, -1), { ...last, text: last.text + text, at }]
      : [...lines, { who, name, text, at }];
  return next.slice(-CAPTION_LINES);
}

/** The chat with a message from the host in: the echo of one's own `id` marks it sent. */
export function chatAfter(
  chat: ChatMessage[],
  message: { who: ChatMessage["who"]; name?: string; id?: string; text: string },
): ChatMessage[] {
  const own = message.who === "you" && message.id ? chat.findIndex((entry) => entry.key === message.id) : -1;
  if (own >= 0) return chat.map((entry, at) => (at === own ? { ...entry, state: "sent" } : entry));
  const { who, name, text } = message;
  const held = who === "other" ? message.id : undefined;
  return [...chat, { key: `${who}-${chat.length}`, who, name, text, at: Date.now(), state: "sent", held }];
}

/** The agent's pointer on the shared screen, 0-1 of its frame; `trail` is its last flight to a click. */
type Pointer = { x: number; y: number; clicks: number; trail?: Trail };
type Trail = { seq: number; fromX: number; fromY: number; x: number; y: number };

type Shape = { width: number; height: number };
type PickOption = { id: string; label: string; hint?: string };
/** The call's screen shape: the caller's own screen (it turns with it), or one they picked. */
const ASPECTS: (PickOption & { shape?: Shape })[] = [
  { id: "match", label: "Match screen", hint: "Fills this screen, turns with it" },
  { id: "9:16", label: "9:16", hint: "Portrait", shape: { width: 9, height: 16 } },
  { id: "16:9", label: "16:9", hint: "Landscape", shape: { width: 16, height: 9 } },
  { id: "1:1", label: "1:1", hint: "Square", shape: { width: 1, height: 1 } },
  { id: "4:3", label: "4:3", hint: "Classic", shape: { width: 4, height: 3 } },
];

/**
 * The Meet-style call page: the bot's tile (its avatar video when bot video is on), a self-view,
 * and mute, camera, bot-video, voice, captions and hang-up controls. Starts the call on mount with
 * the link's warmId (pre-warming here only when the link carries none). Controls render from the
 * bot's `state` ack once it sends one (schema v2); a bot that never acks renders from what the page
 * asked. The voice control shows only for a bot that lists its voices, and names the voice the bot
 * says is speaking, so a pick shows once the bot speaks in it.
 *
 * The call takes the caller's screen shape, read at join and again at every rotate and resize: the
 * avatar fills the stage (cover-framed), and the bot sizes its shared browser and asks its avatar
 * for that orientation. The aspect menu picks a shape instead (9:16, 16:9, 1:1, 4:3): the avatar
 * then shows in a frame of that shape, and the bot takes it too.
 *
 * While the bot shares its screen (a `screen` on notice, and its screen track arriving)
 * the screen fills the stage and the bot's tile and the self-view move to a filmstrip beside it;
 * the screen pinches to zoom. On a phone the stage is full-bleed and the self-view is a small tile
 * that drags to any corner, as in Meet; the screen stays on while the call is live.
 *
 * Full screen (the stage's button, the Fullscreen API) puts the shared screen, its browser bar and
 * its stage buttons on the caller's whole display; Exit full screen or Esc brings the call back.
 *
 * Take control hands the caller the bot's shared screen (a captcha, a login) until Give back; so
 * does the caller's own mouse press on the screen, or a key outside the page's controls, which then
 * lands (a bare mouse move never does). The bot's `control` notice says who drives, and the stage
 * names it; while the caller does, their clicks, drags, wheel, keys and pastes on the stage go to
 * the bot instead of zooming it. The bot takes the screen back itself when the caller, idle, talks
 * to it. On a phone a tap clicks, one
 * finger drags, two scroll, and the Keyboard button brings up the phone's keyboard.
 * While the bot's coding agent works, the stage shows it working with Pause and Stop, and an action
 * log of its steps; on its shared browser, its pointer and clicks, and the browser's tabs and URL,
 * where a tab tap puts that tab on the stage. When the agent hands the caller a step (a CAPTCHA, a
 * sign-in) a banner names it until the caller presses Done.
 *
 * Chat opens a panel beside the call (over it on a phone): the caller types or pastes text and links
 * for the bot's agent, and the bot posts links and exact strings that read badly aloud. Links open in
 * a new tab. Bot messages that arrive while the panel is closed count on the Chat button, and the
 * panel stays readable after the call ends, so a link can still be copied. In the desktop app, the
 * "control computer" bar's text arrives as a `say` command and goes out as the caller's chat.
 *
 * Create asks the bot for Create mode: it renders the shots its agent writes on the bot's video, and
 * each lands as a clip in a strip under the stage (create/CreateStrip.tsx), where the caller reorders,
 * trims, deletes and exports. Play runs the program, or an export, on the stage (ProgramMonitor) until
 * Live; the files come from the bot over the call's socket as they are asked for.
 *
 * Invite (a host with a second seat) opens the Create workspace to one other person, whose page is
 * GuestRoom: a card asks the caller to let them in, to steer or only to watch, or to deny them. Their
 * chat messages show in the caller's chat, and reach the bot only when the caller presses Send.
 *
 * ⚡ shows only for a bot that has fast mode (it sends `fast`): it turns fast mode on and off. While it
 * is on, the bot's voice session acts on its shared screen itself.
 *
 * Marks: ⚡ and the coding agent draw over the shared screen, browser or computer (circles, arrows,
 * boxes, freehand strokes, text, each with a caption), in the frame's pixels, so they scale with the
 * video. A mark stays for its duration, until cleared, or until the screen goes off (⚡'s own marks
 * also when ⚡ goes off). Before the agent clicks, its cursor flies to the spot with a trail. Nothing
 * drawn takes a tap: clicks reach the stage under it. The palette button restyles marks (a colour
 * over the agent's, a text size), kept in this browser for the caller's next calls.
 */
export function CallRoom({ hostUrl, grant, botId, botName, warmId, unreachable, onAgain, speak, videoPrice, ownScreen, canConfirm, desktop }: CallRoomProps) {
  const [phase, setPhase] = useState<Phase>("connecting");
  const [status, setStatus] = useState(warmId ? `${botName} is waiting…` : `Calling ${botName}…`);
  const [local, setLocal] = useState<CallState>({ mic: "on", camera: "off", botVideo: "off" });
  const [ack, setAck] = useState<CallState | null>(null);
  const [botStream, setBotStream] = useState<MediaStream | null>(null);
  const [selfStream, setSelfStream] = useState<MediaStream | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [captions, setCaptions] = useState(true);
  const [speaking, setSpeaking] = useState(false);
  const [micLost, setMicLost] = useState(false);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [liveSince, setLiveSince] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  /** Credits the ended screen says the call used: the published prices over the time each was on. */
  const [spent, setSpent] = useState(0);
  const [voices, setVoices] = useState<{ list: CallVoice[]; speaking: string } | null>(null);
  const [pendingVoice, setPendingVoice] = useState<string | null>(null);
  const [voiceMenu, setVoiceMenu] = useState(false);
  const [screen, setScreen] = useState<{ on: boolean; title?: string; source?: "browser" | "desktop" }>({ on: false });
  const [screenStream, setScreenStream] = useState<MediaStream | null>(null);
  const [share, setShare] = useState({ browser: false, computer: false });
  /** Null until the bot says it has fast mode. */
  const [fast, setFast] = useState<boolean | null>(null);
  const [overlays, setOverlays] = useState<ScreenOverlay[]>([]);
  /** Each mark with a duration, by id: the timer that removes it. */
  const markTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [markStyle, setMarkStyle] = useState<MarkStyle>(DEFAULT_MARK_STYLE);
  const [markMenu, setMarkMenu] = useState(false);
  const markWrap = useRef<HTMLDivElement | null>(null);
  /** The shared screen's source the marks and pointer were drawn on. */
  const screenSource = useRef<"browser" | "desktop" | undefined>(undefined);
  const [control, setControl] = useState<{ human: boolean; source?: "browser" | "desktop" }>({ human: false });
  /** The caller's own click or key took the bot's screen; it drives until the bot's `control` answer says who does. */
  const [claimed, setClaimed] = useState(false);
  const [chat, setChat] = useState<ChatMessage[]>([]);
  /** Create mode's second seat; null until the host says it has one (a hosted call page may not). */
  const [guest, setGuest] = useState<GuestSeatState | null>(null);
  const [chatOpen, setChatOpen] = useState(false);
  /** How many messages the caller has seen: all of them at the panel's last close. */
  const [chatSeen, setChatSeen] = useState(0);
  const typingField = useRef<HTMLTextAreaElement | null>(null);
  const [agent, setAgent] = useState<AgentState>("idle");
  const [log, setLog] = useState<LogLine[]>([]);
  const logSeq = useRef(0);
  const [pointer, setPointer] = useState<Pointer | null>(null);
  const [tabs, setTabs] = useState<{ list: BrowserTab[]; shown?: string; back?: boolean; forward?: boolean }>({
    list: [],
  });
  /** What the caller is typing in the browser's address bar; null shows the tab's URL. */
  const [address, setAddress] = useState<string | null>(null);
  const [handoff, setHandoff] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  /** The agent is looking at the caller's camera: the self-view says so while it does. */
  const [looking, setLooking] = useState(false);
  /** Create mode's workspace, from the bot; its strip shows while `on`. */
  const [create, setCreate] = useState<CreateTimeline | null>(null);
  const fetchMedia = useCallback((id: string) => call.current?.fetchCreateMedia(id), []);
  const createMedia = useCreateMedia(fetchMedia);
  const { add: addMedia, forget: forgetRequests } = createMedia;
  /** What the stage plays instead of the bot's video; a new `key` starts it over. */
  const [monitor, setMonitor] = useState<{ source: MonitorSource; key: number } | null>(null);
  const call = useRef<HostCall | null>(null);
  const voiceWrap = useRef<HTMLDivElement | null>(null);
  const [aspectPick, setAspectPick] = useState("match");
  const [aspectMenu, setAspectMenu] = useState(false);
  /** The caller's screen (the window's inner size), once read. */
  const [screenShape, setScreenShape] = useState<Shape | null>(null);
  /** The shared screen video's frame size, once it plays. */
  const [screenFrame, setScreenFrame] = useState<Shape | null>(null);
  const aspectWrap = useRef<HTMLDivElement | null>(null);
  const selfDrag = useCornerDrag();
  const presentMain = useRef<HTMLDivElement | null>(null);
  const fullscreen = useFullscreen(presentMain);

  const shown = ack ?? local;

  /** Every mark off the screen, with the timers that would have removed them. */
  const dropMarks = useCallback(() => {
    for (const timer of markTimers.current.values()) clearTimeout(timer);
    markTimers.current.clear();
    setOverlays([]);
  }, []);
  useEffect(() => dropMarks, [dropMarks]);

  // The caller's mark style, from their last call in this browser.
  useEffect(() => {
    setMarkStyle(loadMarkStyle(typeof localStorage === "undefined" ? undefined : localStorage));
  }, []);
  const pickMarkStyle = (next: MarkStyle) => {
    setMarkStyle(next);
    try {
      localStorage.setItem(MARK_STYLE_KEY, JSON.stringify(next));
    } catch {
      // Storage off (a private window): the style holds for this call only.
    }
  };

  const onNotice = useCallback((notice: CallNotice) => {
    switch (notice.type) {
      case "status":
        if (notice.say) speak?.(notice.text);
        return setStatus(notice.text);
      case "ready":
        speak?.("");
        setPhase("live");
        setStatus("Connected");
        return setLiveSince(Date.now());
      case "transcript":
        return setLines((current) => captionsAfter(current, notice.who, notice.name, notice.text));
      case "video-stream":
        return setBotStream(notice.stream);
      case "screen-stream":
        return setScreenStream(notice.stream);
      case "screen": {
        // Marks and the pointer are in the frame of the screen they were drawn on.
        const source = notice.on ? notice.source : undefined;
        if (source !== screenSource.current) {
          setPointer(null);
          dropMarks();
        }
        screenSource.current = source;
        return setScreen({ on: notice.on, title: notice.title, source: notice.source });
      }
      case "share":
        return setShare({ browser: notice.browser, computer: notice.computer });
      case "control":
        setClaimed(false);
        return setControl({ human: notice.human, source: notice.source });
      case "chat": {
        const name = notice.who === "other" ? `${notice.name ?? "Someone"} (guest)` : undefined;
        return setChat((current) => chatAfter(current, { who: notice.who, name, id: notice.id, text: notice.text }));
      }
      case "guest":
        return setGuest(notice);
      case "guest-said":
        return setChat((current) => current.map((entry) => (entry.held === notice.id ? { ...entry, forwarded: true } : entry)));
      case "state":
        return setAck(notice.state);
      case "voices":
        setVoices({ list: notice.voices, speaking: notice.voice });
        return setPendingVoice(null);
      case "speaking":
        return setSpeaking(notice.speaking);
      case "mic":
        return setMicLost(!notice.live);
      case "agent":
        return setAgent(notice.state);
      case "activity": {
        const id = ++logSeq.current;
        setLog((current) => [...current, { id, kind: notice.kind, text: notice.text }].slice(-LOG_LINES));
        setTimeout(() => setLog((current) => current.filter((line) => line.id !== id)), LOG_LINE_MS);
        return;
      }
      case "pointer":
        return setPointer((current) => ({
          x: notice.x,
          y: notice.y,
          clicks: (current?.clicks ?? 0) + (notice.click ? 1 : 0),
          trail: current?.trail,
        }));
      case "trail": {
        let seq = 0;
        setPointer((current) => {
          const fromX = current?.x ?? notice.x - TRAIL_FROM;
          const fromY = current?.y ?? notice.y + TRAIL_FROM;
          seq = (current?.trail?.seq ?? 0) + 1;
          return { x: notice.x, y: notice.y, clicks: current?.clicks ?? 0, trail: { seq, fromX, fromY, x: notice.x, y: notice.y } };
        });
        // Nothing of a trail stays: it goes once it has shown where the click lands.
        setTimeout(() => setPointer((current) => (current?.trail?.seq === seq ? { ...current, trail: undefined } : current)), TRAIL_MS);
        return;
      }
      case "tabs":
        return setTabs({ list: notice.tabs, shown: notice.shown, back: notice.back, forward: notice.forward });
      case "handoff":
        return setHandoff(notice.on ? (notice.reason ?? "a step on the shared screen") : null);
      case "confirm":
        return setConfirm(notice.confirm);
      case "looking":
        return setLooking(notice.on);
      case "create-timeline":
        if (!notice.timeline.on) setMonitor(null);
        return setCreate(notice.timeline);
      case "create-seek":
        // The monitor opens at the bot's time, or moves there: a new key remounts ProgramMonitor at `at`.
        return setMonitor({ source: { kind: "program", at: notice.at }, key: Date.now() });
      case "create-media":
        return addMedia(notice.id, notice.blob);
      case "create-refused": {
        // A refused file request may be asked for again.
        forgetRequests();
        const id = ++logSeq.current;
        const refusal = { id, kind: "action" as const, text: `Refused: ${notice.reason}` };
        setLog((current) => [...current, refusal].slice(-LOG_LINES));
        setTimeout(() => setLog((current) => current.filter((line) => line.id !== id)), LOG_LINE_MS);
        return;
      }
      case "fast":
        // ⚡'s own marks go with it; the coding agent's stay.
        if (!notice.on) setOverlays((current) => current.filter((mark) => mark.by === "agent"));
        return setFast(notice.on);
      case "overlay": {
        const { id, overlay } = notice;
        if (id === "*" && !overlay) return dropMarks();
        const timers = markTimers.current;
        clearTimeout(timers.get(id));
        timers.delete(id);
        if (overlay?.duration) {
          const timer = setTimeout(() => {
            timers.delete(id);
            setOverlays((current) => current.filter((mark) => mark !== overlay));
          }, overlay.duration * 1000);
          timers.set(id, timer);
        }
        return setOverlays((current) => {
          const rest = current.filter((mark) => mark.id !== id);
          return overlay ? [...rest, overlay] : rest;
        });
      }
      case "audio-blocked":
        return setAudioBlocked(true);
      case "ended":
        call.current = null;
        setPhase("ended");
        setStatus(notice.reason);
        // The clock ticks once a second: the call's length is read at its end.
        setNow(Date.now());
        if (!notice.hungUp) speak?.(notice.reason);
        setSelfStream(null);
        setBotStream(null);
        setScreen({ on: false });
        setControl({ human: false });
        setClaimed(false);
        setScreenStream(null);
        setSpeaking(false);
        setAgent("idle");
        setLog([]);
        setLooking(false);
        setPointer(null);
        dropMarks();
        screenSource.current = undefined;
        setTabs({ list: [] });
        setHandoff(null);
        setConfirm(null);
        setAudioBlocked(false);
        setVoiceMenu(false);
        setMonitor(null);
        setGuest(null);
        // No echo before the end: the bot may never have had it.
        setChat((current) =>
          current.map((message) => (message.state === "sending" ? { ...message, state: "failed" } : message)),
        );
        return;
    }
  }, [dropMarks, speak, addMedia, forgetRequests]);

  // Start once per mount: a dev double-invoked effect must not take the warmId twice.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      const warm = warmId ?? (await prewarmCall(hostUrl, grant, botId)) ?? undefined;
      call.current = startCall({ hostUrl, grant, botId, warmId: warm, unreachable, onNotice });
    })();
  }, [botId, grant, onNotice, hostUrl, warmId, unreachable]);

  useEffect(() => () => call.current?.hangUp(), []);

  useEffect(() => {
    if (phase !== "live") return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [phase]);

  // The screen stays on while the call is live (Screen Wake Lock). The browser releases the lock
  // whenever the page hides, so it is asked for again each time the page shows. A browser without
  // the API, or one that refuses (battery saver), leaves the phone's own auto-lock in charge.
  useEffect(() => {
    if (phase !== "live" || !("wakeLock" in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let done = false;
    const take = () => {
      if (document.visibilityState !== "visible" || (lock && !lock.released)) return;
      navigator.wakeLock.request("screen").then(
        (sentinel) => {
          if (done) void sentinel.release();
          else lock = sentinel;
        },
        () => undefined,
      );
    };
    take();
    document.addEventListener("visibilitychange", take);
    return () => {
      done = true;
      document.removeEventListener("visibilitychange", take);
      void lock?.release();
    };
  }, [phase]);

  // The menus close on a tap outside them or Escape.
  useDismiss(voiceMenu, voiceWrap, setVoiceMenu);
  useDismiss(aspectMenu, aspectWrap, setAspectMenu);
  useDismiss(markMenu, markWrap, setMarkMenu);

  // The caller's screen shape: read at join and again on every rotate and resize.
  useEffect(() => {
    const read = () => setScreenShape({ width: window.innerWidth, height: window.innerHeight });
    read();
    window.addEventListener("resize", read);
    window.addEventListener("orientationchange", read);
    return () => {
      window.removeEventListener("resize", read);
      window.removeEventListener("orientationchange", read);
    };
  }, []);
  const pickedShape = ASPECTS.find((aspect) => aspect.id === aspectPick)?.shape ?? null;
  const callShape = pickedShape ?? screenShape;
  // The bot takes it once its session is up (the host holds it until `ready`), and at every change.
  useEffect(() => {
    if (callShape) call.current?.setAspect(callShape.width, callShape.height);
  }, [callShape?.width, callShape?.height, phase]);

  const inCall = phase === "connecting" || phase === "live";

  // Push to talk: true while a held key has the mic unmuted, so its release mutes it again.
  const talking = useRef(false);
  function setMic(muted: boolean) {
    call.current?.mute(muted);
    setLocal((current) => ({ ...current, mic: muted ? "muted" : "on" }));
  }

  function toggleMic() {
    talking.current = false;
    setMic(shown.mic === "on");
  }

  async function toggleCamera() {
    const on = shown.camera === "off";
    try {
      const stream = (await call.current?.setCamera(on)) ?? null;
      setSelfStream(stream);
      setLocal((current) => ({ ...current, camera: on ? "on" : "off" }));
    } catch (error) {
      const none = error instanceof DOMException && error.name === "NotFoundError";
      setStatus(none ? "No camera found" : `Camera unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** The bot's video costs many times what talking does: the first press says the price, the next turns it on. */
  const videoPriceSaid = useRef(!videoPrice);
  function videoAgreed(): boolean {
    const price = `Video costs ${videoPrice}. Press again to turn it on.`;
    if (videoPriceSaid.current) {
      setStatus((current) => (current === price ? "Connected" : current));
      return true;
    }
    videoPriceSaid.current = true;
    setStatus(price);
    return false;
  }

  function toggleBotVideo() {
    const on = shown.botVideo === "off";
    if (on && !videoAgreed()) return;
    call.current?.setBotVideo(on);
    setLocal((current) => ({ ...current, botVideo: on ? "on" : "off" }));
  }

  function pickVoice(id: string) {
    setVoiceMenu(false);
    if (!voices || id === voices.speaking) return;
    // "input" copies the caller's own voice: ask before it is made.
    if (id === "input" && !window.confirm("Copy your voice? uRun's voice server makes the copy from the last 3 s you said on this call."))
      return;
    call.current?.setVoice(id);
    setPendingVoice(id);
  }

  function pickAspect(id: string) {
    setAspectMenu(false);
    setAspectPick(id);
  }

  function sendChat(text: string): boolean {
    const message = text.trim().slice(0, CHAT_MAX_CHARS);
    if (!message) return false;
    const id = call.current?.sendChat(message) ?? null;
    setChat((current) => [
      ...current,
      { key: id ?? `unsent-${current.length}`, who: "you", text: message, at: Date.now(), state: id ? "sending" : "failed" },
    ]);
    return true;
  }

  // The newest render's handler: a toggle must see the mic and ⚡ as they are now.
  const onDesktopCommand = useRef<(command: DesktopCommand) => void>(() => {});
  onDesktopCommand.current = (command) => {
    if (command.type === "say") sendChat(command.text);
    else if (command.type === "fast") {
      if (fast !== null) call.current?.setFast(!fast);
    } else if (command.action === "toggle") toggleMic();
    else if (command.action === "hold" && shown.mic === "muted") {
      talking.current = true;
      setMic(false);
    } else if (command.action === "release" && talking.current) {
      talking.current = false;
      setMic(true);
    }
  };
  useEffect(() => desktop?.onCommand((command) => onDesktopCommand.current(command)), [desktop]);

  function toggleChat(open: boolean) {
    setChatOpen(open);
    setChatSeen(chat.length);
  }
  const unread = chatOpen ? 0 : chat.slice(chatSeen).filter((message) => message.who !== "you").length;

  const elapsed = liveSince ? Math.max(0, Math.floor((now - liveSince) / 1000)) : 0;
  const clock = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`;
  const botVideoOn = shown.botVideo === "on" && botStream !== null;
  const frameFace = useFaceFraming(botVideoOn);
  const perMinute = ownScreen?.perMinute;
  const rate =
    phase === "live" && perMinute ? perMinute.talking + (fast ? perMinute.fastMode : 0) + (botVideoOn ? perMinute.botVideo : 0) : 0;
  useEffect(() => {
    if (!rate) return;
    const from = Date.now();
    return () => setSpent((total) => total + (rate * (Date.now() - from)) / 60_000);
  }, [rate]);
  const used = Math.round(spent);
  const createOn = inCall && create?.on === true;
  const monitoring = createOn && create && monitor ? { timeline: create, ...monitor } : null;
  // The monitor plays on the stage: a shared screen steps aside until Live.
  const presenting = screen.on && screenStream !== null && !monitoring;
  const driving = presenting && (control.human || claimed);
  const sendInput = useCallback((input: HostInput) => call.current?.sendInput(input), []);
  const typing = useCallback(() => typingField.current, []);
  useControlKeyboard(driving, sendInput, typing);
  // The caller's own click or key on the bot's screen takes it, as the toolbar does: control first, then the press.
  const takeWith = useCallback((input: HostInput) => {
    setClaimed(true);
    call.current?.setControl(true);
    call.current?.sendInput(input);
  }, []);
  const take = phase === "live" && presenting && !driving ? takeWith : null;
  useKeyTakesControl(take, sendInput);
  // The browser's toolbar is input like any other: using it takes control first.
  const browse = (input: HostInput) => {
    if (!driving) call.current?.setControl(true);
    call.current?.sendInput(input);
  };

  const said = SAID_MARKS.map((id) => overlays.find((mark) => mark.id === id)?.text).find(Boolean);
  const note = sentence(ownScreen && said ? said : status);
  const reconnecting = phase === "live" && status === RECONNECTING;
  /** Only uRun Live's app can take a new key; elsewhere "Call again" stays. */
  const newKey = ownScreen !== undefined && status.includes("did not accept your API key");

  // An ended call shows only why it ended.
  const botTile = phase === "ended" ? null : botVideoOn ? (
    <video
      className="oc-botvideo"
      // Cover-framed: filling the caller's screen, or the picked shape's frame on the stage; the crop follows the face.
      data-fit={pickedShape ? "frame" : "fill"}
      style={pickedShape ? ({ "--oc-ar": pickedShape.width / pickedShape.height } as CSSProperties) : undefined}
      ref={(video) => {
        if (video && video.srcObject !== botStream) video.srcObject = botStream;
        frameFace(video);
      }}
      autoPlay
      muted
      playsInline
      aria-label={`${botName} avatar video`}
    />
  ) : (
    <div className="oc-avatar" data-speaking={speaking}>
      {ownScreen ? <Icon path={WAVE} /> : <span>{botName.slice(0, 1).toUpperCase()}</span>}
    </div>
  );
  const shownTab = tabs.list.find((tab) => tab.id === tabs.shown);
  const browserShown = screen.source === "browser";
  // Marks are in the frame's pixels: the video's own size once it plays.
  const frame = screenFrame ?? { width: SCREEN_W, height: SCREEN_H };
  // The browser's own pointer shows on the browser only; a trail (the agent's next click) on either screen.
  const cursor = pointer && !driving && browserShown ? pointer : null;
  const trail = pointer && !driving ? pointer.trail : undefined;
  const handoffBanner = (
    <div className="oc-handoff" role="alert">
      <p>
        <b>{botName} needs you:</b> {handoff}
      </p>
      <button type="button" onClick={() => call.current?.handoffDone()}>
        Done
      </button>
    </div>
  );
  const ask =
    canConfirm && confirm
      ? {
          confirm,
          onShown: () => call.current?.confirmShown(confirm.id),
          onPress: () => call.current?.confirmPress(confirm.id),
        }
      : null;
  // In the Mac app the caller works in another app: the button goes in a panel over it, not in this window.
  const confirmCard = ask && !ownScreen ? <ConfirmCard key={ask.confirm.id} {...ask} /> : null;
  const stageNotes = (
    <>
      {phase === "live" && note !== "Connected" && !reconnecting ? (
        <p className="oc-note">
          {chatText(note)}
          <Fixes text={note} app={ownScreen !== undefined} />
        </p>
      ) : null}
      {ownScreen && !presenting && !botVideoOn && !reconnecting ? (
        <p className="oc-hint">
          {phase === "connecting"
            ? sentence(status)
            : phase === "live" && fast
              ? "Say what to do on this Mac, like “open my mail”. To stop me, say stop or use your mouse."
              : phase === "live" && fast === false && lines.length === 0
                ? `Say hello, or ask me anything. Turn on Fast mode and I can work on this Mac for you: ${ownScreen.price}.`
                : null}
        </p>
      ) : null}
      {phase === "live" && handoff && !presenting ? handoffBanner : null}
      {phase === "live" && agent !== "idle" ? (
        <div className="oc-agent" data-state={agent}>
          <span>{agent === "paused" ? "Paused" : "Working"}</span>
          <button
            type="button"
            aria-label={agent === "paused" ? "Resume agent" : "Pause agent"}
            title={agent === "paused" ? "Resume agent" : "Pause agent"}
            onClick={() => call.current?.controlAgent(agent === "paused" ? "resume" : "pause")}
          >
            <Icon path={agent === "paused" ? PLAY : PAUSE} />
          </button>
          <button
            type="button"
            aria-label="Stop agent"
            title="Stop agent"
            onClick={() => call.current?.controlAgent("stop")}
          >
            <Icon path={STOP} />
          </button>
        </div>
      ) : null}
      {phase === "live" && log.length > 0 && !driving ? (
        <ol className="oc-log" aria-label={`What ${botName} is doing`} aria-live="polite">
          {log.map((line) => (
            <li key={line.id} data-kind={line.kind}>
              {line.text}
            </li>
          ))}
        </ol>
      ) : null}
      {phase === "ended" ? (
        <div className="oc-ended">
          <p>{chatText(sentence(status))}</p>
          {liveSince ? <small>Call length {clock}</small> : null}
          {used > 0 ? (
            <small>
              About {used.toLocaleString("en-US")} credits (${(used / 1000).toFixed(2)}) used, plus what your agent’s model used.
            </small>
          ) : null}
          {ownScreen && (used > 0 || status === "You hung up.") && !status.includes(CREDITS_URL) ? (
            <a href={CREDITS_URL} target="_blank" rel="noopener noreferrer">
              See your credits
            </a>
          ) : null}
          <Fixes text={status} app={ownScreen !== undefined} />
          {newKey ? (
            <a className="oc-again" href="urun-live://switch-account">
              Enter a new key
            </a>
          ) : onAgain ? (
            <button type="button" className="oc-again" onClick={onAgain}>
              Call again
            </button>
          ) : (
            <small>Call links open once. Ask the bot for a new one to call again.</small>
          )}
          {chat.length > 0 && !chatOpen ? (
            <button type="button" className="oc-take-control" onClick={() => toggleChat(true)}>
              Show messages
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
  // A callback ref, so the self-view keeps its stream when the layout moves it to the filmstrip.
  // With the camera off there is nothing to show of the caller: the tile would only cover the stage.
  const selfTile = inCall && (!ownScreen || shown.camera === "on") ? (
    <aside
      className="oc-self"
      aria-label="Your video"
      data-on={shown.camera === "on" && !!selfStream}
      {...(presenting ? {} : selfDrag.props)}
    >
      {selfStream ? (
        <video
          ref={(video) => {
            if (video && video.srcObject !== selfStream) video.srcObject = selfStream;
          }}
          autoPlay
          muted
          playsInline
        />
      ) : (
        <span>You</span>
      )}
      {shown.mic === "muted" ? <Icon path={MIC_OFF} className="oc-selfmuted" /> : null}
      {looking ? (
        <span className="oc-looking" role="status" aria-label={`${botName} is looking at your camera`}>
          <Icon path={EYE} />
          Looking
        </span>
      ) : null}
    </aside>
  ) : null;

  return (
    <main
      className="oc-room"
      data-phase={phase}
      data-presenting={presenting}
      data-self={selfDrag.corner}
      data-chat={chatOpen}
      data-create={createOn}
      data-guest={guest !== null}
      data-app={ownScreen !== undefined}
    >
      <header className="oc-top">
        <span className="oc-name">{botName}</span>
        <span className="oc-conn" role="status" data-phase={reconnecting ? "connecting" : phase}>
          <i aria-hidden="true" />
          {reconnecting ? "Reconnecting…" : phase === "live" ? `Connected · ${clock}` : phase === "ended" ? "Call ended" : ownScreen ? "Connecting" : status}
        </span>
      </header>

      {presenting ? (
        <div className="oc-present">
          <div className="oc-presentmain" ref={presentMain}>
            {browserShown ? (
              <nav className="oc-tabs" aria-label={`${botName}'s browser`}>
                {tabs.list.length > 1 ? (
                  <div className="oc-tablist">
                    {tabs.list.map((tab) => {
                      const label = tab.title || pageAddress(tab.url);
                      return (
                        // A middle click closes the tab, as in a browser; its autoscroll is off.
                        <div
                          key={tab.id}
                          className="oc-tabwrap"
                          onMouseDown={(event) => {
                            if (event.button === 1) event.preventDefault();
                          }}
                          onAuxClick={(event) => {
                            if (event.button !== 1) return;
                            event.preventDefault();
                            call.current?.closeTab(tab.id);
                          }}
                        >
                          <button
                            type="button"
                            className="oc-tab"
                            aria-current={tab.id === tabs.shown ? "page" : undefined}
                            title={tab.url}
                            onClick={() => call.current?.showTab(tab.id)}
                          >
                            {label}
                          </button>
                          <button type="button" className="oc-tab-close" aria-label={`Close ${label}`} title="Close tab" onClick={() => call.current?.closeTab(tab.id)}>
                            ×
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
                <form
                  className="oc-toolbar"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (address?.trim()) browse({ kind: "browse", action: "go", text: address });
                    event.currentTarget.querySelector("input")?.blur();
                  }}
                >
                  <button
                    type="button"
                    aria-label="Back"
                    title="Back"
                    disabled={!tabs.back}
                    onClick={() => browse({ kind: "browse", action: "back" })}
                  >
                    <Icon path={BACK} />
                  </button>
                  <button
                    type="button"
                    aria-label="Forward"
                    title="Forward"
                    disabled={!tabs.forward}
                    onClick={() => browse({ kind: "browse", action: "forward" })}
                  >
                    <Icon path={FORWARD} />
                  </button>
                  <button
                    type="button"
                    aria-label="Reload"
                    title="Reload"
                    disabled={!shownTab}
                    onClick={() => browse({ kind: "browse", action: "reload" })}
                  >
                    <Icon path={RELOAD} />
                  </button>
                  <label className="oc-url" title={shownTab?.url}>
                    {address === null && shownTab?.url.startsWith("https://") ? <Icon path={LOCK} /> : null}
                    <input
                      aria-label="Address"
                      placeholder="Search or type a URL"
                      value={address ?? (shownTab ? pageAddress(shownTab.url) : "")}
                      onFocus={(event) => {
                        const field = event.currentTarget;
                        setAddress(shownTab?.url ?? "");
                        requestAnimationFrame(() => field.select());
                      }}
                      onBlur={() => setAddress(null)}
                      onChange={(event) => setAddress(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") event.currentTarget.blur();
                      }}
                      enterKeyHint="go"
                      autoCapitalize="off"
                      autoComplete="off"
                      autoCorrect="off"
                      spellCheck={false}
                    />
                  </label>
                </form>
              </nav>
            ) : null}
            <ZoomStage
              label={`${botName} is presenting`}
              control={driving ? sendInput : null}
              take={take}
              screen={
                <>
                  <video
                    className="oc-screen"
                    ref={(video) => {
                      if (video && video.srcObject !== screenStream) video.srcObject = screenStream;
                    }}
                    // The bot's frame follows the call's shape: the cursor overlay follows the frame.
                    onResize={(event) => {
                      const { videoWidth: width, videoHeight: height } = event.currentTarget;
                      if (width && height) setScreenFrame({ width, height });
                    }}
                    autoPlay
                    muted
                    playsInline
                    aria-label={`${botName}'s screen`}
                  />
                  {cursor || trail || overlays.length > 0 ? (
                    // The shared screen is fit whole in the stage, so its frame is this box. Nothing in
                    // it takes a tap (pointer-events: none): clicks reach the stage under it.
                    <div
                      className="oc-screenmap"
                      aria-hidden="true"
                      style={
                        {
                          "--oc-sar": frame.width / frame.height,
                          ...(markStyle.color ? { "--oc-mark": markStyle.color } : {}),
                        } as CSSProperties
                      }
                    >
                      {overlays.length > 0 ? (
                        <>
                          <svg
                            className="oc-overlays"
                            viewBox={`0 0 ${frame.width} ${frame.height}`}
                            preserveAspectRatio="none"
                          >
                            {overlays.map((mark) => (
                              <OverlayMark key={mark.id} mark={mark} style={markStyle} />
                            ))}
                          </svg>
                          {overlays.map((mark) =>
                            mark.text ? <MarkCaption key={mark.id} mark={mark} style={markStyle} frame={frame} /> : null,
                          )}
                        </>
                      ) : null}
                      {trail ? (
                        <Fragment key={`trail-${trail.seq}`}>
                          <svg className="oc-trail" viewBox="0 0 1 1" preserveAspectRatio="none">
                            <line
                              x1={trail.fromX}
                              y1={trail.fromY}
                              x2={trail.x}
                              y2={trail.y}
                              pathLength={1}
                              vectorEffect="non-scaling-stroke"
                            />
                          </svg>
                          <span
                            className="oc-trail-dot"
                            style={
                              {
                                left: `${trail.x * 100}%`,
                                top: `${trail.y * 100}%`,
                                "--oc-dx": trail.fromX - trail.x,
                                "--oc-dy": trail.fromY - trail.y,
                              } as CSSProperties
                            }
                          />
                          <span className="oc-aim" style={{ left: `${trail.x * 100}%`, top: `${trail.y * 100}%` }} />
                        </Fragment>
                      ) : null}
                      {cursor ? (
                        <span className="oc-cursor" style={{ left: `${cursor.x * 100}%`, top: `${cursor.y * 100}%` }}>
                          {cursor.clicks > 0 ? <i key={cursor.clicks} /> : null}
                          <svg viewBox="0 0 24 24">
                            <path d={CURSOR} />
                          </svg>
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </>
              }
            >
              <div className="oc-stage-bar">
                {phase === "live" && handoff ? (
                  handoffBanner
                ) : (
                  <p className="oc-presenting">
                    <b>
                      {driving
                        ? `You're controlling ${botName}'s ${control.source === "desktop" ? "computer" : "browser"}`
                        : `${botName} has control`}
                    </b>
                    {screen.title && !driving ? <span>{screen.title}</span> : null}
                  </p>
                )}
                <div className="oc-stage-actions">
                  {share.browser || share.computer ? (
                    <>
                      <div className="oc-markwrap" ref={markWrap}>
                        <button
                          type="button"
                          className="oc-mark-style"
                          aria-label="Mark style"
                          title="Mark style"
                          aria-expanded={markMenu}
                          onClick={() => setMarkMenu(!markMenu)}
                        >
                          <Icon path={PALETTE} />
                        </button>
                        {markMenu ? (
                          <div className="oc-markmenu" role="group" aria-label="Mark style">
                            <p>Mark colour</p>
                            <div className="oc-swatches">
                              <button
                                type="button"
                                className="oc-swatch"
                                data-auto="true"
                                aria-label="Agent's colours"
                                title="Agent's colours"
                                aria-pressed={markStyle.color === null}
                                onClick={() => pickMarkStyle({ ...markStyle, color: null })}
                              />
                              {MARK_COLORS.map(({ label, value }) => (
                                <button
                                  key={value}
                                  type="button"
                                  className="oc-swatch"
                                  aria-label={label}
                                  title={label}
                                  aria-pressed={markStyle.color === value}
                                  style={{ "--oc-swatch": value } as CSSProperties}
                                  onClick={() => pickMarkStyle({ ...markStyle, color: value })}
                                />
                              ))}
                            </div>
                            <p>Text size</p>
                            <div className="oc-textsizes">
                              {TEXT_SCALES.map(({ label, scale }) => (
                                <button
                                  key={label}
                                  type="button"
                                  aria-label={`Text size ${label}`}
                                  aria-pressed={markStyle.textScale === scale}
                                  onClick={() => pickMarkStyle({ ...markStyle, textScale: scale })}
                                >
                                  {label}
                                </button>
                              ))}
                            </div>
                          </div>
                        ) : null}
                      </div>
                      {driving ? (
                        <button
                          type="button"
                          className="oc-keyboard"
                          aria-label="Keyboard"
                          onClick={() => typingField.current?.focus()}
                        >
                          <Icon path={KEYBOARD} />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="oc-take-control"
                        data-driving={driving}
                        onClick={() => {
                          if (driving) typingField.current?.blur();
                          call.current?.setControl(!driving);
                        }}
                      >
                        {driving ? "Give back" : "Take control"}
                      </button>
                      <button
                        type="button"
                        className="oc-stop-share"
                        aria-label="Stop sharing"
                        onClick={() => {
                          if (share.browser) call.current?.setShare("browser", false);
                          if (share.computer) call.current?.setShare("computer", false);
                        }}
                      >
                        <Icon path={STOP} />
                        Stop sharing
                      </button>
                    </>
                  ) : null}
                  {fullscreen.supported ? (
                    <button
                      type="button"
                      className="oc-fullscreen"
                      data-on={fullscreen.on}
                      aria-label={fullscreen.on ? "Exit full screen" : "Full screen"}
                      title={fullscreen.on ? "Exit full screen (Esc)" : "Full screen"}
                      onClick={fullscreen.toggle}
                    >
                      <Icon path={fullscreen.on ? FULLSCREEN_EXIT : FULLSCREEN} />
                      {fullscreen.on ? <span>Exit full screen</span> : null}
                    </button>
                  ) : null}
                </div>
              </div>
              {driving ? (
                <textarea
                  ref={typingField}
                  className="oc-typing"
                  aria-label={`Type on ${botName}'s screen`}
                  autoCapitalize="off"
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                />
              ) : null}
              {stageNotes}
            </ZoomStage>
            {/* Full screen shows only what is inside this element. */}
            {fullscreen.on ? confirmCard : null}
          </div>
          <div className="oc-film">
            <section className="oc-tile" aria-label={`${botName}'s video`}>
              {botTile}
            </section>
            {selfTile}
          </div>
        </div>
      ) : (
        <>
          <section className="oc-stage" aria-label={`${botName}'s video`}>
            {botTile}
            {monitoring ? (
              <ProgramMonitor
                key={monitoring.key}
                timeline={monitoring.timeline}
                source={monitoring.source}
                media={createMedia.media}
                request={createMedia.request}
                onClose={() => setMonitor(null)}
              />
            ) : null}
            {stageNotes}
          </section>
          {selfTile}
        </>
      )}

      {createOn && create ? (
        <CreateStrip
          timeline={create}
          onPlay={(at) => setMonitor({ source: { kind: "program", at }, key: Date.now() })}
          onEdit={(op) => call.current?.editCreate(create.version, op)}
          onExport={(aspect) => call.current?.exportCreate(aspect)}
          onOpenExport={(id) => setMonitor({ source: { kind: "export", id }, key: Date.now() })}
          guest={
            guest ? (
              <GuestRow guest={guest} onInvite={() => call.current?.inviteGuest()} onRemove={() => call.current?.removeGuest()} />
            ) : null
          }
        />
      ) : null}

      {captions && inCall && lines.length > 0 ? (
        <div className="oc-captions" aria-live="polite">
          {lines.map((line, index) => (
            <p key={index}>
              <b>{line.who === "you" ? "You" : line.who === "bot" ? botName : line.name}</b> {line.text}
            </p>
          ))}
        </div>
      ) : null}

      {inCall ? (
        <nav className="oc-controls" aria-label="Call controls">
          <Control
            label={shown.mic === "on" ? "Mute" : "Unmute"}
            off={shown.mic === "muted"}
            path={shown.mic === "on" ? MIC : MIC_OFF}
            onClick={toggleMic}
          />
          {micLost ? (
            <span className="oc-miclost" role="status">
              Mic lost, reconnecting
            </span>
          ) : null}
          <Control
            label={shown.camera === "on" ? "Camera off" : "Camera on"}
            text="Camera"
            off={shown.camera === "off"}
            path={shown.camera === "on" ? CAM : CAM_OFF}
            slash={ownScreen ? false : undefined}
            onClick={() => void toggleCamera()}
          />
          <Control
            label={shown.botVideo === "on" ? "Bot video off" : "Bot video on"}
            text="Bot video"
            off={shown.botVideo === "off"}
            path={BOT}
            slash={shown.botVideo === "off"}
            onClick={toggleBotVideo}
          />
          {phase === "live" && voices ? (
            <div className="oc-voicewrap" ref={voiceWrap}>
              <PickControl
                name="Voice"
                menuLabel="Bot voice"
                icon={VOICE}
                options={voices.list}
                picked={voices.speaking}
                pending={pendingVoice}
                open={voiceMenu}
                onToggle={() => setVoiceMenu(!voiceMenu)}
                onPick={pickVoice}
              />
            </div>
          ) : null}
          {/* On the caller's own Mac the bot has no browser or computer of its own to share, and no meeting to join from. */}
          {ownScreen ? null : (
            <>
              <div className="oc-voicewrap oc-aspectwrap" ref={aspectWrap}>
                <PickControl
                  name="Shape"
                  menuLabel="Call shape"
                  icon={ASPECT}
                  options={ASPECTS}
                  picked={aspectPick}
                  pending={null}
                  open={aspectMenu}
                  onToggle={() => setAspectMenu(!aspectMenu)}
                  onPick={pickAspect}
                />
              </div>
              <Control
                label="Browser"
                off={!share.browser}
                path={BROWSER}
                slash={!share.browser}
                disabled={phase !== "live"}
                onClick={() => call.current?.setShare("browser", !share.browser)}
              />
              <Control
                label="Computer"
                off={!share.computer}
                path={COMPUTER}
                slash={!share.computer}
                disabled={phase !== "live"}
                onClick={() => call.current?.setShare("computer", !share.computer)}
              />
            </>
          )}
          <Control
            label={createOn ? "Create off" : "Create"}
            text="Create"
            off={!createOn}
            path={MOVIE}
            slash={false}
            disabled={phase !== "live"}
            onClick={() => {
              if (createOn || videoAgreed()) call.current?.setCreate(!createOn);
            }}
          />
          {fast !== null ? (
            <Control
              label={fast ? "Fast mode off" : "Fast mode on"}
              text="Fast mode"
              off={!fast}
              path={BOLT}
              slash={false}
              className="oc-fast"
              disabled={phase !== "live"}
              onClick={() => call.current?.setFast(!fast)}
            />
          ) : null}
          {ownScreen ? null : (
            <Control
              label="Join a call"
              off
              path={JOIN}
              slash={false}
              className="oc-joinbtn"
              disabled={phase !== "live"}
              onClick={() => {
                const link = window.prompt("Join a call: paste the meeting link (Google Meet). The bot leaves this call and joins that one.");
                if (link?.trim()) call.current?.joinCall(link.trim());
              }}
            />
          )}
          <Control
            label={unread > 0 ? `Chat, ${unread} new` : chatOpen ? "Close chat" : "Chat"}
            text="Chat"
            off={!chatOpen}
            path={CHAT}
            slash={false}
            badge={unread}
            className="oc-chatbtn"
            onClick={() => toggleChat(!chatOpen)}
          />
          <Control
            label={captions ? "Captions off" : "Captions on"}
            text="Captions"
            off={!captions}
            path={CC}
            slash={!captions}
            className="oc-cc"
            onClick={() => setCaptions(!captions)}
          />
          <button
            type="button"
            className="oc-btn oc-hangup"
            aria-label="Hang up"
            onClick={() => call.current?.hangUp()}
          >
            <Icon path={HANG_UP} />
            <span className="oc-btn-text" aria-hidden="true">
              Hang up
            </span>
          </button>
        </nav>
      ) : null}

      {ownScreen && phase === "live" ? (
        <CallBar
          text={sentence(reconnecting ? status : (said ?? (agent === "working" ? "working" : status === "Connected" ? "listening" : status)))}
          working={agent !== "idle"}
          muted={shown.mic === "muted"}
          onMute={toggleMic}
          onStop={() => call.current?.controlAgent("stop")}
          onHangUp={() => call.current?.hangUp()}
        />
      ) : null}

      {ask && ownScreen ? <ConfirmPanel key={ask.confirm.id} {...ask} /> : null}

      {audioBlocked && inCall ? (
        <button
          type="button"
          className="oc-unlock"
          onClick={() => {
            setAudioBlocked(false);
            void call.current?.resumeAudio();
          }}
        >
          <Icon path={SPEAKER} />
          Tap to hear {botName}
        </button>
      ) : null}

      {fullscreen.on ? null : confirmCard}

      {guest?.seat === "waiting" && inCall ? (
        <KnockCard
          guest={guest}
          botName={botName}
          onAdmit={(steer) => call.current?.admitGuest(steer)}
          onDeny={() => call.current?.removeGuest()}
        />
      ) : null}

      {chatOpen ? (
        <CallChat
          botName={botName}
          messages={chat}
          phase={phase}
          onSend={sendChat}
          onSendToBot={(id) => call.current?.sendToBot(id)}
          onClose={() => toggleChat(false)}
        />
      ) : null}
    </main>
  );
}

/** A status as a line of its own. The name uRun keeps its small u. */
const sentence = (text: string) => (text.startsWith("uRun") ? text : text.charAt(0).toUpperCase() + text.slice(1));

/** The buttons that fix what `text` says is wrong. The `urun-live://` ones are uRun Live's app's own (`app`). */
function Fixes({ text, app }: { text: string; app: boolean }) {
  const micOff = /microphone is turned off/i.test(text);
  // A rejected key also says to open the app again: a new key is what fixes that one.
  const reopen =
    micOff ||
    (!text.includes("did not accept your API key") &&
      /Screen Recording|reopen uRun Live|open uRun Live again|close uRun Live and open it again/i.test(text));
  return (
    <>
      {text.includes(CREDITS_URL) ? (
        <a className="oc-again" href={CREDITS_URL} target="_blank" rel="noopener noreferrer">
          Add credits
        </a>
      ) : null}
      {app && micOff ? (
        <a className="oc-again" href="urun-live://grant?grant=microphone">
          Open Microphone Settings
        </a>
      ) : null}
      {app && reopen ? (
        <a className="oc-again" href="urun-live://reopen">
          Reopen uRun Live
        </a>
      ) : null}
    </>
  );
}

type Corner = "top-left" | "top-right" | "bottom-left" | "bottom-right";

/** Closes a menu (`setOpen(false)`) on a tap outside `wrap` or Escape, while it is open. */
function useDismiss(open: boolean, wrap: RefObject<HTMLElement | null>, setOpen: (open: boolean) => void) {
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, wrap, setOpen]);
}

/**
 * Meet's self-view: the tile follows a dragging finger (or mouse) and, let go, snaps to the corner
 * nearest where it was dropped. Returns the corner and the props that make a tile draggable.
 */
function useCornerDrag() {
  const [corner, setCorner] = useState<Corner>("bottom-right");
  const [offset, setOffset] = useState<{ x: number; y: number } | null>(null);
  const from = useRef<{ x: number; y: number } | null>(null);
  const props = {
    "data-corner": corner,
    "data-dragging": offset !== null,
    style: offset ? { translate: `${offset.x}px ${offset.y}px` } : undefined,
    onPointerDown(event: ReactPointerEvent<HTMLElement>) {
      event.currentTarget.setPointerCapture(event.pointerId);
      from.current = { x: event.clientX, y: event.clientY };
    },
    onPointerMove(event: ReactPointerEvent<HTMLElement>) {
      if (from.current) setOffset({ x: event.clientX - from.current.x, y: event.clientY - from.current.y });
    },
    onPointerUp(event: ReactPointerEvent<HTMLElement>) {
      if (!from.current) return;
      from.current = null;
      const tile = event.currentTarget.getBoundingClientRect();
      const x = tile.left + tile.width / 2;
      const y = tile.top + tile.height / 2;
      setCorner(`${y < window.innerHeight / 2 ? "top" : "bottom"}-${x < window.innerWidth / 2 ? "left" : "right"}`);
      setOffset(null);
    },
    onPointerCancel() {
      from.current = null;
      setOffset(null);
    },
  };
  return { corner, props };
}

/**
 * Full screen for `target` (the Fullscreen API): whether this browser allows it here (an iPhone, or
 * a frame without allow="fullscreen", does not), whether `target` is full screen now, and a toggle.
 * `on` follows `fullscreenchange`, so Esc, the browser's own exit and `target` leaving the page all
 * end it.
 */
function useFullscreen(target: RefObject<HTMLElement | null>) {
  const [supported, setSupported] = useState(false);
  const [on, setOn] = useState(false);
  useEffect(() => {
    setSupported(document.fullscreenEnabled === true);
    const onChange = () => setOn(document.fullscreenElement !== null && document.fullscreenElement === target.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, [target]);
  const toggle = useCallback(() => {
    // A refusal (the browser's permission, no user gesture) leaves the layout as it is.
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void target.current?.requestFullscreen().catch(() => undefined);
  }, [target]);
  return { supported, on, toggle };
}

const ZOOM_MAX = 4;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_ZOOM = 2.5;

/** The screen's zoom, and its offset from the stage's centre in CSS pixels. */
type View = { scale: number; x: number; y: number };
type Point = { x: number; y: number };

/** `from` zoomed to `scale` about `at` (a point from the stage's centre), which stays put. */
function zoomAt(from: View, scale: number, at: Point): View {
  const k = scale / from.scale;
  return { scale, x: at.x - (at.x - from.x) * k, y: at.y - (at.y - from.y) * k };
}

/** Between 1x and ZOOM_MAX, and never panned past the screen's own edges. */
function fit(view: View, stage: DOMRect): View {
  const scale = Math.min(ZOOM_MAX, Math.max(1, view.scale));
  const maxX = ((scale - 1) * stage.width) / 2;
  const maxY = ((scale - 1) * stage.height) / 2;
  return {
    scale,
    x: Math.min(maxX, Math.max(-maxX, view.x)),
    y: Math.min(maxY, Math.max(-maxY, view.y)),
  };
}

/**
 * The presenting stage: pinch to zoom the bot's screen about the pinch (up to 4x), drag to pan it
 * while zoomed, double-tap to zoom in on a point or back out. The stage takes the touch gestures
 * itself (touch-action: none), so the page does not zoom instead; the label and notes stay put.
 * While the caller drives the screen (`control`), the stage's pointer and wheel go to the bot
 * instead, at the zoom they left it at.
 */
function ZoomStage({
  label,
  screen,
  control,
  take,
  children,
}: {
  label: string;
  screen: ReactNode;
  control: ((input: HostInput) => void) | null;
  /** While the bot drives: a mouse press on its frame takes the screen with that press. */
  take: ((input: HostInput) => void) | null;
  children: ReactNode;
}) {
  const [view, setView] = useState<View>({ scale: 1, x: 0, y: 0 });
  const pointers = useRef(new Map<number, Point>());
  const lastTap = useRef(0);
  // Driving, input goes as itself; else only a press goes, and takes the screen (moves never do).
  const drive = useControlPointer(control ?? take);

  function local(event: ReactPointerEvent<HTMLElement>, stage: DOMRect): Point {
    return { x: event.clientX - stage.left - stage.width / 2, y: event.clientY - stage.top - stage.height / 2 };
  }

  function onPointerDown(event: ReactPointerEvent<HTMLElement>) {
    // The stage's buttons: capturing their press would send their click to the stage.
    if (event.target instanceof Element && event.target.closest("button")) return;
    if (control || (take && event.pointerType !== "touch")) return drive.onPointerDown(event);
    event.currentTarget.setPointerCapture(event.pointerId);
    const stage = event.currentTarget.getBoundingClientRect();
    const at = local(event, stage);
    pointers.current.set(event.pointerId, at);
    if (pointers.current.size !== 1) return;
    if (event.timeStamp - lastTap.current > DOUBLE_TAP_MS) {
      lastTap.current = event.timeStamp;
      return;
    }
    lastTap.current = 0;
    setView((current) =>
      current.scale > 1 ? { scale: 1, x: 0, y: 0 } : fit(zoomAt(current, DOUBLE_TAP_ZOOM, at), stage),
    );
  }

  function onPointerMove(event: ReactPointerEvent<HTMLElement>) {
    if (control) return drive.onPointerMove(event);
    const before = pointers.current.get(event.pointerId);
    if (!before) return;
    const stage = event.currentTarget.getBoundingClientRect();
    const after = local(event, stage);
    const other = [...pointers.current].find(([id]) => id !== event.pointerId)?.[1];
    pointers.current.set(event.pointerId, after);
    if (!other) {
      setView((current) =>
        current.scale > 1
          ? fit({ ...current, x: current.x + after.x - before.x, y: current.y + after.y - before.y }, stage)
          : current,
      );
      return;
    }
    // Two fingers: zoom by how far they spread, about where they were, then follow their midpoint.
    const spread = Math.hypot(after.x - other.x, after.y - other.y) / Math.hypot(before.x - other.x, before.y - other.y);
    const mid = { x: (before.x + other.x) / 2, y: (before.y + other.y) / 2 };
    const moved = { x: (after.x - before.x) / 2, y: (after.y - before.y) / 2 };
    if (!Number.isFinite(spread)) return;
    setView((current) => {
      const zoomed = zoomAt(current, current.scale * spread, mid);
      return fit({ ...zoomed, x: zoomed.x + moved.x, y: zoomed.y + moved.y }, stage);
    });
  }

  function onPointerEnd(event: ReactPointerEvent<HTMLElement>) {
    pointers.current.delete(event.pointerId);
    if (control) drive.onPointerEnd(event);
  }

  return (
    <section
      className="oc-stage oc-screenstage"
      aria-label={label}
      data-zoomed={view.scale > 1}
      data-driving={!!control}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onWheel={control ? drive.onWheel : undefined}
      onContextMenu={control ? (event) => event.preventDefault() : undefined}
    >
      <div className="oc-zoom" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}>
        {screen}
      </div>
      {children}
    </section>
  );
}

/** uRun Live's mark: a voice, as on its app icon. */
const WAVE =
  "M3 11a1 1 0 0 1 2 0v2a1 1 0 0 1-2 0zM7 8a1 1 0 0 1 2 0v8a1 1 0 0 1-2 0zM11 5a1 1 0 0 1 2 0v14a1 1 0 0 1-2 0zM15 8a1 1 0 0 1 2 0v8a1 1 0 0 1-2 0zM19 11a1 1 0 0 1 2 0v2a1 1 0 0 1-2 0z";

export function Control(props: {
  label: string;
  off: boolean;
  path: string;
  slash?: boolean;
  disabled?: boolean;
  className?: string;
  /** A count shown on the button, such as unread messages; none at 0. */
  badge?: number;
  /** Its name under it in uRun Live's own window, the same on and off; the label when left out. */
  text?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={props.className ? `oc-btn ${props.className}` : "oc-btn"}
      data-off={props.off}
      data-kind={props.slash === undefined ? "alert" : "toggle"}
      aria-label={props.label}
      aria-pressed={!props.off}
      title={props.label}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      <Icon path={props.path} slash={props.slash} />
      <span className="oc-btn-text" aria-hidden="true">
        {props.text ?? props.label}
      </span>
      {props.badge ? (
        <span className="oc-badge" aria-hidden="true">
          {props.badge}
        </span>
      ) : null}
    </button>
  );
}

/** A mark's stroke is this wide at most, in screen pixels, whatever width the agent asks for. */
const MARK_STROKE_MAX = 4;
/** A caption pill's type at the agent's default size and the caller's M, in screen pixels; and its bounds. */
const PILL_PX = 12;
const PILL_MIN_PX = 11;
const PILL_MAX_PX = 22;

/** One mark's shape, in screen-frame pixels: circle centred on (x, y), arrow to (x + w, y + h), box from
 *  its top-left, freehand through its points; a text mark has no shape, only its caption. Thin, with a
 *  soft glow; ⚡'s own marks (not the agent's) fade their shape within 600 ms, and its circle is a target:
 *  a hairline ring inside corner brackets that close on it. The caller's colour, when they picked one,
 *  wins over the agent's. */
function OverlayMark({ mark, style }: { mark: ScreenOverlay; style: MarkStyle }) {
  const fleeting = mark.by !== "agent";
  const look: CSSProperties = {
    color: style.color ?? mark.color,
    strokeWidth: mark.width ? Math.min(mark.width, MARK_STROKE_MAX) : undefined,
  };
  let shape: ReactNode = null;
  switch (mark.shape) {
    case "circle": {
      const r = (mark.w ?? CIRCLE_D) / 2;
      shape = (
        <>
          <circle cx={mark.x} cy={mark.y} r={r} />
          {fleeting ? <path className="oc-brackets" d={bracketsPath(mark.x, mark.y, r)} /> : null}
        </>
      );
      break;
    }
    case "box":
      shape = <rect x={mark.x} y={mark.y} width={mark.w ?? BOX_W} height={mark.h ?? BOX_H} rx={8} />;
      break;
    case "freehand":
      shape = <path d={freehandPath(mark.points ?? [])} />;
      break;
    case "arrow": {
      const { x2, y2, head } = arrowPath(mark);
      shape = (
        <>
          <line x1={mark.x} y1={mark.y} x2={x2} y2={y2} />
          <polyline points={head} />
        </>
      );
      break;
    }
  }
  return (
    <g className="oc-mark" data-shape={mark.shape} data-fleeting={fleeting ? "true" : undefined} style={look}>
      {shape}
    </g>
  );
}

/** Four corner brackets round a circle of radius r at (x, y): the corners of the square it fits in, so
 *  they reach no lower than the circle and its caption keeps clear; each arm 40% of r long. */
function bracketsPath(x: number, y: number, r: number): string {
  const s = r;
  const a = r * 0.4;
  return [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ]
    .map(([dx, dy]) => {
      const cx = x + dx * s;
      const cy = y + dy * s;
      return `M${cx} ${cy - dy * a}L${cx} ${cy}L${cx - dx * a} ${cy}`;
    })
    .join("");
}

/** A mark's text: one short line in a small translucent pill beside its shape (never over it), or a
 *  text mark's at its point; sized by the agent's size and the caller's text scale. */
function MarkCaption({ mark, style, frame }: { mark: ScreenOverlay; style: MarkStyle; frame: Shape }) {
  const at = captionAnchor(mark, frame.height);
  const px = (PILL_PX * (mark.size ?? TEXT_SIZE) * style.textScale) / TEXT_SIZE;
  return (
    <span
      className="oc-pill"
      data-shape={mark.shape}
      data-place={at.place}
      style={
        {
          left: `${(at.x / frame.width) * 100}%`,
          top: `${(at.y / frame.height) * 100}%`,
          fontSize: `${Math.round(Math.min(PILL_MAX_PX, Math.max(PILL_MIN_PX, px)))}px`,
          ...((style.color ?? mark.color) ? { "--oc-mark": style.color ?? mark.color } : {}),
        } as CSSProperties
      }
    >
      {mark.text}
    </span>
  );
}

/**
 * The call's chat panel: messages oldest first, scrolled to the newest, and a field that sends on
 * Enter (Shift+Enter for a new line). Sending waits for the call to be live; after it, the
 * messages stay to read.
 */
export function CallChat(props: {
  botName: string;
  messages: ChatMessage[];
  phase: Phase;
  /** Who the field writes to, and what the empty chat says, when that is not the bot (a guest writes to the host). */
  to?: string;
  empty?: string;
  /** Why this caller cannot send here (a guest who only watches). */
  closed?: string;
  onSend: (text: string) => boolean;
  /** The owner sends a guest's message on to the bot. */
  onSendToBot?: (id: string) => void;
  onClose: () => void;
}) {
  const canSend = props.phase === "live" && !props.closed;
  const to = props.to ?? props.botName;
  const [draft, setDraft] = useState("");
  const list = useRef<HTMLOListElement | null>(null);

  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [props.messages.length]);

  function submit() {
    if (canSend && props.onSend(draft)) setDraft("");
  }

  return (
    <aside className="oc-chat" aria-label="In-call messages">
      <header className="oc-chat-head">
        <b>In-call messages</b>
        <button type="button" className="oc-chat-close" aria-label="Close chat" title="Close chat" onClick={props.onClose}>
          <Icon path={CLOSE} />
        </button>
      </header>
      <ol className="oc-chat-list" ref={list} aria-live="polite">
        {props.messages.length === 0 ? (
          <li className="oc-chat-empty">
            {props.empty ?? `Type or paste a link for ${props.botName}. Links ${props.botName} shares show up here.`}
          </li>
        ) : null}
        {props.messages.map((message) => {
          const { held } = message;
          return (
            <li key={message.key} className="oc-chat-msg" data-state={message.state}>
              <span className="oc-chat-meta">
                <b>{message.who === "you" ? "You" : message.who === "bot" ? props.botName : message.name}</b>
                {new Date(message.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
                {message.state === "sending" ? " · Sending…" : message.state === "failed" ? " · Not sent" : null}
                {message.forwarded ? ` · Sent to ${props.botName}` : null}
              </span>
              <p>{chatText(message.text)}</p>
              {held && !message.forwarded && props.onSendToBot ? (
                <button type="button" className="oc-chat-forward" disabled={props.phase !== "live"} onClick={() => props.onSendToBot?.(held)}>
                  Send to {props.botName}
                </button>
              ) : null}
            </li>
          );
        })}
      </ol>
      <form
        className="oc-chat-send"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <textarea
          value={draft}
          rows={Math.min(5, draft.split("\n").length)}
          maxLength={CHAT_MAX_CHARS}
          placeholder={
            props.closed ??
            (canSend
              ? `Message ${to}`
              : props.phase === "ended"
                ? "The call has ended"
                : "Chat opens once the call connects")
          }
          aria-label={`Message ${to}`}
          disabled={!canSend}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            submit();
          }}
        />
        <button
          type="submit"
          className="oc-chat-submit"
          aria-label="Send"
          title="Send"
          disabled={!canSend || !draft.trim()}
        >
          <Icon path={SEND} />
        </button>
      </form>
    </aside>
  );
}

/** A menu button (the bot's voice, the call's shape) and, when open, its options with the picked one checked. */
function PickControl(props: {
  /** What it picks, for its button's name: "Voice: Ava". */
  name: string;
  menuLabel: string;
  icon: string;
  options: PickOption[];
  picked: string;
  pending: string | null;
  open: boolean;
  onToggle: () => void;
  onPick: (id: string) => void;
}) {
  const labelOf = (id: string) => props.options.find((option) => option.id === id)?.label ?? id;
  const label = `${props.name}: ${labelOf(props.picked)}`;
  return (
    <>
      <button
        type="button"
        className="oc-btn"
        data-open={props.open}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={props.open}
        aria-busy={props.pending !== null}
        disabled={props.pending !== null}
        title={props.pending !== null ? `Changing to ${labelOf(props.pending)}…` : label}
        onClick={props.onToggle}
      >
        <Icon path={props.icon} />
        <span className="oc-btn-text" aria-hidden="true">
          {props.name}
        </span>
      </button>
      {props.open ? (
        <div className="oc-voices" role="menu" aria-label={props.menuLabel}>
          {props.options.map((option) => {
            const checked = option.id === props.picked;
            return (
              <button
                key={option.id}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                autoFocus={checked}
                className="oc-voice"
                onClick={() => props.onPick(option.id)}
              >
                <span>
                  <b>{option.label}</b>
                  {option.hint ? <small>{option.hint}</small> : null}
                </span>
                {checked ? <Icon path={CHECK} /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </>
  );
}

export function Icon({ path, slash, className }: { path: string; slash?: boolean; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
      <path d={path} fill="currentColor" />
      {slash ? <path d="M3 3 21 21" stroke="currentColor" strokeWidth="2" /> : null}
    </svg>
  );
}

// Material icons (Apache 2.0), 24x24.
const MIC =
  "M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5.3-3c0 3-2.54 5.1-5.3 5.1S6.7 14 6.7 11H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c3.28-.48 6-3.3 6-6.72h-1.7z";
const MIC_OFF =
  "M19 11h-1.7c0 .74-.16 1.43-.43 2.05l1.23 1.23c.56-.98.9-2.09.9-3.28zm-4.02.17c0-.06.02-.11.02-.17V5c0-1.66-1.34-3-3-3S9 3.34 9 5v.18l5.98 5.99zM4.27 3L3 4.27l6.01 6.01V11c0 1.66 1.33 3 2.99 3 .22 0 .44-.03.65-.08l1.66 1.66c-.71.33-1.5.52-2.31.52-2.76 0-5.3-2.1-5.3-5.1H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c.91-.13 1.77-.45 2.54-.9L19.73 21 21 19.73 4.27 3z";
const CAM =
  "M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z";
const CAM_OFF =
  "M21 6.5l-4 4V7c0-.55-.45-1-1-1H9.82L21 17.18V6.5zM3.27 2L2 3.27 4.73 6H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.21 0 .39-.08.54-.18L19.73 21 21 19.73 3.27 2z";
const BOT =
  "M20 9V7c0-1.1-.9-2-2-2h-3c0-1.66-1.34-3-3-3S9 3.34 9 5H6c-1.1 0-2 .9-2 2v2c-1.66 0-3 1.34-3 3s1.34 3 3 3v4c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2v-4c1.66 0 3-1.34 3-3s-1.34-3-3-3zM7.5 11.5c0-.83.67-1.5 1.5-1.5s1.5.67 1.5 1.5S9.83 13 9 13s-1.5-.67-1.5-1.5zM16 17H8v-2h8v2zm-1-4c-.83 0-1.5-.67-1.5-1.5S14.17 10 15 10s1.5.67 1.5 1.5S15.83 13 15 13z";
export const CC =
  "M19 4H5c-1.11 0-2 .9-2 2v12c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm-8 7H9.5v-.5h-2v3h2V13H11v1c0 .55-.45 1-1 1H7c-.55 0-1-.45-1-1v-4c0-.55.45-1 1-1h3c.55 0 1 .45 1 1v1zm7 0h-1.5v-.5h-2v3h2V13H18v1c0 .55-.45 1-1 1h-3c-.55 0-1-.45-1-1v-4c0-.55.45-1 1-1h3c.55 0 1 .45 1 1v1z";
const VOICE =
  "M9 13c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4zm6.08-7.95c.84 1.18.84 2.71 0 3.89l1.68 1.69c2.02-2.02 2.02-5.07 0-7.27l-1.68 1.69zM20.07 2l-1.63 1.63c2.77 3.02 2.77 7.56 0 10.74L20.07 16c3.9-3.89 3.91-9.95 0-14z";
const SPEAKER =
  "M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z";
const CHECK = "M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z";
const ASPECT =
  "M19 12h-2v3h-3v2h5v-5zM7 9h3V7H5v5h2V9zm14-6H3c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16.01H3V4.99h18v14.02z";
const BROWSER =
  "M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zm6.93 6h-2.95c-.32-1.25-.78-2.45-1.38-3.56 1.84.63 3.37 1.91 4.33 3.56zM12 4.04c.83 1.2 1.48 2.53 1.91 3.96h-3.82c.43-1.43 1.08-2.76 1.91-3.96zM4.26 14C4.1 13.36 4 12.69 4 12s.1-1.36.26-2h3.38c-.08.66-.14 1.32-.14 2s.06 1.34.14 2H4.26zm.82 2h2.95c.32 1.25.78 2.45 1.38 3.56-1.84-.63-3.37-1.9-4.33-3.56zm2.95-8H5.08c.96-1.66 2.49-2.93 4.33-3.56C8.81 5.55 8.35 6.75 8.03 8zM12 19.96c-.83-1.2-1.48-2.53-1.91-3.96h3.82c-.43 1.43-1.08 2.76-1.91 3.96zM14.34 14H9.66c-.09-.66-.16-1.32-.16-2s.07-1.35.16-2h4.68c.09.65.16 1.32.16 2s-.07 1.34-.16 2zm.25 5.56c.6-1.11 1.06-2.31 1.38-3.56h2.95c-.96 1.65-2.49 2.93-4.33 3.56zM16.36 14c.08-.66.14-1.32.14-2s-.06-1.34-.14-2h3.38c.16.64.26 1.31.26 2s-.1 1.36-.26 2h-3.38z";
const COMPUTER =
  "M20 18c1.1 0 1.99-.9 1.99-2L22 6c0-1.1-.9-2-2-2H4c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2H0v2h24v-2h-4zM4 6h16v10H4V6z";
const KEYBOARD =
  "M20 5H4c-1.1 0-1.99.9-1.99 2L2 17c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm-9 3h2v2h-2V8zm0 3h2v2h-2v-2zM8 8h2v2H8V8zm0 3h2v2H8v-2zm-1 2H5v-2h2v2zm0-3H5V8h2v2zm9 7H8v-2h8v2zm0-4h-2v-2h2v2zm0-3h-2V8h2v2zm3 3h-2v-2h2v2zm0-3h-2V8h2v2z";
export const HANG_UP =
  "M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.28-.7.28-.28 0-.53-.11-.71-.29L.29 13.08c-.18-.17-.29-.42-.29-.7 0-.28.11-.53.29-.71C3.34 8.78 7.46 7 12 7s8.66 1.78 11.71 4.67c.18.18.29.43.29.71 0 .28-.11.53-.29.71l-2.48 2.48c-.18.18-.43.29-.71.29-.27 0-.52-.11-.7-.28-.79-.74-1.69-1.36-2.67-1.85-.33-.16-.56-.5-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z";
const PAUSE = "M6 19h4V5H6v14zm8-14v14h4V5h-4z";
const PLAY = "M8 5v14l11-7z";
const STOP = "M6 6h12v12H6z";
const FULLSCREEN = "M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z";
const FULLSCREEN_EXIT = "M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z";
/** An eye: the agent is looking at the caller's camera. */
const EYE =
  "M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z";
/** A clapperboard. */
const MOVIE =
  "M18 4l2 4h-3l-2-4h-2l2 4h-3l-2-4H8l2 4H7L5 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V4h-4z";
/** A lightning bolt: ⚡ fast mode. */
const BOLT = "M7 2v11h3v9l7-12h-4l4-8z";
/** A person with a plus: join a meeting. */
const JOIN =
  "M8 10H5V7H3v3H0v2h3v3h2v-3h3v-2zm10 1c1.66 0 2.99-1.34 2.99-3S19.66 5 18 5c-.32 0-.63.05-.91.14.57.81.9 1.79.9 2.86s-.34 2.04-.9 2.86c.28.09.59.14.91.14zm-5 0c1.66 0 2.99-1.34 2.99-3S14.66 5 13 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm6.62 2.16c.83.73 1.38 1.66 1.38 2.84v2h3v-2c0-1.54-2.37-2.49-4.38-2.84zM13 13c-2 0-6 1-6 3v2h12v-2c0-2-4-3-6-3z";
const LOCK =
  "M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm3.1-9H8.9V6c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2z";
const BACK = "M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z";
const FORWARD = "m12 4-1.41 1.41L16.17 11H4v2h12.17l-5.58 5.59L12 20l8-8z";
const RELOAD =
  "M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z";
const PALETTE =
  "M12 3a9 9 0 0 0 0 18c.83 0 1.5-.67 1.5-1.5 0-.39-.15-.74-.39-1.01-.23-.26-.38-.61-.38-.99 0-.83.67-1.5 1.5-1.5H16c2.76 0 5-2.24 5-5 0-4.42-4.03-8-9-8zm-5.5 9c-.83 0-1.5-.67-1.5-1.5S5.67 9 6.5 9 8 9.67 8 10.5 7.33 12 6.5 12zm3-4C8.67 8 8 7.33 8 6.5S8.67 5 9.5 5s1.5.67 1.5 1.5S10.33 8 9.5 8zm5 0c-.83 0-1.5-.67-1.5-1.5S13.67 5 14.5 5s1.5.67 1.5 1.5S15.33 8 14.5 8zm3 4c-.83 0-1.5-.67-1.5-1.5S16.67 9 17.5 9s1.5.67 1.5 1.5-.67 1.5-1.5 1.5z";

/** A page's address as a browser's URL bar shows it: no scheme, no trailing slash. */
function pageAddress(url: string): string {
  return url.replace(/^https?:\/\//, "").replace(/\/$/, "");
}
export const CHAT =
  "M20 2H4c-1.1 0-1.99.9-1.99 2L2 22l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zM6 9h12v2H6V9zm8 5H6v-2h8v2zm4-6H6V6h12v2z";
const SEND = "M2.01 21 23 12 2.01 3 2 10l15 2-15 2z";
const CLOSE =
  "M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z";
