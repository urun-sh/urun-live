// A guest's side of the call page's `/voice/call` socket (src/page-guest.ts in the extension says
// what a guest is sent and may send). No mic, camera or peer: the guest sends `start {grant, name}`
// with the invite's code, waits for the owner to let them in, then gets the Create workspace: its
// timeline and files, captions, chat, and the bot's video from its own room on a view-only token.
import { type AvatarRoom, browserReceivesH264, joinAvatarRoom, roomGrantOf, sameLeg } from "./avatarRoom";
import { CHAT_MAX_CHARS, type CallNotice } from "./callHost";
import { type CreateAspect, type CreateEditOp, type CreateTimeline, MediaAssembler, timelineOf } from "./create/createTimeline";

export type GuestNotice =
  | { type: "seat"; seat: "waiting" }
  | { type: "seat"; seat: "joined"; steer: boolean }
  | Extract<
      CallNotice,
      { type: "transcript" | "chat" | "video-stream" | "create-timeline" | "create-media" | "create-seek" | "create-refused" | "ended" }
    >;

export type GuestCall = {
  fetchCreateMedia(id: string): void;
  editCreate(version: number, op: CreateEditOp): void;
  exportCreate(aspect: CreateAspect): void;
  /** Send a chat message to the bot; returns its id (echoed back once it is in), or null when unsent. */
  sendChat(text: string): string | null;
  leave(): void;
};

export function joinAsGuest(options: {
  hostUrl: string;
  /** The invite link's code. */
  code: string;
  name: string;
  onNotice: (notice: GuestNotice) => void;
}): GuestCall {
  const { onNotice } = options;
  const socket = new WebSocket(`${options.hostUrl.replace(/^http/, "ws").replace(/\/$/, "")}/voice/call`);
  const media = new MediaAssembler();
  let timeline: CreateTimeline | null = null;
  let avatar: AvatarRoom | null = null;
  let chatCount = 0;
  let opened = false;
  let ended = false;

  const send = (frame: Record<string, unknown>) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
  };
  const leaveAvatar = () => {
    avatar?.leave();
    avatar = null;
  };
  const end = (reason: string) => {
    if (ended) return;
    ended = true;
    leaveAvatar();
    socket.close();
    onNotice({ type: "ended", reason });
  };

  const onAvatar = (frame: Record<string, unknown>) => {
    const next = roomGrantOf(frame);
    if (!next || !browserReceivesH264()) return;
    if (avatar && sameLeg(avatar.grant, next)) return avatar.refresh(next);
    leaveAvatar();
    const room = joinAvatarRoom(next, {
      onVideo: (stream) => {
        if (avatar === room) onNotice({ type: "video-stream", stream });
      },
      onDirect: () => {},
      onAudioBlocked: () => {},
    });
    // The shots' own sound and the bot's voice stay the owner's: a guest's video is silent live.
    room.setVoice(false);
    avatar = room;
  };

  const onFrame = (frame: Record<string, unknown>) => {
    switch (frame.type) {
      case "guest":
        if (frame.seat === "waiting") return onNotice({ type: "seat", seat: "waiting" });
        if (frame.seat === "joined") return onNotice({ type: "seat", seat: "joined", steer: frame.steer === true });
        return;
      case "ended":
        return end(typeof frame.reason === "string" && frame.reason ? frame.reason : "The call has ended.");
      case "avatar":
        return onAvatar(frame);
      case "state":
        if (frame.botVideo === "off" || frame.botVideo === false) {
          leaveAvatar();
          onNotice({ type: "video-stream", stream: null });
        }
        return;
      case "transcript": {
        const { who, name, text } = frame;
        if ((who !== "bot" && who !== "other") || typeof text !== "string") return;
        return onNotice({ type: "transcript", who, ...(typeof name === "string" ? { name } : {}), text });
      }
      case "chat": {
        const { who, name, id, text } = frame;
        if ((who !== "you" && who !== "bot" && who !== "other") || typeof text !== "string") return;
        return onNotice({
          type: "chat",
          who,
          ...(typeof name === "string" ? { name } : {}),
          ...(typeof id === "string" ? { id } : {}),
          text,
        });
      }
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
        const { clip, at, clipTime } = frame;
        if (typeof clip !== "string" || typeof at !== "number" || typeof clipTime !== "number") return;
        return onNotice({ type: "create-seek", clip, clipTime, at });
      }
      case "create-refused":
        return onNotice({ type: "create-refused", reason: typeof frame.reason === "string" ? frame.reason : "" });
    }
  };

  socket.onopen = () => {
    opened = true;
    send({ type: "start", grant: options.code, name: options.name });
  };
  socket.onmessage = (event: MessageEvent<unknown>) => {
    if (ended || typeof event.data !== "string") return;
    try {
      const frame: unknown = JSON.parse(event.data);
      if (typeof frame === "object" && frame !== null) onFrame(frame as Record<string, unknown>);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  };
  socket.onclose = () => end(opened ? "The call has ended." : "Could not reach the host. Their call may be over.");

  return {
    fetchCreateMedia(id) {
      send({ type: "create-play", id });
    },
    editCreate(version, op) {
      send({ type: "create-edit", version, op });
    },
    exportCreate(aspect) {
      send({ type: "create-export", aspect });
    },
    sendChat(text) {
      if (socket.readyState !== WebSocket.OPEN) return null;
      const id = `guest-${++chatCount}`;
      send({ type: "chat", id, text: text.slice(0, CHAT_MAX_CHARS) });
      return id;
    },
    leave() {
      end("You left.");
    },
  };
}
