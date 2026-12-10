# Architecture

Notes for contributors. Each source file opens with a comment that explains it in more detail.

## Layout

| Path | Role |
| --- | --- |
| `src/index.ts` | Entry point: the `/urun-live` command, the shortcut and the `set_screen_share` tool |
| `src/controller.ts` | One call: the voice session, audio, delegations, avatar, screen share |
| `src/connection.ts`, `src/protocol.ts` | The realtime WebSocket and its frames |
| `src/audio.ts` | Local microphone and speaker through command-line audio tools |
| `src/bridge-audio.ts` | Web calls: the bridge WebSocket and its frame schema |
| `src/router.ts` | The `urun-live:request` hook (below) |
| `src/avatar.ts`, `src/ltxDirector.ts`, `src/avatar-video.ts` | Avatar prompts, and the child process that streams the avatar |
| `video/ltx-tap.mjs` | That child process: it runs under Node and joins the avatar's realtime video room |
| `src/screen.ts`, `src/desktop.ts`, `src/human-input.ts`, `src/x11-input.ts` | Screen share and the caller's input on it |
| `src/camera-stills.ts` | The caller's camera, sent to the voice agent as still images |
| `src/config.ts`, `src/voices.ts`, `src/prompts.ts` | Key and endpoint, the voice list, prompt text |

## A spoken request

1. The voice agent transcribes the caller and opens a delegation when work is needed.
2. urun-live rebuilds the request from the transcript and offers it on the `urun-live:request` event.
3. Unless another extension claims it, the request becomes a normal agent turn in the session.
4. The agent's progress goes back as quiet context, and its final answer is spoken.

## Claiming requests

Another extension can take a spoken request before the coding agent sees it, for example to route "ask Alice ..." to a teammate. It listens for `urun-live:request` on omp's event bus and calls `claim()` synchronously. Then it answers through the returned responder: `progress(text)` is quiet and `answer(text)` is spoken. A claimed request never reaches the coding agent. See `src/router.ts`.

## Web calls

A call host connects a web call page to the session with `/urun-live bridge <ws-url>`. The bridge carries JSON control frames and the call's audio and video. The frame schema is documented at the top of `src/bridge-audio.ts`. Unknown frame types are ignored both ways.

## Avatar video

The avatar runs in a separate Node process (`video/ltx-tap.mjs`), so WebRTC and audio decoding stay out of omp. Its dependencies are installed with `npm ci --omit=optional` in `video/`. Without them, voice calls still work, and only `video on` refuses to start.

When the realtime API issues short-lived participant tokens, the tap refreshes its own token before it expires, and passes the bridge a play-only token for the avatar's room (the `avatar` frame). A call page that joins the room itself answers `avatar-direct`. From then on, the avatar's video and voice go straight from the room to the browser instead of through the bridge.
