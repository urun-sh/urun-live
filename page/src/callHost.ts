// In-page call to a bot through its call host over WS /voice/call, bridge schema v2. JSON text is
// signaling and the bot's control frames. `state` is the bot's ack of mute / video-enable that the
// page renders from. `voices` lists the voices the bot can speak and the one speaking; a `voice`
// pick is acked by the next `voices`. A bot that never sends `voices` has no voice choice.
//
// Audio takes exactly one path each way: the voice session's room, else the peer, else the socket.
// With a host that offers no peer, from `ready` until a room carries the voice (and again whenever it
// stops), the mic goes up and the bot's voice comes down on the socket as binary PCM16 mono 24 kHz.
// The page says so once it gives up waiting for the room.
//
// Rooms first: the bot's voice, the mic and its shared screen run through the voice session's own
// room, and its avatar through the avatar's room (below). The host still offers one WebRTC peer
// for every stream, `{type: "rtc.offer", sdp, iceServers, camera}`, and the page holds that offer,
// answering it with `rtc.answer` only as the fallback: when a stream the bot sends does not run
// direct within DIRECT_JOIN_MS of when it should (DIRECT_LOST_MS once it ran direct), when the
// bot's `ready {rooms: false}` says its session has no room of its own (answered at once), or
// when the caller takes the shared screen, whose control frames ride only the peer. A peer once
// answered stays, and the hang-up report names why it was (`fallback`). While no peer runs, the
// camera goes to the bot as `camera {mime, data}` JPEG stills on the socket (cameraStills.ts).
//
// On the peer, the bot's voice (Opus), its avatar (H.264) and the mic ride it, and captions come on
// its "captions" data channel (or the socket when that channel is full). `camera` is the mid of a
// transceiver the page sends its camera on (for the bot to look at); with the camera off it sends
// nothing. `iceServers` carries the host's TURN relay, so the peer connects from any network. A
// peer that does not connect within RTC_CONNECT_MS ends the call.
// A peer whose path drops later keeps the socket and asks the host for an ICE restart (`rtc.restart`, which
// the host answers with an `rtc.offer` carrying `restart: true`, then its new TURN relays as
// `{type: "rtc.candidate", candidate}`), every RTC_RESTART_MS, and ends the call only after
// RTC_RECOVER_MS without media. Ending the call, the page sends `{type: "rtc.report", reason,
// stats}`, a getStats summary of the peer (when it has one) and `fallback`, that the host logs.
//
// Screen share: the start frame says `screen: true`, so the host adds a second video track to its offer
// whose stream id is "screen" (the bot's browser or desktop); it comes up as `screen-stream`, not
// `video-stream`. `{type: "screen", on, title?, source?}` starts and stops the share.
//
// Control: `{type: "control", human}` takes the bot's shared screen (true) or gives it back; the bot
// answers with `control {human, source?}`. While the caller has it, `input` frames drive it: points
// are fractions of the shared video frame, keys are KeyboardEvent key/code with modifier bits
// Alt 1, Ctrl 2, Meta 4, Shift 8; `browse` is the browser toolbar: `go` with the address bar's text,
// `back`, `forward`, `reload`. Both ride the peer's "control" data channel, so taking the screen
// answers the peer if the page has not yet; a host that offers no peer takes them on the socket.
//
// Avatar direct: a bot on participant tokens also sends `avatar {url, token, gen, room, expiresAt}`
// and `avatar-voice {on}`; the page then plays the avatar from its own room (avatarRoom.ts) instead of
// the peer's avatar track, and answers `avatar-direct {room, on}`.
//
// Session room: a bot whose voice session's own room takes a second connection sends `room {url,
// token, gen, room, expiresAt}`; the page joins it (sessionRoom.ts), plays the bot's shared screen
// from it instead of the peer's screen track (`screen-direct {room, on}`), and moves the voice there
// too: the mic goes up and the session's voice comes down through the room instead of the peer
// (`voice-direct {room, on}`, answered by `session-voice {on}`).
//
// Chat: `{type: "chat", id, text}` is the caller's typed message, on the socket (ordered and
// reliable, never dropped like a full data channel). The bot echoes it as `chat {who: "you", id,
// text}` once its agent has it, and posts its own (links, code) as `chat {who: "bot", text}`.
//
// Create mode (create/createTimeline.ts): `{type: "create", on}` turns it on or off; the bot answers
// with `timeline`, its whole workspace, again after every change. `create-play {id}` asks for a
// clip's or export's mp4, which arrives as `clip-data` chunks on the socket; `create-edit {version,
// op}` and `create-export {aspect}` change the workspace, and a stale or bad edit is answered with
// `create-refused`. `create-seek {clip, clipTime, at}` (bot to page) moves the program's playhead to `at`, `clipTime`
// into `clip`; the monitor opens there, or moves there if it is already open.
//
// Screen shape: `{type: "aspect", width, height}` is the caller's screen shape as a ratio (the call's stage, or
// the shape picked in the aspect menu), sent at every `ready` and again at every change: the bot sizes its shared
// browser to it and asks its avatar's video for the matching orientation.
//
// ⚡ Fast mode: a bot that has it sends `{type: "fast", on}` after `ready` and after every change;
// `{type: "fast", on}` from the page asks for it. While it is on, the voice session acts on the shared
// screen itself.
//
// Marks: `overlay {id, shape, x?, y?, w?, h?, points?, text?, style?: {color?, size?, width?}, duration?, by?}`
// draws on the shared screen (browser or computer), from ⚡ or from the coding agent's `overlay` tool
// (`by: "agent"`, kept when ⚡ goes off): points are pixels of the shared screen's frame, `duration`
// seconds, `shape: "clear"` removes `id` (`"*"`: every mark). `trail {x, y}` (0-1 of the frame) is where
// the agent is about to click: the page's cursor flies there with a trail.
//
// Confirm button (confirmPress.ts): `confirm` and `confirm-end` from the bot ask for it and take it away;
// `confirm-shown` and `confirm-press` from the page say it is on screen and that the caller pressed it.
//
// Second seat (the `/urun-live page` host only; src/page-guest.ts, never the bridge): the owner's page
// sends `guest-invite`, `guest-admit {steer}`, `guest-remove` and `guest-say {id}`; the host answers
// with `guest {seat, ...}`, a guest's `chat {who: "other", name, id, text}` and `guest-said {id}`.
// A guest's own page speaks to the same host through guestHost.ts.

import { type AvatarRoom, browserReceivesH264, joinAvatarRoom, roomGrantOf, sameLeg } from "./avatarRoom";
import { cameraStills } from "./cameraStills";
import {
  type CreateAspect,
  type CreateEditOp,
  type CreateMedia,
  type CreateTimeline,
  MediaAssembler,
  timelineOf,
} from "./create/createTimeline";
import { type Confirm, createConfirmPress } from "./confirmPress";
import { micFrames } from "./micFrames";
import { MARK_SHAPES, MAX_POINTS, type MarkShape, type ScreenOverlay } from "./screenOverlay";
import { joinSessionRoom, type SessionRoom } from "./sessionRoom";
import { socketAudio } from "./socketAudio";

