// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CallNotice, HostCall } from "../src/callHost";

type TrackHandler = (track: unknown) => void;
type FakeRoom = {
  grant: Record<string, unknown>;
  tracks: Map<string, TrackHandler>;
  negotiated: unknown[];
  refreshed: unknown[];
  /** Tracks published into the room, by stream name. */
  attached: [string, unknown][];
  /** Mics taken out of the room. */
  detached: number;
  /** What the room answers a mic publish with. */
  attachResult: Promise<void>;
  phase: (phase: { name: string }) => void;
  disconnected: boolean;
};

const { rooms, stills, mics, played } = vi.hoisted(() => ({
  rooms: [] as FakeRoom[],
  /** Camera stills the page takes, each with its handler and whether it was stopped. */
  stills: [] as { maxChars: number; onStill: (data: string) => void; stopped: boolean }[],
  /** Mics whose audio goes to the bot on the socket; `hear` is one frame off the mic. */
  mics: [] as { track: unknown; stopped: boolean; hear: (word: string) => void; fail: (error: unknown) => void }[],
  /** The bot's audio the page played from the socket. */
  played: [] as unknown[],
}));
vi.mock("../src/micFrames", () => ({
  micFrames: (track: unknown, onFrame: (pcm: unknown) => void, fail: (error: unknown) => void) => {
    const mic = { track, stopped: false, fail, hear: (word: string) => void (mic.stopped || onFrame(new TextEncoder().encode(word).buffer)) };
    mics.push(mic);
    return () => {
      mic.stopped = true;
    };
  },
}));
vi.mock("../src/socketAudio", () => ({
  socketAudio: () => ({ play: (pcm: unknown) => played.push(pcm), power: () => 0, resume: async () => {}, close: () => {} }),
}));
vi.mock("../src/cameraStills", () => ({
  cameraStills: (_stream: unknown, maxChars: number, onStill: (data: string) => void) => {
    const still = { maxChars, onStill, stopped: false };
    stills.push(still);
    return () => {
      still.stopped = true;
    };
  },
}));
vi.mock("@urun-sh/openai/realtime-video", () => ({
  joinRealtimeVideo: (grant: Record<string, unknown>) => {
    const room: FakeRoom = {
      grant,
      tracks: new Map(),
      negotiated: [],
      refreshed: [],
      attached: [],
      detached: 0,
      attachResult: Promise.resolve(),
      phase: () => {},
      disconnected: false,
    };
    rooms.push(room);
    return {
      session: {
        negotiateMediaTransport: (options: unknown) => room.negotiated.push(options),
        refreshGrant: (next: unknown) => room.refreshed.push(next),
        onPhase: (handler: (phase: { name: string }) => void) => {
          room.phase = handler;
          return () => {};
        },
      },
      stream: (name: string) => ({
        on: (_event: string, handler: TrackHandler) => {
          room.tracks.set(name, handler);
          return () => room.tracks.delete(name);
        },
        attach: (track: unknown) => {
          room.attached.push([name, track]);
          return room.attachResult;
        },
        detach: async () => {
          room.detached++;
        },
      }),
      disconnect: () => {
        room.disconnected = true;
      },
    };
  },
}));

import { startCall } from "../src/callHost";

class FakeSocket {
  static last: FakeSocket;
  static readonly OPEN = 1;
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  /** The mic words that went to the bot as binary frames. */
  heard: string[] = [];
  send(data: string | ArrayBuffer) {
    if (typeof data === "string") this.sent.push(JSON.parse(data));
    else this.heard.push(new TextDecoder().decode(data));
  }
  close() {
    this.readyState = 3;
  }
  receive(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

class FakeMediaStream {
  constructor(readonly tracks: { kind: string }[] = []) {}
  getTracks() {
    return this.tracks;
  }
  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === "audio");
  }
}

/** The page's audio elements: the session's voice is one of them. */
class FakeAudio {
  static all: FakeAudio[] = [];
  muted = false;
  srcObject: unknown = null;
  constructor() {
    FakeAudio.all.push(this);
  }
  play() {
    return Promise.resolve();
  }
}

