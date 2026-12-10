# Architecture

Notes for contributors. Each source file opens with a comment that explains it in more detail.

## Layout

| Path | Role |
| --- | --- |
| `src/index.ts` | Entry point: the `/urun-live` command, the shortcut, and the `set_screen_share`, `post_call_chat`, `ask_caller_to_take_over` and `create_*` tools |
| `src/controller.ts` | One call: the voice session, audio, delegations, avatar, screen share |
| `src/connection.ts`, `src/protocol.ts` | The realtime WebSocket and its frames |
| `src/audio.ts` | Local microphone and speaker through command-line audio tools |
| `src/bridge-audio.ts` | Web calls: the bridge WebSocket and its frame schema |
| `src/page-host.ts` | `/urun-live page`: serves the call page on this machine and bridges each call it starts |
| `src/router.ts` | The `urun-live:request` hook (below) |
| `src/avatar.ts`, `src/ltxDirector.ts`, `src/avatar-video.ts` | Avatar prompts, and the child process that streams the avatar |
| `video/ltx-tap.mjs` | That child process: it runs under Node and joins the avatar's realtime video room |
| `src/screen-room.ts`, `video/screen-pub.mjs`, `video/h264-rtp.mjs` | The shared screen, published into the voice session's room by a second Node process |
| `src/screen.ts`, `src/desktop.ts`, `src/human-input.ts`, `src/x11-input.ts`, `src/browser-activity.ts` | Screen share, the caller's input on it, and the agent's browser activity shown to the caller |
| `src/camera-stills.ts` | The caller's camera, sent to the voice agent as still images |
| `src/create/` | Create mode: the workspace, shot generator, recorder and export (below) |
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

The voice session has its own room too (the `room` frame). While a share is on, `src/screen-room.ts` publishes the screen there, and a page that plays it answers `screen-direct`. The page's leg in that room also sends the caller's mic and plays the session's voice, and answers `voice-direct` once both run. Each answer takes that stream off the bridge; a page that never joins the room keeps everything on the bridge.

## Create mode

Create mode turns a web call into a video workspace. The bot video stops showing the avatar and becomes the generator's viewfinder. Each shot the agent writes is recorded as a clip on a timeline, which the caller edits and exports. Create mode starts from the page's `create {on:true}` frame or the agent's `create_mode` tool (bot video turns on if it was off). Turning it off brings the avatar back.

- **Workspace.** It lives in `create/<slug>/` under omp's working directory. Only omp writes `workspace.json`, and it writes it atomically. The file holds the clips, the program order with trims, the overlays, the exports, and a `version` that every change bumps. Next to it are `clips/<id>.mp4` and `.jpg`, `overlays/<id>.html` and `exports/<id>/`. When a workspace is reopened, clips and exports that a crash left half-done are marked failed.
- **Shots.** `create_shot` builds the LTX prompt with `composeLtxPrompt`; its `say` is spoken by the shot's character, in LTX's own voice. The generator (`src/create/generator.ts`) sits behind a model-agnostic `Generator` interface. It writes one shot per 121-frame chunk, and writes the next shot only once the last one is streaming, so that no shot is cut short on screen. The voice agent's speech stays the call's audio; LTX's audio is only recorded.
- **Recording** (`src/create/recorder.ts`). A shot starts at the scene cut nearest its `streaming` status. It ends one shot length later (121 frames), or at the next shot's cut. The span is counted in frames and its audio in samples, not in arrival time, because the stream comes in bursts and stalls. Each clip is encoded to an mp4 with a keyframe every second.
- **Editing.** Clips are moved, trimmed or deleted with `create_edit` or the page's `create-edit {version, op}`. An edit naming an older version is refused. After every change the page gets the whole `timeline`. It pulls a clip's or an export's bytes with `create-play`; the bytes come back in `clip-data` chunks that keep every frame under 256 KiB.
- **Overlays.** `create_overlay` adds either a text title card or the agent's own HyperFrames composition.
- **Export.** `create_export` (or the page's `create-export`) renders the program and its overlays with `npx --yes hyperframes@0.10.32 render` to a 9:16, 1:1 or 16:9 mp4. HyperFrames needs Node.js 22.19 or newer, its headless Chrome (downloaded on first use) and about 1 GB of free disk.