/** Why the microphone did not start, by the browser's error name. */
const MIC_PROBLEMS: Record<string, string> = {
  NotAllowedError: "Your microphone is turned off for uRun Live. Turn it on in your computer's privacy settings, then call again.",
  NotFoundError: "No microphone was found. Connect one, then call again.",
  NotReadableError: "Your microphone could not be opened. Close other apps that use it, then call again.",
};
const UNREACHABLE = "Could not reach the call host.";
/** Shown once no room took the call's audio and no peer can: it stays on the socket. */
const NO_ROOM = "No direct audio connection. Sound goes over the call connection instead.";
/** The bot looks at one camera still every 3 s, so a small, slow stream is plenty. */
const CAMERA_W = 640;
const CAMERA_H = 480;
const CAMERA_FPS = 5;
const CAMERA_BITRATE = 300_000;
/** Covers a TURN allocation on a slow network; past it the call has no media. */
const RTC_CONNECT_MS = 15_000;
/** A disconnected path often comes back by itself; a failed one is restarted at once. */
const RTC_DISCONNECTED_MS = 2000;
/** Covers a restart's answer, the host's new TURN allocation and the checks over it. */
const RTC_RESTART_MS = 10_000;
/** Past this without media the call ends, though the socket still holds. */
const RTC_RECOVER_MS = 30_000;
/** Covers a cold room join: the grant after `ready`, the leg, the mic and the bot's answer. */
const DIRECT_JOIN_MS = 10_000;
/** A leg that ran direct and dropped gets this long to come back before the peer takes over. */
const DIRECT_LOST_MS = 3000;
/** The host takes no trickled candidates: the answer waits this long at most for the page's own. */
const RTC_GATHER_MS = 2000;
/** A report that cannot be read this fast is not worth holding the hang-up for. */
const RTC_REPORT_MS = 1000;

/** Streams of the bot's the page plays from a room, each answering the peer when it does not. */
type DirectKind = "voice" | "avatar" | "screen";

/** The bot cuts a longer message; the page cuts it first, so what it shows is what was sent. */
export const CHAT_MAX_CHARS = 4000;
/** The host passes the bot no larger frame from the page. */
const PAGE_FRAME_MAX_BYTES = 16 * 1024;
/** A camera still's frame around its data. */
const CAMERA_FRAME_OVERHEAD = 64;
const SPEAKING_POLL_MS = 150;
/** Mean power of received audio (audioLevel² ≈ 0.02²) above which the bot is speaking. */
const SPEAKING_POWER = 0.0004;

export type CallState = { mic: "on" | "muted"; camera: "on" | "off"; botVideo: "on" | "off" };

/** One voice the bot can speak: `id` goes back in a `voice` pick, `label` and `hint` are shown. */
export type CallVoice = { id: string; label: string; hint?: string };

/** One tab of the bot's shared browser. */
export type BrowserTab = { id: string; title: string; url: string };

export type AgentState = "idle" | "working" | "paused";

export type { ScreenOverlay } from "./screenOverlay";

export type CallNotice =
  | { type: "ready"; sessionId?: string }
  /** `say`: worth saying aloud too, while no voice is on the call yet. */
  | { type: "status"; text: string; say?: boolean }
  /** `other`: the other person in the Create workspace (their name in `name`), as a guest hears the owner. */
  | { type: "transcript"; who: "you" | "bot" | "other"; name?: string; text: string }
  /** The bot's avatar as a WebRTC track while it flows; null when it stops. */
  | { type: "video-stream"; stream: MediaStream | null }
  /** The bot's shared screen as a WebRTC track while it flows; null when it stops. */
  | { type: "screen-stream"; stream: MediaStream | null }
  /** The bot starts (on) or stops sharing its screen; `title` names the page or window. `own`: the
   *  shown desktop is the screen the caller's desktop app runs on, this size (its pixels or points);
   *  `overlay` says a see-through window can show on it. */
  | { type: "screen"; on: boolean; title?: string; source?: "browser" | "desktop"; own?: { width: number; height: number; overlay: boolean } }
  /** What the bot is actually sharing; both false until the first frame and whenever off. */
  | { type: "share"; browser: boolean; computer: boolean }
  /** Who drives the shared screen: the caller (human) or the bot. */
  | { type: "control"; human: boolean; source?: "browser" | "desktop" }
  /** A chat message: the bot's own, the caller's echoed back (`id` from sendChat) once delivered, or the
   *  other person's in the Create workspace (`who: "other"`, their name in `name`). A guest's carries the
   *  `id` the owner sends it to the bot by (sendToBot); it reaches the bot no other way. */
  | { type: "chat"; who: "you" | "bot" | "other"; name?: string; id?: string; text: string }
  /** Create mode's second seat (a host that has one says so once there is a workspace). */
  | ({ type: "guest" } & GuestSeatState)
  /** The guest's message `id` is now with the bot. */
  | { type: "guest-said"; id: string }
  | { type: "state"; state: CallState }
  | { type: "voices"; voices: CallVoice[]; voice: string }
  | { type: "speaking"; speaking: boolean }
  /** The caller's mic: lost (false) when the device ended it, until the device's next mic is up. */
  | { type: "mic"; live: boolean }
  /** The bot's coding agent: working, paused from the call, or idle. */
  | { type: "agent"; state: AgentState }
  /** A line for the action log: a step the agent narrated, or its input on the shared browser. */
  | { type: "activity"; kind: "step" | "action"; text: string }
  /** The agent's pointer on the shared browser, 0-1 of the page; `click` when it pressed there. */
  | { type: "pointer"; x: number; y: number; click: boolean }
  /** The shared browser's tabs, the one on the stage (none when the browser is off), and its history. */
  | { type: "tabs"; tabs: BrowserTab[]; shown?: string; back: boolean; forward: boolean }
  /** The agent hands the caller a step on the shared screen (on), until they press Done (off). */
  | { type: "handoff"; on: boolean; reason?: string }
  /** The agent looks at the caller's camera (on), for a few seconds after each picture it takes (off). */
  | { type: "looking"; on: boolean }
  /** Create mode's workspace, after every change. */
  | { type: "create-timeline"; timeline: CreateTimeline }
  /** A clip's or export's mp4, whole, once its last chunk is in. */
  | ({ type: "create-media" } & CreateMedia)
  /** The bot refused a Create edit or request (a stale version, a clip that is gone). */
  | { type: "create-refused"; reason: string }
  /** The bot moves the program's playhead to `at` seconds: `clipTime` into `clip`. */
  | { type: "create-seek"; clip: string; clipTime: number; at: number }
  /** ⚡ fast mode is on or off; a bot that never sends it has no fast mode. */
  | { type: "fast"; on: boolean }
  /** The bot's confirm button, as it should show now; null takes it away. */
  | { type: "confirm"; confirm: Confirm | null }
  /** A mark on the shared screen, or the mark `id` cleared (`overlay` null; id "*" clears every mark). */
  | { type: "overlay"; id: string; overlay: ScreenOverlay | null }
  /** The agent is about to click at (x, y), 0-1 of the shared screen's frame. */
  | { type: "trail"; x: number; y: number }
  /** The browser holds audio until a tap: call resumeAudio() from a click handler. */
  | { type: "audio-blocked" }
  /** `hungUp`: the caller ended it from this page. */
  | { type: "ended"; reason: string; hungUp?: boolean };

