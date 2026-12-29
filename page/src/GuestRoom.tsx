"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { CallChat, CC, captionsAfter, CHAT, chatAfter, type ChatMessage, Control, HANG_UP, Icon, type Line } from "./CallRoom";
import { CHAT_MAX_CHARS } from "./callHost";
import { CreateStrip } from "./create/CreateStrip";
import type { CreateTimeline } from "./create/createTimeline";
import { type MonitorSource, ProgramMonitor } from "./create/ProgramMonitor";
import { useCreateMedia } from "./create/useCreateMedia";
import { type GuestCall, type GuestNotice, joinAsGuest } from "./guestHost";

/** How long a refused edit's reason shows. */
const REFUSAL_MS = 6_000;
const NAME_MAX = 40;

type Step = { at: "name" } | { at: "waiting" } | { at: "joined"; steer: boolean } | { at: "ended"; reason: string };

/**
 * A guest's page for the host's Create workspace, opened from their invite link: a name, then a wait
 * until the host lets them in, then the program's strip and monitor, the bot's video, captions and
 * chat. A guest who only watches plays the program and the exports; one let in to steer also edits,
 * exports and writes to the host, who may send a message on to the bot. No mic or camera: this page
 * never asks for one.
 */
export function GuestRoom(props: { hostUrl: string; code: string; botName: string; onAgain: () => void }) {
  const { botName } = props;
  const [step, setStep] = useState<Step>({ at: "name" });
  const [create, setCreate] = useState<CreateTimeline | null>(null);
  const [monitor, setMonitor] = useState<{ source: MonitorSource; key: number } | null>(null);
  const [botStream, setBotStream] = useState<MediaStream | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [captions, setCaptions] = useState(true);
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatSeen, setChatSeen] = useState(0);
  const [refusal, setRefusal] = useState<string | null>(null);
  const call = useRef<GuestCall | null>(null);
  const fetchMedia = useCallback((id: string) => call.current?.fetchCreateMedia(id), []);
  const createMedia = useCreateMedia(fetchMedia);
  const { add: addMedia, forget: forgetRequests } = createMedia;

  useEffect(() => () => call.current?.leave(), []);
  useEffect(() => {
    if (!refusal) return;
    const timer = setTimeout(() => setRefusal(null), REFUSAL_MS);
    return () => clearTimeout(timer);
  }, [refusal]);

  const onNotice = useCallback(
    (notice: GuestNotice) => {
      switch (notice.type) {
        case "seat":
          return setStep(notice.seat === "joined" ? { at: "joined", steer: notice.steer } : { at: "waiting" });
        case "transcript":
          return setLines((current) => captionsAfter(current, notice.who, notice.name, notice.text));
        case "chat":
          return setChat((current) => chatAfter(current, notice));
        case "video-stream":
          return setBotStream(notice.stream);
        case "create-timeline":
          return setCreate(notice.timeline);
        case "create-seek":
          return setMonitor({ source: { kind: "program", at: notice.at }, key: Date.now() });
        case "create-media":
          return addMedia(notice.id, notice.blob);
        case "create-refused":
          forgetRequests();
          return setRefusal(notice.reason);
        case "ended":
          call.current = null;
          setChatOpen(false);
          return setStep({ at: "ended", reason: notice.reason });
      }
    },
    [addMedia, forgetRequests],
  );

  if (step.at === "name") {
    return (
      <main className="oc-room oc-gone">
        <form
          className="oc-join"
          onSubmit={(event) => {
            event.preventDefault();
            const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
            if (!name) return;
            setStep({ at: "waiting" });
            call.current = joinAsGuest({ hostUrl: props.hostUrl, code: props.code, name, onNotice });
          }}
        >
          <h1>Join the workspace</h1>
          <p>You see nothing of the call until the host lets you in.</p>
          <label>
            Your name
            <input name="name" maxLength={NAME_MAX} autoComplete="name" autoFocus required />
          </label>
          <button type="submit" className="oc-again">
            Ask to join
          </button>
        </form>
      </main>
    );
  }

  if (step.at !== "joined") {
    return (
      <main className="oc-room oc-gone" aria-live="polite">
        <h1>{step.at === "waiting" ? "Waiting for the host" : step.reason}</h1>
        {step.at === "waiting" ? <p>They have been asked to let you in. Keep this page open.</p> : null}
        <button
          type="button"
          className="oc-again"
          data-quiet={step.at === "waiting" || undefined}
          onClick={step.at === "waiting" ? () => call.current?.leave() : props.onAgain}
        >
          {step.at === "waiting" ? "Cancel" : "Ask to join again"}
        </button>
      </main>
    );
  }

  const unread = chatOpen ? 0 : chat.slice(chatSeen).filter((message) => message.who !== "you").length;
  const toggleChat = (open: boolean) => {
    setChatOpen(open);
    setChatSeen(chat.length);
  };
  const sendChat = (text: string) => {
    const message = text.trim().slice(0, CHAT_MAX_CHARS);
    if (!message) return false;
    const id = call.current?.sendChat(message) ?? null;
    setChat((current) => [
      ...current,
      { key: id ?? `unsent-${current.length}`, who: "you", text: message, at: Date.now(), state: id ? "sending" : "failed" },
    ]);
    return true;
  };

  return (
    <main className="oc-room" data-phase="live" data-create="true" data-chat={chatOpen}>
      <header className="oc-top">
        <span className="oc-name">{botName}</span>
        <span className="oc-conn" role="status" data-phase="live">
          <i aria-hidden="true" />
          {step.steer ? "Guest · can edit" : "Guest · watching"}
        </span>
      </header>

      <section className="oc-stage" aria-label={`${botName}'s video`}>
        {botStream ? (
          <video
            className="oc-botvideo"
            data-fit="fill"
            ref={(video) => {
              if (video && video.srcObject !== botStream) video.srcObject = botStream;
            }}
            autoPlay
            muted
            playsInline
            aria-label={`${botName} video`}
          />
        ) : (
          <div className="oc-avatar">
            <span>{botName.slice(0, 1).toUpperCase()}</span>
          </div>
        )}
        {monitor && create ? (
          <ProgramMonitor
            key={monitor.key}
            timeline={create}
            source={monitor.source}
            media={createMedia.media}
            request={createMedia.request}
            onClose={() => setMonitor(null)}
          />
        ) : null}
        {refusal ? (
          <p className="oc-note" role="alert">
            Refused: {refusal}
          </p>
        ) : null}
      </section>

      {create ? (
        <CreateStrip
          timeline={create}
          readOnly={!step.steer}
          onPlay={(at) => setMonitor({ source: { kind: "program", at }, key: Date.now() })}
          onEdit={(op) => call.current?.editCreate(create.version, op)}
          onExport={(aspect) => call.current?.exportCreate(aspect)}
          onOpenExport={(id) => setMonitor({ source: { kind: "export", id }, key: Date.now() })}
        />
      ) : (
        <section className="oc-create" aria-label="Create">
          <p className="oc-create-empty">Loading the workspace…</p>
        </section>
      )}

      {captions && lines.length > 0 ? (
        <div className="oc-captions" aria-live="polite">
          {lines.map((line, index) => (
            <p key={index}>
              <b>{line.who === "bot" ? botName : line.name}</b> {line.text}
            </p>
          ))}
        </div>
      ) : null}

      <nav className="oc-controls" aria-label="Call controls">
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
        <button type="button" className="oc-btn oc-hangup" aria-label="Leave" onClick={() => call.current?.leave()}>
          <Icon path={HANG_UP} />
          <span className="oc-btn-text" aria-hidden="true">
            Leave
          </span>
        </button>
      </nav>

      {chatOpen ? (
        <CallChat
          botName={botName}
          messages={chat}
          phase="live"
          closed={step.steer ? undefined : "The host let you watch, not message"}
          to="the host"
          empty={`The host reads what you type here, and can send it to ${botName}.`}
          onSend={sendChat}
          onClose={() => toggleChat(false)}
        />
      ) : null}
    </main>
  );
}