/** The host's WebRTC peer, as far as answering its offer goes. */
class FakePeer {
  static all: FakePeer[] = [];
  remote: unknown = null;
  localDescription: { sdp: string } | null = null;
  iceGatheringState = "complete";
  ondatachannel: ((event: { channel: unknown }) => void) | null = null;
  constructor() {
    FakePeer.all.push(this);
  }
  async setRemoteDescription(description: unknown) {
    this.remote = description;
  }
  async setLocalDescription() {
    this.localDescription = { sdp: "answer" };
  }
  /** What the page put on the peer's audio sender (the mic), in order. */
  micSent: unknown[] = [];
  getTransceivers() {
    const sender = { replaceTrack: async (track: unknown) => void this.micSent.push(track) };
    return [{ mid: "0", direction: "recvonly", receiver: { track: { kind: "audio" } }, sender }];
  }
  async getStats() {
    return new Map();
  }
  close() {}
}

const grant = { url: "https://sfu.lax.example", token: "viewer-1", gen: 1, room: "voice-1" };
const screenTrack = { kind: "video", muted: false, addEventListener() {} };
/** The room gets its own copy of the mic: mute silences it there, ⚡ fast mode with a peer takes it out. */
const roomMicTrack = { kind: "audio", enabled: true, stop() {} };
const micTrack = { kind: "audio", enabled: true, stop() {}, addEventListener() {}, clone: () => roomMicTrack };
const voiceTrack = { kind: "audio", muted: false };
/** A mic track the device can take back: `end()` ends it and its copies, and fires `ended` unless `notify` is false. */
class FakeMicTrack extends EventTarget {
  kind = "audio";
  enabled = true;
  readyState = "live";
  copies: FakeMicTrack[] = [];
  clone() {
    const copy = new FakeMicTrack();
    this.copies.push(copy);
    return copy;
  }
  stop() {
    this.readyState = "ended";
  }
  end(notify = true) {
    this.readyState = "ended";
    this.copies.forEach((copy) => copy.end(false));
    if (notify) this.dispatchEvent(new Event("ended"));
  }
}
/** Mics the device hands out after the first, in order: the renewed mics. */
const nextMics: Promise<FakeMediaStream>[] = [];
let notices: CallNotice[];

/** The call the last openCall started. */
let call: HostCall;

function openCall() {
  notices = [];
  call = startCall({ hostUrl: "https://host", grant: "g", botId: "b", onNotice: (notice) => notices.push(notice) });
  const socket = FakeSocket.last;
  socket.readyState = FakeSocket.OPEN;
  socket.onopen?.();
  return socket;
}