/** The guest seat as the owner's page shows it: no invite, an open one, someone asking, someone in. */
export type GuestSeatState = {
  seat: "none" | "invited" | "waiting" | "joined";
  /** The invite link, while the invite is open. */
  link?: string;
  /** The link opens from another machine, not only the owner's. */
  remote?: boolean;
  /** The guest's own name for themselves, unverified. */
  name?: string;
  /** Who the owner's Tailscale says they are. */
  login?: string;
  /** Joined: they may edit, export and write in the chat; else they watch. */
  steer?: boolean;
};

/** The caller's input on the bot's shared screen; `x`, `y` are 0..1 across the shared video frame. */
export type HostInput =
  | { kind: "pointer"; action: "down" | "up" | "move"; x: number; y: number; button: 0 | 1 | 2 }
  | { kind: "wheel"; x: number; y: number; dx: number; dy: number }
  | { kind: "key"; action: "down" | "up"; key: string; code: string; mods: number }
  | { kind: "text"; text: string }
  | { kind: "browse"; action: "go"; text: string }
  | { kind: "browse"; action: "back" | "forward" | "reload" };

export type CallHostOptions = {
  hostUrl: string;
  grant: string;
  botId: string;
  /** The host's pre-warmed bridge (POST /voice/prewarm); the start frame attaches to it. */
  warmId?: string;
  /** Shown when the host cannot be reached; says where calls work from. */
  unreachable?: string;
  onNotice: (notice: CallNotice) => void;
};

export type HostCall = {
  mute(muted: boolean): void;
  /** Camera on: resolves with the local stream for the self-view; off resolves null. */
  setCamera(on: boolean): Promise<MediaStream | null>;
  setBotVideo(on: boolean): void;
  /** Ask the bot to speak in voice `id`; it answers with `voices` once the voice speaks. */
  setVoice(id: string): void;
  resumeAudio(): Promise<void>;
  /** Ask the bot to turn its browser or computer share on or off; it answers with `share`. */
  setShare(target: "browser" | "computer", on: boolean): void;
  /** Take the bot's shared screen (true) or give it back; it answers with `control`. */
  setControl(human: boolean): void;
  /** The caller's input on the shared screen, while they have control. */
  sendInput(input: HostInput): void;
  /** Pause, resume or stop the bot's coding agent; it answers with `agent`. */
  controlAgent(action: "pause" | "resume" | "stop"): void;
  /** Put tab `id` of the shared browser on the stage. */
  showTab(id: string): void;
  /** Close tab `id` of the shared browser; the browser keeps a page open. */
  closeTab(id: string): void;
  /** The caller finished the step the agent handed them. */
  handoffDone(): void;
  /** The caller's screen shape (a ratio): the bot sizes its shared browser and its avatar to it. */
  setAspect(width: number, height: number): void;
  /** Turn Create mode on or off; the bot answers with `create-timeline`. */
  setCreate(on: boolean): void;
  /** Turn ⚡ fast mode on or off; the bot answers with `fast`. */
  setFast(on: boolean): void;
  /** The confirm button `id` is on screen. */
  confirmShown(id: string): void;
  /** The caller pressed the confirm button `id`; only the first press goes to the bot. */
  confirmPress(id: string): void;
  /** Move the bot into the meeting at `url` (a Google Meet link); this call ends when it goes. */
  joinCall(url: string): void;
  /** Ask for a ready clip's or export's mp4; it comes as `create-media`. */
  fetchCreateMedia(id: string): void;
  /** One edit of the workspace at `version`, the one the page shows. */
  editCreate(version: number, op: CreateEditOp): void;
  /** Render the program to an mp4 in `aspect`; it shows in the timeline's exports. */
  exportCreate(aspect: CreateAspect): void;
  /** Send a chat message; returns its id (echoed back in the `chat` notice once the bot has it), or
   *  null when the call is not connected or the message is past what the host passes on. */
  sendChat(text: string): string | null;
  /** Open a guest invite to the Create workspace (a new one puts out the last); the host answers with `guest`. */
  inviteGuest(): void;
  /** Let in the guest who is asking, to steer or only to watch. */
  admitGuest(steer: boolean): void;
  /** Refuse or remove the guest, and close the invite. */
  removeGuest(): void;
  /** Send the bot the guest's chat message `id`, as the guest's. */
  sendToBot(id: string): void;
  hangUp(): void;
};

/**
 * Ask the host to call the bot into its bridge now, so it is already waiting when the page joins.
 * Null when this host has no pre-warm (404/405) or cannot be reached: the start frame then calls
 * the bot itself, as before.
 */
export async function prewarmCall(
  hostUrl: string,
  grant: string,
  botId: string,
): Promise<string | null> {
  const response = await fetch(`${hostUrl.replace(/\/$/, "")}/voice/prewarm`, {
    method: "POST",
    headers: { authorization: `Bearer ${grant}`, "content-type": "application/json" },
    body: JSON.stringify({ botId }),
  }).catch(() => null);
  if (!response?.ok) return null;
  const data = (await response.json().catch(() => ({}))) as { warmId?: unknown };
  return typeof data.warmId === "string" && data.warmId ? data.warmId : null;
}

/** The offer's ICE servers, keeping only well-formed entries. */
function iceServersOf(value: unknown): RTCIceServer[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (server): server is RTCIceServer =>
      typeof server === "object" &&
      server !== null &&
      (typeof server.urls === "string" || Array.isArray(server.urls)),
  );
}

export function startCall(options: CallHostOptions): HostCall {
  const { hostUrl, grant, botId, warmId, onNotice, unreachable = UNREACHABLE } = options;
  let ended = false;
  let opened = false;
  let stream: MediaStream | null = null;
  /** The mic's copy for the session room: out of the room while ⚡ fast mode is on (the bot's Sense
   *  front door hears the mic over the peer then, and the hub takes the bot's audio only while no
   *  browser publishes), silent while the mic is muted. */
  let roomMic: MediaStreamTrack | null = null;
  let micMuted = false;
  /** A host with no peer: the mic's frames, sent to the bot on the socket while no room carries it. */
  let socketMic: { track: MediaStreamTrack; stop(): void } | null = null;
  /** A host with no peer: the bot's voice as it comes on the socket. */
  const socketVoice = socketAudio(() => onNotice({ type: "audio-blocked" }));
  /** ⚡ fast mode is on (the bot's `fast` frames). */
  let fastOn = false;
  let speaking = false;
  /** The page is showing NO_ROOM: a room that carries the voice after all takes it down. */
  let noRoom = false;
  let camera: MediaStream | null = null;
  /** The mid of the peer's camera transceiver, from the host's offer. */
  let cameraMid: string | null = null;
  let peer: RTCPeerConnection | null = null;
  let remoteAudio: HTMLAudioElement | null = null;
  let levelTimer: ReturnType<typeof setInterval> | undefined;
  /** The peer's "control" data channel: the caller's control and input frames, ordered. */
  let controlChannel: RTCDataChannel | null = null;
  /** When the peer's path dropped after it first connected; 0 while it holds. */
  let lostAt = 0;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  let restarts = 0;
  /** The avatar's own room, while the bot's `avatar` frames let the page play it (avatarRoom.ts). */
  let avatar: AvatarRoom | null = null;
  /** The avatar room's video is on screen: the peer's avatar track stays off it. */
  let avatarDirect = false;
  /** The voice session's own room, while the bot's `room` frames let the page use it (sessionRoom.ts). */
  let sessionRoom: SessionRoom | null = null;
  /** The room's screen is on screen: the peer's screen track stays off it. */
  let screenDirect = false;
  /** The peer's screen while it flows, shown again when the room stops playing it. */
  let peerScreen: MediaStream | null = null;
  /** The mic and the session's voice run through the room: the peer carries neither. */
  let voiceDirect = false;
  /** The bot's last `session-voice` for the joined room; null before its first. */
  let sessionVoice: boolean | null = null;
  /** The bot's shared screen is on (its `screen` frames). */
  let screenOn = false;
  /** The host offers a peer (it sent an offer); a host without one takes control frames on the socket. */
  let offered = false;
  /** The host's offer, held until the page needs the peer. */
  let heldOffer: { sdp: string; iceServers: RTCIceServer[] } | null = null;
  /** Why the page answers the peer; null while the rooms carry everything. */
  let fallback: string | null = null;
  /** Streams of the bot's that should run direct and do not yet, each with the deadline that answers the peer. */
  const directWaits = new Map<DirectKind, ReturnType<typeof setTimeout>>();
  /** The caller's `control` ask, held until the peer's control channel opens. */
  let pendingControl: object | null = null;
  let stopStills: (() => void) | null = null;
  /** The peer's audio receiver, for the speaking level. */
  let peerAudio: RTCRtpReceiver | null = null;
  let chatCount = 0;
  /** Create mode's last workspace (a clip the next one sends without a thumb keeps this one's). */
  let timeline: CreateTimeline | null = null;
  const media = new MediaAssembler();
  const confirmStep = createConfirmPress(send, (confirm) => onNotice({ type: "confirm", confirm }));
  /** The caller's screen shape; sent once the bot is ready (`ready`), and on every change. */
  let aspect: { width: number; height: number } | null = null;
  let ready = false;

  const socket = new WebSocket(`${hostUrl.replace(/^http/, "ws").replace(/\/$/, "")}/voice/call`);

  function send(frame: object) {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
  }

  /** The caller's control and input: on the peer's control channel, or on the socket to a host with no peer. */
  function sendControl(frame: object) {
    if (controlChannel?.readyState === "open") controlChannel.send(JSON.stringify(frame));
    else if (!offered) send(frame);
  }

  /** `kind` should run direct: unless it does within `ms`, the peer takes over. */
  function awaitDirect(kind: DirectKind, ms: number) {
    if (fallback !== null || ended || directWaits.has(kind)) return;
    directWaits.set(kind, setTimeout(() => usePeer(`${kind} not direct`), ms));
  }

  /** `kind` runs direct, or the bot no longer sends it. */
  function stopWaiting(kind: DirectKind) {
    clearTimeout(directWaits.get(kind));
    directWaits.delete(kind);
  }

  /** The fallback: answer the host's peer now, or as soon as its offer comes. */
  function usePeer(reason: string) {
    if (fallback !== null || ended) return;
    fallback = reason;
    directWaits.forEach((timer) => clearTimeout(timer));
    directWaits.clear();
    // The peer carries the camera from here.
    stopStills?.();
    stopStills = null;
    syncSessionVoice();
    answerHeldOffer();
    if (!offered && !voiceDirect && reason !== "fast") {
      console.warn(`uRun Live: no direct audio connection (${reason}); the call's audio stays on the socket.`);
      noRoom = true;
      onNotice({ type: "status", text: NO_ROOM });
    }
  }

  function answerHeldOffer() {
    const offer = heldOffer;
    if (!offer || fallback === null) return;
    heldOffer = null;
    void answerRtc(offer.sdp, offer.iceServers).catch(() => end("Could not answer the call's media offer."));
  }

  /** The room's voice plays as the bot says; before its first answer, only while no peer could carry it. */
  function syncSessionVoice() {
    sessionRoom?.setVoice(sessionVoice ?? fallback === null);
  }

  /** Without the peer, the camera goes to the bot as stills on the socket. */
  function startStills() {
    if (!camera || stopStills || fallback !== null) return;
    stopStills = cameraStills(camera, PAGE_FRAME_MAX_BYTES - CAMERA_FRAME_OVERHEAD, (data) =>
      send({ type: "camera", mime: "image/jpeg", data }),
    );
  }

  function stopCamera() {
    camera?.getTracks().forEach((track) => track.stop());
    camera = null;
    stopStills?.();
    stopStills = null;
    attachCamera();
  }

  function leaveAvatar() {
    avatar?.leave();
    avatar = null;
    stopWaiting("avatar");
  }

  /**
   * An `avatar` frame: join its room, or hand the joined leg its fresh token. A browser that cannot receive the room's
   * H.264 never joins: the bridge keeps carrying the avatar.
   */
  function onAvatar(frame: Record<string, unknown>) {
    const next = roomGrantOf(frame);
    if (!next) return;
    if (avatar && sameLeg(avatar.grant, next)) return avatar.refresh(next);
    if (!browserReceivesH264()) return;
    leaveAvatar();
    const room = joinAvatarRoom(next, {
      onVideo: (stream) => onNotice({ type: "video-stream", stream }),
      onDirect: (on) => {
        if (avatar !== room) return;
        avatarDirect = on;
        send({ type: "avatar-direct", room: next.room, on });
        if (on) stopWaiting("avatar");
        else awaitDirect("avatar", DIRECT_LOST_MS);
      },
      onAudioBlocked: () => onNotice({ type: "audio-blocked" }),
    });
    avatar = room;
    awaitDirect("avatar", DIRECT_JOIN_MS);
    watchLevels();
  }

  function leaveSessionRoom() {
    sessionRoom?.leave();
    sessionRoom = null;
    sessionVoice = null;
    stopWaiting("voice");
    stopWaiting("screen");
  }

  /** A `room` frame: join its room for the bot's screen and voice, or hand the joined room its fresh token. */
  function onRoom(frame: Record<string, unknown>) {
    const next = roomGrantOf(frame);
    if (!next) return;
    if (sessionRoom?.room === next.room) return sessionRoom.refresh(next);
    leaveSessionRoom();
    const room = joinSessionRoom(next, {
      onScreen: (stream) => onNotice({ type: "screen-stream", stream }),
      onScreenDirect: (on) => {
        if (sessionRoom !== room) return;
        screenDirect = on;
        send({ type: "screen-direct", room: next.room, on });
        if (on) stopWaiting("screen");
        else if (screenOn) awaitDirect("screen", DIRECT_LOST_MS);
        // The bridge carries the screen again: show the peer's while it flows.
        if (!on) onNotice({ type: "screen-stream", stream: peerScreen });
      },
      onVoiceDirect: (on) => {
        // A room left for a new one says off as it goes; the peer takes the mic back either way.
        voiceDirect = on && sessionRoom === room;
        attachMic();
        send({ type: "voice-direct", room: next.room, on });
        if (sessionRoom !== room) return;
        // The bot answers each `on` anew.
        sessionVoice = null;
        if (on) syncSessionVoice();
        else awaitDirect("voice", DIRECT_LOST_MS);
        if (on && noRoom) {
          noRoom = false;
          onNotice({ type: "status", text: "Connected" });
        }
      },
      onAudioBlocked: () => onNotice({ type: "audio-blocked" }),
    });
    sessionRoom = room;
    syncRoomMic();
    awaitDirect("voice", DIRECT_JOIN_MS);
    if (screenOn && !screenDirect) awaitDirect("screen", DIRECT_JOIN_MS);
    watchLevels();
  }

  function end(reason: string, hungUp = false) {
    if (ended) return;
    ended = true;
    const pc = peer;
    void reportEnd(pc, reason).finally(() => {
      if (socket.readyState <= WebSocket.OPEN) socket.close(1000);
      pc?.close();
    });
    clearTimeout(restartTimer);
    directWaits.forEach((timer) => clearTimeout(timer));
    directWaits.clear();
    stream?.getTracks().forEach((track) => track.stop());
    socketMic?.stop();
    socketVoice.close();
    roomMic?.stop();
    stopCamera();
    confirmStep.close();
    peer = null;
    controlChannel = null;
    leaveAvatar();
    leaveSessionRoom();
    clearInterval(levelTimer);
    if (remoteAudio) remoteAudio.srcObject = null;
    remoteAudio = null;
    onNotice({ type: "ended", reason, ...(hungUp ? { hungUp } : {}) });
  }

  /** Tells the host why the page ends the call, what its media looked like and why it answered the
   *  peer (`fallback`, null when the rooms carried everything), for the host's log. */
  async function reportEnd(pc: RTCPeerConnection | null, reason: string) {
    if (socket.readyState !== WebSocket.OPEN) return;
    const stats = pc
      ? await Promise.race([
          mediaStats(pc),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), RTC_REPORT_MS)),
        ]).catch(() => null)
      : null;
    send({ type: "rtc.report", reason, stats: { ...stats, fallback } });
  }

  /** The path the media took and what each stream lost, from the peer's getStats. */
  async function mediaStats(pc: RTCPeerConnection) {
    const byId = new Map<string, Record<string, unknown>>();
    (await pc.getStats()).forEach((entry: Record<string, unknown>) => byId.set(String(entry.id), entry));
    const pick = (entry: Record<string, unknown> | undefined, keys: string[]) =>
      Object.fromEntries(keys.filter((key) => entry?.[key] !== undefined).map((key) => [key, entry?.[key]]));
    const summary: Record<string, unknown> = {
      connection: pc.connectionState,
      ice: pc.iceConnectionState,
      restarts,
      lostMs: lostAt ? Date.now() - lostAt : 0,
    };
    for (const entry of byId.values()) {
      if (entry.type === "transport") {
        const pair = byId.get(String(entry.selectedCandidatePairId));
        summary.path = {
          ...pick(pair, ["currentRoundTripTime", "bytesSent", "bytesReceived"]),
          local: pick(byId.get(String(pair?.localCandidateId)), ["candidateType", "protocol", "relayProtocol"]),
          remote: pick(byId.get(String(pair?.remoteCandidateId)), ["candidateType", "protocol"]),
        };
      } else if (entry.type === "inbound-rtp") {
        summary[`in-${String(entry.kind)}-${String(entry.mid)}`] = pick(entry, [
          "packetsReceived",
          "packetsLost",
          "jitter",
          "concealedSamples",
          "totalSamplesReceived",
          "framesDecoded",
          "freezeCount",
          "totalFreezesDuration",
        ]);
      } else if (entry.type === "outbound-rtp") {
        summary[`out-${String(entry.kind)}-${String(entry.mid)}`] = pick(entry, ["packetsSent", "framesEncoded"]);
      }
    }
    return summary;
  }

  /** The path dropped after connecting: ask the host for an ICE restart until media is back, and end
   *  the call only once RTC_RECOVER_MS pass without it. */
  function mediaLost(pc: RTCPeerConnection) {
    if (lostAt) return;
    lostAt = Date.now();
    const ask = () => {
      if (pc !== peer || !lostAt) return;
      if (Date.now() - lostAt >= RTC_RECOVER_MS) return end("The call's media connection failed.");
      restarts += 1;
      send({ type: "rtc.restart" });
      restartTimer = setTimeout(ask, RTC_RESTART_MS);
    };
    restartTimer = setTimeout(ask, pc.connectionState === "failed" ? 0 : RTC_DISCONNECTED_MS);
  }

  function setSpeaking(next: boolean) {
    if (next === speaking) return;
    speaking = next;
    onNotice({ type: "speaking", speaking: next });
  }

  /** The mic goes on the peer's audio sender, whichever of the two is ready second, unless it runs
   *  through the session room (with ⚡ on it never does: ⚡ answers the peer for it). */
  function attachMic() {
    const track = voiceDirect && !fastOn ? null : stream?.getAudioTracks()[0];
    const audio = peer?.getTransceivers().find((t) => t.receiver.track.kind === "audio");
    if (track !== undefined && audio) void audio.sender.replaceTrack(track).catch(() => undefined);
  }

  /** With no peer the socket is the mic's way to the bot whenever no room carries it; ⚡ hears it
   *  there besides. The frames run all call, so a room that drops loses nothing to a slow start. */
  function syncSocketMic() {
    const track = (ready || fastOn) && !offered && !ended ? (stream?.getAudioTracks()[0] ?? null) : null;
    if (track === (socketMic?.track ?? null)) return;
    socketMic?.stop();
    const stop =
      track &&
      micFrames(
        track,
        (pcm) => {
          if ((fastOn || !voiceDirect) && socket.readyState === WebSocket.OPEN) socket.send(pcm);
        },
        (error) => {
          console.error("uRun Live: the mic's sound cannot be sent to the bot.", error);
          const why = error instanceof Error ? error.message : String(error);
          onNotice({ type: "status", text: `The bot cannot hear you: ${why}. Hang up and call again.` });
        },
      );
    socketMic = track && stop && { track, stop };
  }

  /** The room carries a copy of the mic, made once the mic is up and on unless the mic is muted, but
   *  for ⚡ with a peer: the mic rides the peer then, and the copy leaves the room, since the hub hears
   *  nothing the bot sends while a browser publishes audio (a host that offers no peer keeps it in
   *  the room, the session's only way to hear it). */
  function syncRoomMic() {
    syncSocketMic();
    if (fastOn && offered) {
      sessionRoom?.setMic(null);
      roomMic?.stop();
      roomMic = null;
      return;
    }
    // The room's copy of a mic the device ended is dead: the room takes a copy of the next mic.
    if (roomMic?.readyState === "ended") {
      roomMic = null;
      sessionRoom?.setMic(null);
    }
    const mic = stream?.getAudioTracks()[0];
    roomMic ??= mic && mic.readyState !== "ended" ? mic.clone() : null;
    if (roomMic) roomMic.enabled = !micMuted;
    sessionRoom?.setMic(roomMic);
  }

  /** The camera (or nothing, when it is off) goes on the peer's camera sender once it is negotiated. */
  function attachCamera() {
    const sender = peer?.getTransceivers().find((t) => cameraMid !== null && t.mid === cameraMid)?.sender;
    if (!sender || !peer?.localDescription) return;
    void sender
      .replaceTrack(camera?.getVideoTracks()[0] ?? null)
      .then(() => {
        const params = sender.getParameters();
        for (const encoding of params.encodings) {
          encoding.maxBitrate = CAMERA_BITRATE;
          encoding.maxFramerate = CAMERA_FPS;
        }
        return sender.setParameters(params);
      })
      .catch(() => undefined);
  }

  /** Speaking, for the avatar ring, from the power of every voice the page plays: the peer's, the
   *  avatar room's, the session room's and the socket's. Starts with the first of them. */
  function watchLevels() {
    if (levelTimer !== undefined || ended) return;
    let energy = 0;
    let duration = 0;
    levelTimer = setInterval(() => {
      const rooms = Math.max(avatar?.power() ?? 0, sessionRoom?.power() ?? 0, socketVoice.power());
      if (!peerAudio) return setSpeaking(rooms > SPEAKING_POWER);
      void peerAudio.getStats().then((stats) =>
        stats.forEach((report: RTCInboundRtpStreamStats) => {
          if (report.type !== "inbound-rtp" || report.totalSamplesDuration === undefined) return;
          const total = report.totalAudioEnergy ?? 0;
          const power = (total - energy) / (report.totalSamplesDuration - duration);
          energy = total;
          duration = report.totalSamplesDuration;
          if (Number.isFinite(power)) setSpeaking(Math.max(power, rooms) > SPEAKING_POWER);
        }),
      );
    }, SPEAKING_POLL_MS);
  }

  async function answerRtc(sdp: string, iceServers: RTCIceServer[]) {
    const pc = new RTCPeerConnection({ iceServers });
    peer = pc;
    const giveUp = setTimeout(() => end("Could not connect the call's media."), RTC_CONNECT_MS);
    pc.ontrack = ({ track, receiver, streams }) => {
      const media = new MediaStream([track]);
      if (track.kind === "audio") {
        remoteAudio = new Audio();
        remoteAudio.srcObject = media;
        remoteAudio.play().catch(() => onNotice({ type: "audio-blocked" }));
        peerAudio = receiver;
        watchLevels();
        return;
      }
      if (streams[0]?.id === "screen") {
        // While the room's screen plays, the peer's screen track is idle and stays off screen.
        const show = (stream: MediaStream | null) => {
          peerScreen = stream;
          if (!screenDirect) onNotice({ type: "screen-stream", stream });
        };
        track.onunmute = () => show(media);
        track.onmute = () => show(null);
        track.onended = () => show(null);
        return;
      }
      // While the avatar's own room plays, the peer's avatar track is idle and stays off screen.
      track.onunmute = () => {
        if (!avatarDirect) onNotice({ type: "video-stream", stream: media });
      };
      track.onmute = () => {
        if (!avatarDirect) onNotice({ type: "video-stream", stream: null });
      };
    };
    pc.ondatachannel = ({ channel }) => {
      if (channel.label === "captions") channel.onmessage = (event) => onText(String(event.data));
      else if (channel.label === "control") {
        controlChannel = channel;
        // The caller's take of the screen, from before the channel opened.
        const flush = () => {
          if (pendingControl) sendControl(pendingControl);
          pendingControl = null;
        };
        if (channel.readyState === "open") flush();
        else channel.addEventListener("open", flush, { once: true });
      }
    };
    let connectedOnce = false;
    pc.onconnectionstatechange = () => {
      if (pc !== peer) return;
      const state = pc.connectionState;
      if (state === "connected") {
        connectedOnce = true;
        clearTimeout(giveUp);
        clearTimeout(restartTimer);
        lostAt = 0;
      } else if (connectedOnce && (state === "disconnected" || state === "failed")) mediaLost(pc);
      else if (state === "failed") end("The call's media connection failed.");
    };
    await pc.setRemoteDescription({ type: "offer", sdp });
    const audio = pc.getTransceivers().find((t) => t.receiver.track.kind === "audio");
    if (audio) audio.direction = "sendrecv";
    const cameraSlot = pc.getTransceivers().find((t) => cameraMid !== null && t.mid === cameraMid);
    if (cameraSlot) cameraSlot.direction = "sendonly";
    attachMic();
    await pc.setLocalDescription();
    attachCamera();
    await sendAnswer(pc);
  }

  /** The host's offer with fresh ICE credentials, after the page asked for a restart. */
  async function answerRestart(pc: RTCPeerConnection, sdp: string) {
    await pc.setRemoteDescription({ type: "offer", sdp });
    await pc.setLocalDescription();
    await sendAnswer(pc);
  }

  async function sendAnswer(pc: RTCPeerConnection) {
    if (pc.iceGatheringState !== "complete") {
      await new Promise<void>((resolve) => {
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === "complete") resolve();
        };
        setTimeout(resolve, RTC_GATHER_MS);
      });
    }
    if (pc === peer && pc.localDescription) send({ type: "rtc.answer", sdp: pc.localDescription.sdp });
  }

  /** The caller's mic from the device. Its track's end starts renewMic: the device took it back. */
  function watchMic(media: MediaStream) {
    media.getAudioTracks().forEach((track) => track.addEventListener("ended", () => void renewMic()));
  }

  async function startMic() {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    watchMic(stream);
    if (ended) return end("Call ended.");
    attachMic();
    syncRoomMic();
  }

  /** The device ended the mic (unplugged, or taken while the caller was muted): the device's next mic
   *  replaces it, and the room and the peer take the new track. The caller's mic shows as lost until
   *  then; a mic the device refuses stays lost until the next unmute asks again. */
  let micRenewing = false;
  async function renewMic() {
    if (micRenewing || ended) return;
    micRenewing = true;
    onNotice({ type: "mic", live: false });
    try {
      const next = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      watchMic(next);
      if (ended) {
        next.getTracks().forEach((track) => track.stop());
        return;
      }
      stream?.getTracks().forEach((track) => track.stop());
      stream = next;
      next.getAudioTracks().forEach((track) => (track.enabled = !micMuted));
      attachMic();
      syncRoomMic();
      onNotice({ type: "mic", live: true });
    } catch {
      // The device refused the mic: it stays lost, and the next unmute asks again.
    } finally {
      micRenewing = false;
    }
  }

  async function startCamera(): Promise<MediaStream> {
    const media = await navigator.mediaDevices.getUserMedia({
      video: {
        width: { ideal: CAMERA_W },
        height: { ideal: CAMERA_H },
        frameRate: { max: CAMERA_FPS },
        facingMode: "user",
      },
    });
    if (ended) {
      media.getTracks().forEach((track) => track.stop());
      throw new Error("Call ended.");
    }
    camera = media;
    attachCamera();
    startStills();
    return media;
  }

  socket.onopen = () => {
    opened = true;
    if (typeof RTCPeerConnection !== "function") return end("This browser cannot make calls (no WebRTC).");
    // `rtc` opens the leg on a host from before every call was WebRTC; `pcm` says the page plays binary audio.
    send({ type: "start", grant, botId, ...(warmId ? { warmId } : {}), rtc: true, screen: true, pcm: true });
    startMic().catch((error: unknown) =>
      end(MIC_PROBLEMS[(error as DOMException).name] ?? `Could not start the microphone: ${error instanceof Error ? error.message : String(error)}`),
    );
  };
  socket.binaryType = "arraybuffer";
  socket.onmessage = (event: MessageEvent<unknown>) => {
    if (typeof event.data === "string") return onText(event.data);
    // A peer or a room carries the voice: nothing else may play it.
    if (ended || offered || voiceDirect || !(event.data instanceof ArrayBuffer)) return;
    socketVoice.play(event.data);
    watchLevels();
  };

  function onOverlay(frame: Record<string, unknown>) {
    const { id, shape } = frame;
    if (typeof id !== "string" || !id) return;
    if (shape === "clear") return onNotice({ type: "overlay", id, overlay: null });
    if (typeof shape !== "string" || !MARK_SHAPES.includes(shape as MarkShape)) return;
    const points: [number, number][] = [];
    if (Array.isArray(frame.points)) {
      for (const point of (frame.points as unknown[]).slice(0, MAX_POINTS)) {
        if (!Array.isArray(point)) continue;
        const [px, py] = point.map(Number);
        if (Number.isFinite(px) && Number.isFinite(py)) points.push([px, py]);
      }
    }
    const x = Number(frame.x ?? points[0]?.[0]);
    const y = Number(frame.y ?? points[0]?.[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (shape === "freehand" && points.length < 2) return;
    const overlay: ScreenOverlay = { id, shape: shape as MarkShape, x, y };
    if (shape === "freehand") overlay.points = points;
    if (Number.isFinite(frame.w)) overlay.w = frame.w as number;
    if (Number.isFinite(frame.h)) overlay.h = frame.h as number;
    if (typeof frame.text === "string" && frame.text) overlay.text = frame.text;
    if (shape === "checklist") {
      // ⚡'s `mark list`: its lines are drawn from `items` and `done`, ☐/☑ each; `text` already holds them otherwise.
      const items = Array.isArray(frame.items) ? frame.items.filter((item): item is string => typeof item === "string") : [];
      const done = Array.isArray(frame.done) ? frame.done : [];
      if (items.length > 0) overlay.text = items.map((item, at) => `${done[at] === true ? "☑" : "☐"} ${item}`).join("\n");
    }
    if ((shape === "text" || shape === "checklist") && !overlay.text) return;
    const style = frame.style as Record<string, unknown> | undefined;
    if (typeof style?.color === "string" && style.color) overlay.color = style.color;
    if (typeof style?.size === "number" && style.size > 0) overlay.size = style.size;
    if (typeof style?.width === "number" && style.width > 0) overlay.width = style.width;
    if (typeof frame.duration === "number" && frame.duration > 0) overlay.duration = frame.duration;
    if (frame.by === "agent") overlay.by = "agent";
    return onNotice({ type: "overlay", id, overlay });
  }

  /** One JSON frame, from the socket or the peer's captions channel. */
  function onText(data: string) {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    switch (frame.type) {
      case "rtc.offer":
        if (typeof frame.sdp !== "string") return;
        if (peer) {
          // A refused restart offer is asked for again until RTC_RECOVER_MS runs out.
          if (frame.restart === true) void answerRestart(peer, frame.sdp).catch(() => undefined);
          return;
        }
        cameraMid = typeof frame.camera === "string" ? frame.camera : null;
        // Held for the fallback; answered at once when the page already needs it.
        offered = true;
        heldOffer = { sdp: frame.sdp, iceServers: iceServersOf(frame.iceServers) };
        syncRoomMic();
        return answerHeldOffer();
      case "rtc.candidate":
        if (peer && frame.candidate && typeof frame.candidate === "object") {
          void peer.addIceCandidate(frame.candidate as RTCIceCandidateInit).catch(() => undefined);
        }
        return;
      case "ended":
        return end(typeof frame.reason === "string" && frame.reason ? frame.reason : "Call ended.");
      case "ready": {
        ready = true;
        syncSocketMic();
        if (aspect) send({ type: "aspect", ...aspect });
        onNotice({ type: "ready", sessionId: frame.sessionId as string | undefined });
        // "Connected" just took the note's place.
        if (noRoom) onNotice({ type: "status", text: NO_ROOM });
        // A session with no room of its own carries the voice on the peer: answer it now.
        if (frame.rooms === false) return usePeer("no rooms");
        // Otherwise its voice should run direct soon (the bot's answer to voice-direct).
        if (!voiceDirect || sessionVoice === null) awaitDirect("voice", DIRECT_JOIN_MS);
        return;
      }
      case "status":
        return onNotice({ type: "status", text: String(frame.text ?? ""), ...(frame.say === true ? { say: true } : {}) });
      case "transcript":
        if (frame.who !== "you" && frame.who !== "bot") return;
        return onNotice({ type: "transcript", who: frame.who, text: String(frame.text ?? "") });
      case "screen": {
        screenOn = frame.on === true;
        if (!screenOn) stopWaiting("screen");
        else if (!screenDirect) awaitDirect("screen", DIRECT_JOIN_MS);
        const own = typeof frame.own === "object" && frame.own !== null ? (frame.own as Record<string, unknown>) : undefined;
        return onNotice({
          type: "screen",
          on: frame.on === true,
          ...(typeof frame.title === "string" && frame.title ? { title: frame.title } : {}),
          ...(frame.source === "browser" || frame.source === "desktop" ? { source: frame.source } : {}),
          ...(own && typeof own.width === "number" && own.width > 0 && typeof own.height === "number" && own.height > 0
            ? { own: { width: own.width, height: own.height, overlay: own.overlay === true } }
            : {}),
        });
      }
      case "share":
        if (typeof frame.browser !== "boolean" || typeof frame.computer !== "boolean") return;
        return onNotice({ type: "share", browser: frame.browser, computer: frame.computer });
      case "control":
        if (typeof frame.human !== "boolean") return;
        return onNotice({
          type: "control",
          human: frame.human,
          ...(frame.source === "browser" || frame.source === "desktop" ? { source: frame.source } : {}),
        });
      case "chat":
        if ((frame.who !== "you" && frame.who !== "bot" && frame.who !== "other") || typeof frame.text !== "string") return;
        return onNotice({
          type: "chat",
          who: frame.who,
          ...(typeof frame.name === "string" ? { name: frame.name } : {}),
          ...(typeof frame.id === "string" ? { id: frame.id } : {}),
          text: frame.text,
        });
      case "guest": {
        const { seat, link, remote, name, login, steer } = frame;
        if (seat !== "none" && seat !== "invited" && seat !== "waiting" && seat !== "joined") return;
        return onNotice({
          type: "guest",
          seat,
          ...(typeof link === "string" ? { link, remote: remote === true } : {}),
          ...(typeof name === "string" ? { name } : {}),
          ...(typeof login === "string" ? { login } : {}),
          ...(typeof steer === "boolean" ? { steer } : {}),
        });
      }
      case "guest-said":
        if (typeof frame.id !== "string") return;
        return onNotice({ type: "guest-said", id: frame.id });
      case "state": {
        const botVideo = frame.botVideo === "on" || frame.botVideo === true ? "on" : "off";
        if (botVideo === "off") leaveAvatar();
        return onNotice({
          type: "state",
          state: {
            // Values are "on"/"off"/"muted" in schema v2; a bot that sends booleans means the same.
            mic: frame.mic === "muted" || frame.mic === false ? "muted" : "on",
            camera: frame.camera === "on" || frame.camera === true ? "on" : "off",
            botVideo,
          },
        });
      }
      case "avatar":
        return onAvatar(frame);
      case "room":
        return onRoom(frame);
      case "avatar-voice":
        if (typeof frame.on === "boolean") avatar?.setVoice(frame.on);
        return;
      case "session-voice":
        if (typeof frame.on !== "boolean") return;
        sessionVoice = frame.on;
        // The bot's answer to voice-direct: the room carries the voice.
        if (voiceDirect) stopWaiting("voice");
        return syncSessionVoice();
      case "voices": {
        if (!Array.isArray(frame.voices) || typeof frame.voice !== "string") return;
        const voices: CallVoice[] = [];
        for (const entry of frame.voices as unknown[]) {
          if (typeof entry !== "object" || entry === null) continue;
          const { id, label, hint } = entry as Record<string, unknown>;
          if (typeof id !== "string" || typeof label !== "string" || !id || !label) continue;
          voices.push(typeof hint === "string" && hint ? { id, label, hint } : { id, label });
        }
        if (voices.length === 0) return;
        return onNotice({ type: "voices", voices, voice: frame.voice });
      }
      case "agent":
        if (frame.state !== "idle" && frame.state !== "working" && frame.state !== "paused") return;
        return onNotice({ type: "agent", state: frame.state });
      case "activity":
        if ((frame.kind !== "step" && frame.kind !== "action") || typeof frame.text !== "string" || !frame.text) return;
        return onNotice({ type: "activity", kind: frame.kind, text: frame.text });
      case "pointer": {
        const x = Number(frame.x);
        const y = Number(frame.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        return onNotice({ type: "pointer", x, y, click: frame.click === true });
      }
      case "tabs": {
        if (!Array.isArray(frame.tabs)) return;
        const tabs: BrowserTab[] = [];
        for (const entry of frame.tabs as unknown[]) {
          if (typeof entry !== "object" || entry === null) continue;
          const { id, title, url } = entry as Record<string, unknown>;
          if (typeof id !== "string" || !id) continue;
          tabs.push({ id, title: typeof title === "string" ? title : "", url: typeof url === "string" ? url : "" });
        }
        return onNotice({
          type: "tabs",
          tabs,
          ...(typeof frame.shown === "string" ? { shown: frame.shown } : {}),
          back: frame.back === true,
          forward: frame.forward === true,
        });
      }
      case "handoff":
        return onNotice({
          type: "handoff",
          on: frame.on === true,
          ...(typeof frame.reason === "string" && frame.reason ? { reason: frame.reason } : {}),
        });
      case "looking":
        return onNotice({ type: "looking", on: frame.on === true });
      case "timeline": {
        const next = timelineOf(frame, timeline);
        if (!next) return;
        timeline = next;
        return onNotice({ type: "create-timeline", timeline: next });
      }
      case "clip-data": {
        const whole = media.push(frame);
        return whole ? onNotice({ type: "create-media", ...whole }) : undefined;
      }
      case "create-seek": {
        const at = Number(frame.at);
        const clipTime = Number(frame.clipTime);
        if (typeof frame.clip !== "string" || !Number.isFinite(at) || !Number.isFinite(clipTime)) return;
        return onNotice({ type: "create-seek", clip: frame.clip, clipTime, at });
      }
      case "create-refused":
        return onNotice({ type: "create-refused", reason: typeof frame.reason === "string" ? frame.reason : "" });
      case "fast":
        if (typeof frame.on !== "boolean") return;
        fastOn = frame.on;
        // Rooms first never answers the peer on its own: with ⚡ on the mic rides it to the bot (for
        // the session and Sense's front door), so answer it now or the mic reaches no one.
        if (fastOn) usePeer("fast");
        attachMic();
        syncRoomMic();
        return onNotice({ type: "fast", on: frame.on });
      case "confirm":
        // The socket closes a moment after the call ends; nothing may show by then.
        return ended ? undefined : confirmStep.ask(frame);
      case "confirm-end":
        return confirmStep.end(frame.id);
      case "overlay":
        return onOverlay(frame);
      case "trail": {
        const x = Number(frame.x);
        const y = Number(frame.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        return onNotice({ type: "trail", x, y });
      }
      default:
        return; // Unknown types are ignored (schema v2).
    }
  }
  socket.onerror = () => {
    if (!opened) end(unreachable);
  };
  socket.onclose = () => end(opened ? "Call ended." : unreachable);

  return {
    mute(next: boolean) {
      // A disabled track sends silence.
      stream?.getAudioTracks().forEach((track) => (track.enabled = !next));
      micMuted = next;
      // A mic the device ended while muted is renewed at the unmute, so the caller is heard at once.
      if (!next && stream?.getAudioTracks().some((track) => track.readyState === "ended")) void renewMic();
      syncRoomMic();
      send({ type: "mute", muted: next });
    },
    async setCamera(on: boolean) {
      if (!on) {
        stopCamera();
        send({ type: "video-enable", who: "you", on: false });
        return null;
      }
      if (camera) return camera;
      const media = await startCamera();
      send({ type: "video-enable", who: "you", on: true });
      return media;
    },
    setBotVideo(on: boolean) {
      send({ type: "video-enable", who: "bot", on });
    },
    setVoice(id: string) {
      send({ type: "voice", voice: id });
    },
    setShare(target: "browser" | "computer", on: boolean) {
      send({ type: "share", target, on });
    },
    setControl(human: boolean) {
      const frame = { type: "control", human };
      if (controlChannel?.readyState === "open" || !offered) return sendControl(frame);
      // Control frames ride the host's peer: taking the screen answers it.
      pendingControl = human ? frame : null;
      if (human) usePeer("control");
    },
    sendInput(input: HostInput) {
      sendControl({ type: "input", ...input });
    },
    controlAgent(action: "pause" | "resume" | "stop") {
      send({ type: "agent", action });
    },
    showTab(id: string) {
      send({ type: "tab", id });
    },
    closeTab(id: string) {
      send({ type: "tab-close", id });
    },
    handoffDone() {
      send({ type: "handoff-done" });
    },
    setAspect(width: number, height: number) {
      if (!(width > 0 && height > 0)) return;
      if (aspect && aspect.width * height === aspect.height * width) return;
      aspect = { width, height };
      if (ready) send({ type: "aspect", ...aspect });
    },
    setCreate(on: boolean) {
      send({ type: "create", on });
    },
    setFast(on: boolean) {
      send({ type: "fast", on });
    },
    confirmShown: confirmStep.shown,
    confirmPress: confirmStep.press,
    joinCall(url: string) {
      send({ type: "join", url });
    },
    fetchCreateMedia(id: string) {
      send({ type: "create-play", id });
    },
    editCreate(version: number, op: CreateEditOp) {
      send({ type: "create-edit", version, op });
    },
    exportCreate(aspect: CreateAspect) {
      send({ type: "create-export", aspect });
    },
    sendChat(text: string) {
      if (socket.readyState !== WebSocket.OPEN) return null;
      const id = `chat-${chatCount + 1}`;
      const frame = JSON.stringify({ type: "chat", id, text: text.slice(0, CHAT_MAX_CHARS) });
      if (new TextEncoder().encode(frame).length > PAGE_FRAME_MAX_BYTES) return null;
      chatCount += 1;
      socket.send(frame);
      return id;
    },
    inviteGuest() {
      send({ type: "guest-invite" });
    },
    admitGuest(steer: boolean) {
      send({ type: "guest-admit", steer });
    },
    removeGuest() {
      send({ type: "guest-remove" });
    },
    sendToBot(id: string) {
      send({ type: "guest-say", id });
    },
    async resumeAudio() {
      await Promise.all([remoteAudio?.play(), avatar?.resumeAudio(), sessionRoom?.resumeAudio(), socketVoice.resume()]);
    },
    hangUp() {
      send({ type: "stop" });
      end("You hung up.", true);
    },
  };
}