const directFrames = (socket: FakeSocket) => socket.sent.filter((frame) => frame.type === "screen-direct");
const voiceFrames = (socket: FakeSocket) => socket.sent.filter((frame) => frame.type === "voice-direct");
const lastScreen = () => notices.findLast((notice) => notice.type === "screen-stream");
/** The audio element playing the room's voice track. */
const roomVoice = () => FakeAudio.all.find((audio) => (audio.srcObject as FakeMediaStream | null)?.tracks[0] === voiceTrack);
/** The mic getUserMedia hands the page; awaiting it lets the page's own continuation run first. */
const micStream = Promise.resolve(new FakeMediaStream([micTrack]));
const cameraTrack = { kind: "video", stop() {} };
const cameraStream = Promise.resolve(new FakeMediaStream([cameraTrack]));
/** Lets the page's pending promise chains (an answer, a report) run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  rooms.length = 0;
  nextMics.length = 0;
  stills.length = 0;
  mics.length = 0;
  FakeAudio.all = [];
  FakePeer.all = [];
  roomMicTrack.enabled = true;
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("MediaStream", FakeMediaStream);
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal("RTCPeerConnection", FakePeer);
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia: (constraints: { video?: unknown }) => (constraints.video ? cameraStream : (nextMics.shift() ?? micStream)) },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("callHost session room: screen", () => {
  it("plays the bot's screen from the voice session's room over WebRTC and tells the bot once it plays", () => {
    const socket = openCall();

    socket.receive({ type: "room", ...grant, expiresAt: 1_900_000_000 });
    expect(rooms).toHaveLength(1);
    expect(rooms[0].grant).toEqual(grant);
    expect(rooms[0].negotiated).toEqual([{ allowWebTransport: false }]);
    expect(directFrames(socket)).toEqual([]);

    rooms[0].tracks.get("screen")?.(screenTrack);
    expect(lastScreen()).toEqual({ type: "screen-stream", stream: new FakeMediaStream([screenTrack]) });
    expect(directFrames(socket)).toEqual([{ type: "screen-direct", room: "voice-1", on: true }]);
  });

  it("gives the screen back to the bridge when the room's screen stops", () => {
    const socket = openCall();
    socket.receive({ type: "room", ...grant, expiresAt: 1 });
    rooms[0].tracks.get("screen")?.(screenTrack);

    rooms[0].tracks.get("screen")?.(null);

    expect(lastScreen()).toEqual({ type: "screen-stream", stream: null });
    expect(directFrames(socket).at(-1)).toEqual({ type: "screen-direct", room: "voice-1", on: false });
    expect(rooms[0].disconnected).toBe(false);
  });

  it("hands a refreshed token to the joined leg, and moves to a new session's room", () => {
    const socket = openCall();
    socket.receive({ type: "room", ...grant, expiresAt: 1 });
    rooms[0].tracks.get("screen")?.(screenTrack);

    socket.receive({ type: "room", ...grant, token: "viewer-2", expiresAt: 2 });
    expect(rooms).toHaveLength(1);
    expect(rooms[0].refreshed).toEqual([{ ...grant, token: "viewer-2" }]);

    // A voice pick: the bot's new session has a new room.
    socket.receive({ type: "room", ...grant, room: "voice-2", token: "viewer-3", expiresAt: 3 });
    expect(rooms).toHaveLength(2);
    expect(rooms[0].disconnected).toBe(true);
    expect(directFrames(socket)).toEqual([
      { type: "screen-direct", room: "voice-1", on: true },
      { type: "screen-direct", room: "voice-1", on: false },
    ]);
    rooms[1].tracks.get("screen")?.(screenTrack);
    expect(directFrames(socket).at(-1)).toEqual({ type: "screen-direct", room: "voice-2", on: true });
  });

  it("leaves the room when the call ends", () => {
    const socket = openCall();
    socket.receive({ type: "room", ...grant, expiresAt: 1 });

    socket.receive({ type: "ended", reason: "bye" });

    expect(rooms[0].disconnected).toBe(true);
  });
});

describe("callHost session room: voice", () => {
  it("publishes a copy of the mic into the room and plays the session's voice there once the bot answers", async () => {
    const socket = openCall();
    socket.receive({ type: "room", ...grant, expiresAt: 1 });
    await micStream;
    expect(rooms[0].attached).toEqual([["audio", roomMicTrack]]);
    await rooms[0].attachResult;
    expect(voiceFrames(socket)).toEqual([]);

    rooms[0].tracks.get("audio")?.(voiceTrack);
    expect(voiceFrames(socket)).toEqual([{ type: "voice-direct", room: "voice-1", on: true }]);
    // No peer carries the voice: the room's plays before the bot answers.
    expect(roomVoice()?.muted).toBe(false);

    socket.receive({ type: "session-voice", on: true });
    expect(roomVoice()?.muted).toBe(false);
    socket.receive({ type: "session-voice", on: false });
    expect(roomVoice()?.muted).toBe(true);
  });

  it("takes a new mic when the device ends the mic during a long mute, so the caller is heard after the unmute", async () => {
    const first = new FakeMicTrack();
    const second = new FakeMicTrack();
    nextMics.push(Promise.resolve(new FakeMediaStream([first])), Promise.resolve(new FakeMediaStream([second])));
    const socket = openCall();
    socket.receive({ type: "room", ...grant, expiresAt: 1 });
    await settle();
    expect(rooms[0].attached.at(-1)?.[1]).toBe(first.copies[0]);

    call.mute(true);
    // The device takes the mic back while the caller is muted; the page asks for the next mic at once.
    first.end();
    expect(notices).toContainEqual({ type: "mic", live: false });
    await settle();
    expect(notices.at(-1)).toEqual({ type: "mic", live: true });

    call.mute(false);
    expect(rooms[0].attached.at(-1)?.[1]).toBe(second.copies[0]);
    expect(second.copies[0].enabled).toBe(true);
  });

  it("renews a mic that ended without its event when the caller unmutes", async () => {
    const first = new FakeMicTrack();
    const second = new FakeMicTrack();
    nextMics.push(Promise.resolve(new FakeMediaStream([first])), Promise.resolve(new FakeMediaStream([second])));
    const socket = openCall();
    socket.receive({ type: "room", ...grant, expiresAt: 1 });
    await settle();

    call.mute(true);
    first.end(false);
    call.mute(false);
    await settle();
    expect(rooms[0].attached.at(-1)?.[1]).toBe(second.copies[0]);
    expect(second.copies[0].enabled).toBe(true);
  });

  it("hands the voice back to the bridge when the room's leg fails, and takes it again once it is live", async () => {
    const socket = openCall();
    socket.receive({ type: "room", ...grant, expiresAt: 1 });
    await micStream;
    await rooms[0].attachResult;
    rooms[0].tracks.get("audio")?.(voiceTrack);
    socket.receive({ type: "session-voice", on: true });

    rooms[0].phase({ name: "error" });
    expect(voiceFrames(socket).at(-1)).toEqual({ type: "voice-direct", room: "voice-1", on: false });
    expect(roomVoice()?.muted).toBe(true);
    // A late answer to the old state does not unmute a voice the bot relays again.
    socket.receive({ type: "session-voice", on: true });
    expect(roomVoice()?.muted).toBe(true);

    rooms[0].phase({ name: "live" });
    expect(voiceFrames(socket).at(-1)).toEqual({ type: "voice-direct", room: "voice-1", on: true });
  });

  it("keeps the voice on the bridge when the room refuses the mic", async () => {
    const socket = openCall();
    socket.receive({ type: "room", ...grant, expiresAt: 1 });
    rooms[0].attachResult = Promise.reject(new Error("refused"));
    await micStream;
    await rooms[0].attachResult.catch(() => undefined);

    rooms[0].tracks.get("audio")?.(voiceTrack);
    expect(voiceFrames(socket)).toEqual([]);
  });

  it("moves the mic from the room to the host's held peer while ⚡ fast mode is on", async () => {
    const socket = openCall();
    socket.receive({ type: "rtc.offer", sdp: "offer", iceServers: [], camera: "2" });
    socket.receive({ type: "room", ...grant, expiresAt: 1 });
    await micStream;
    await rooms[0].attachResult;
    rooms[0].tracks.get("audio")?.(voiceTrack);
    expect(voiceFrames(socket)).toEqual([{ type: "voice-direct", room: "voice-1", on: true }]);
    expect(FakePeer.all).toEqual([]);

    socket.receive({ type: "fast", on: true });
    await settle();
    // Rooms first held the peer; ⚡ answers it so the mic reaches the bot at all.
    expect(FakePeer.all).toHaveLength(1);
    expect(socket.sent.filter((frame) => frame.type === "rtc.answer")).toEqual([{ type: "rtc.answer", sdp: "answer" }]);
    expect(FakePeer.all[0].micSent.at(-1)).toBe(micTrack);
    // The room's copy leaves the room: the hub drops the bot's mic audio while a browser publishes any.
    expect(rooms[0].detached).toBe(1);
    expect(voiceFrames(socket).at(-1)).toEqual({ type: "voice-direct", room: "voice-1", on: false });

    socket.receive({ type: "fast", on: false });
    expect(rooms[0].attached).toHaveLength(2);
    expect(roomMicTrack.enabled).toBe(true);
    await rooms[0].attachResult;
    await settle();
    expect(voiceFrames(socket).at(-1)).toEqual({ type: "voice-direct", room: "voice-1", on: true });
    expect(FakePeer.all[0].micSent.at(-1)).toBe(null);
  });

  it("silences the room's copy of the mic while it is muted, and takes it out while ⚡ has it on the peer", async () => {
    const socket = openCall();
    socket.receive({ type: "rtc.offer", sdp: "offer", iceServers: [], camera: "2" });
    socket.receive({ type: "room", ...grant, expiresAt: 1 });
    await micStream;
    call.mute(true);
    expect(roomMicTrack.enabled).toBe(false);
    socket.receive({ type: "fast", on: true });
    expect(rooms[0].detached).toBe(1);
    call.mute(false);
    expect(rooms[0].attached).toHaveLength(1);
    socket.receive({ type: "fast", on: false });
    expect(rooms[0].attached).toHaveLength(2);
    expect(roomMicTrack.enabled).toBe(true);
  });

  it("keeps the mic in the room under ⚡ on a host that offers no peer, and sends the bot its audio on the socket", async () => {
    const socket = openCall();
    socket.receive({ type: "room", ...grant, expiresAt: 1 });
    await micStream;
    expect(mics).toEqual([]);
    socket.receive({ type: "fast", on: true });
    expect(roomMicTrack.enabled).toBe(true);
    expect(rooms[0].detached).toBe(0);
    expect(mics).toEqual([expect.objectContaining({ track: micTrack, stopped: false })]);
    socket.receive({ type: "fast", on: false });
    expect(mics).toEqual([expect.objectContaining({ track: micTrack, stopped: true })]);
  });
});

describe("callHost with no peer: one audio path", () => {
  const noRoom = "No direct audio connection. Sound goes over the call connection instead.";
  const statuses = () => notices.flatMap((notice) => (notice.type === "status" ? [notice.text] : []));
  const botAudio = (socket: FakeSocket) => socket.onmessage?.({ data: new ArrayBuffer(4) });

  /** The mic up and the bot ready, as a host with no peer has it. */
  async function readyCall(ready: object = { type: "ready" }) {
    const socket = openCall();
    await micStream;
    socket.receive(ready);
    return socket;
  }

  async function joinRoom(socket: FakeSocket) {
    socket.receive({ type: "room", ...grant, expiresAt: 1 });
    await rooms[0].attachResult;
    rooms[0].tracks.get("audio")?.(voiceTrack);
    socket.receive({ type: "session-voice", on: true });
  }

  /** Says `word` into the mic and names what carried it: the socket, or the room that has the mic. */
  function say(socket: FakeSocket, word: string) {
    mics.forEach((mic) => mic.hear(word));
    return [
      ...socket.heard.filter((heard) => heard === word).map(() => "socket"),
      ...(voiceFrames(socket).at(-1)?.on === true ? ["room"] : []),
    ];
  }

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([{ type: "ready" }, { type: "ready", rooms: false }])("sends and plays the sound on the socket when the call has no room (%o)", async (ready) => {
    const socket = await readyCall(ready);
    expect(say(socket, "two")).toEqual(["socket"]);
    botAudio(socket);
    expect(played).toHaveLength(1);
    played.length = 0;
  });

  it("tells the caller when the browser will not give up the mic's sound for the socket", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await readyCall({ type: "ready", rooms: false });
    mics.at(-1)!.fail(new Error("no worklet"));
    expect(notices.at(-1)).toEqual({ type: "status", text: "The bot cannot hear you: no worklet. Hang up and call again." });
  });

  it("carries every word once when the room joins late", async () => {
    const socket = await readyCall();
    expect(say(socket, "what")).toEqual(["socket"]);
    socket.receive({ type: "room", ...grant, expiresAt: 1 });
    // Joining: the mic is not in the room yet.
    expect(say(socket, "is")).toEqual(["socket"]);
    await rooms[0].attachResult;
    rooms[0].tracks.get("audio")?.(voiceTrack);
    expect(say(socket, "two")).toEqual(["room"]);
    expect(say(socket, "plus")).toEqual(["room"]);
    botAudio(socket);
    expect(played).toEqual([]);
  });

  it("plays the bot once on a call with a room: the room's voice, never the socket's too", async () => {
    const socket = await readyCall();
    await joinRoom(socket);
    botAudio(socket);
    expect(roomVoice()?.muted).toBe(false);
    expect(played).toEqual([]);
    // The server sends binary audio only to a page that says it plays it.
    expect(socket.sent[0]).toMatchObject({ type: "start", pcm: true });
  });

  it("carries every word once when the room drops mid-call and comes back", async () => {
    const socket = await readyCall();
    await joinRoom(socket);
    expect(say(socket, "what")).toEqual(["room"]);
    rooms[0].phase({ name: "error" });
    expect(say(socket, "is")).toEqual(["socket"]);
    botAudio(socket);
    expect(played).toHaveLength(1);
    rooms[0].phase({ name: "live" });
    expect(say(socket, "two")).toEqual(["room"]);
    botAudio(socket);
    expect(played).toHaveLength(1);
    played.length = 0;
  });

  it("says on the page and in the log that it got no room, until one carries the voice", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const socket = await readyCall();
    expect(statuses()).not.toContain(noRoom);
    vi.advanceTimersByTime(10_000);
    expect(statuses().at(-1)).toBe(noRoom);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("no direct audio connection"));
    await joinRoom(socket);
    expect(statuses().at(-1)).toBe("Connected");
  });

  it("leaves the socket to control frames when the host offers a peer", async () => {
    const socket = openCall();
    socket.receive({ type: "rtc.offer", sdp: "offer", iceServers: [], camera: "2" });
    await micStream;
    socket.receive({ type: "ready", rooms: false });
    mics.forEach((mic) => mic.hear("two"));
    botAudio(socket);
    expect(socket.heard).toEqual([]);
    expect(played).toEqual([]);
    expect(statuses()).not.toContain(noRoom);
  });
});

describe("callHost fallback peer", () => {
  const offer = { type: "rtc.offer", sdp: "offer", iceServers: [], camera: "2" };
  const answers = (socket: FakeSocket) => socket.sent.filter((frame) => frame.type === "rtc.answer");

  it("holds the host's offer while the rooms carry the call, and reports no fallback", async () => {
    const socket = openCall();
    socket.receive(offer);
    socket.receive({ type: "ready" });
    await settle();
    expect(FakePeer.all).toEqual([]);
    expect(answers(socket)).toEqual([]);

    socket.receive({ type: "ended", reason: "done" });
    await settle();
    expect(socket.sent.find((frame) => frame.type === "rtc.report")).toEqual({
      type: "rtc.report",
      reason: "done",
      stats: { fallback: null },
    });
  });

  it("answers the held offer at once when the host's ready says it has no rooms", async () => {
    const socket = openCall();
    socket.receive(offer);
    socket.receive({ type: "ready", rooms: false });
    await settle();
    expect(FakePeer.all).toHaveLength(1);
    expect(answers(socket)).toEqual([{ type: "rtc.answer", sdp: "answer" }]);

    call.hangUp();
    await settle();
    expect(socket.sent.find((frame) => frame.type === "rtc.report")).toMatchObject({ stats: { fallback: "no rooms" } });
  });

  it("answers the held offer when the caller takes the screen, and sends the take once control opens", async () => {
    const socket = openCall();
    socket.receive(offer);
    call.setControl(true);
    await settle();
    expect(FakePeer.all).toHaveLength(1);
    expect(answers(socket)).toEqual([{ type: "rtc.answer", sdp: "answer" }]);

    const sent: unknown[] = [];
    const channel = { label: "control", readyState: "open", send: (data: string) => sent.push(JSON.parse(data)) };
    FakePeer.all[0].ondatachannel?.({ channel });
    expect(sent).toEqual([{ type: "control", human: true }]);

    call.hangUp();
    await settle();
    expect(socket.sent.find((frame) => frame.type === "rtc.report")).toMatchObject({ stats: { fallback: "control" } });
  });

  it("sends control and input on the socket to a host that offers no peer", async () => {
    const socket = openCall();
    call.setControl(true);
    call.sendInput({ kind: "text", text: "hi" });
    await settle();
    expect(FakePeer.all).toEqual([]);
    expect(socket.sent.slice(-2)).toEqual([
      { type: "control", human: true },
      { type: "input", kind: "text", text: "hi" },
    ]);
  });

  it("sends the camera as stills on the socket until the peer carries it", async () => {
    const socket = openCall();
    socket.receive(offer);
    await call.setCamera(true);
    expect(stills).toHaveLength(1);
    expect(stills[0].maxChars).toBeLessThan(16 * 1024);
    stills[0].onStill("jpeg-1");
    expect(socket.sent.at(-1)).toEqual({ type: "camera", mime: "image/jpeg", data: "jpeg-1" });

    call.setControl(true);
    expect(stills[0].stopped).toBe(true);
  });
});

describe("callHost screen shape", () => {
  const aspects = (socket: FakeSocket) => socket.sent.filter((frame) => frame.type === "aspect");

  it("holds the caller's shape until the bot is ready, then sends each change once", () => {
    const socket = openCall();
    call.setAspect(390, 844);
    expect(aspects(socket)).toEqual([]);

    socket.receive({ type: "ready", sessionId: "s1" });
    call.setAspect(780, 1688); // the same shape
    call.setAspect(844, 390);
    expect(aspects(socket)).toEqual([
      { type: "aspect", width: 390, height: 844 },
      { type: "aspect", width: 844, height: 390 },
    ]);

    // A restarted session (a voice pick) is told again.
    socket.receive({ type: "ready", sessionId: "s2" });
    expect(aspects(socket).at(-1)).toEqual({ type: "aspect", width: 844, height: 390 });
  });
});
