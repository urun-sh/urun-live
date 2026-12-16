# Architecture

Notes for contributors. Each source file opens with a comment that explains it in more detail.

## Layout

| Path | Role |
| --- | --- |
| `src/index.ts` | Entry point: the `/urun-live` command, the shortcut, and the `set_screen_share` and `create_*` tools |
| `src/controller.ts` | One call: the voice session, audio, delegations, avatar, screen share |
| `src/connection.ts`, `src/protocol.ts` | The realtime WebSocket and its frames |
| `src/audio.ts` | Local microphone and speaker through command-line audio tools |
| `src/bridge-audio.ts` | Web calls: the bridge WebSocket and its frame schema |
| `src/router.ts` | The `urun-live:request` hook (below) |
| `src/avatar.ts`, `src/ltxDirector.ts`, `src/avatar-video.ts` | Avatar prompts, and the child process that streams the avatar |
| `video/ltx-tap.mjs` | That child process: it runs under Node and joins the avatar's realtime video room |
| `src/screen.ts`, `src/desktop.ts`, `src/human-input.ts`, `src/x11-input.ts`, `src/browser-activity.ts` | Screen share, the caller's input on it, and the agent's browser activity shown to the caller |
| `src/front-door.ts`, `src/module.ts`, `src/module-runner.ts`, `src/skills.ts`, `skills/`, `src/dom.ts`, `src/act.ts`, `src/dexter.ts`, `src/dexter-held.ts`, `src/screen-room.ts`, `video/screen-pub.mjs` | ⚡ Fast mode: Sense arming modules on the caller's mic, the modules' code and its helpers, the voice agent's module-writing prompt and skills, Dexter's pointer gestures, and the screen published into the session's room (below) |
| `src/camera-stills.ts` | The caller's camera, sent to the voice agent as still images |
| `src/create/` | Create mode: the workspace, shot generator, recorder and export (below) |
| `src/config.ts`, `src/voices.ts`, `src/prompts.ts` | Key and endpoint, the voice list, prompt text |
| `app/` | The desktop app: the call page in an Electron window, packaged for macOS, Windows and Linux ([desktop-app.md](desktop-app.md)) |

## A spoken request

1. The voice agent transcribes the caller and opens a delegation when work is needed.
2. urun-live rebuilds the request from the transcript and offers it on the `urun-live:request` event.
3. Unless another extension claims it, the request becomes a normal agent turn in the session.
4. The agent's progress goes back as quiet context, and its final answer is spoken.

## Claiming requests

Another extension can take a spoken request before the coding agent sees it, for example to route "ask Alice ..." to a teammate. It listens for `urun-live:request` on omp's event bus and calls `claim()` synchronously. Then it answers through the returned responder: `progress(text)` is quiet and `answer(text)` is spoken. A claimed request never reaches the coding agent. See `src/router.ts`.

## Web calls

A call host connects a web call page to the session with `/urun-live bridge <ws-url>`. The bridge carries JSON control frames and the call's audio and video. The frame schema is documented at the top of `src/bridge-audio.ts`. Unknown frame types are ignored both ways.

The page fills the caller's screen. It sends the screen's shape as `aspect {width, height}` after `ready` and on every rotate or resize, or the shape the caller picks from the Shape control (9:16, 16:9, 1:1, 4:3; Match screen by default). The avatar is cropped to fill the stage while it matches the screen, and framed at the picked shape after a pick. The crop follows the avatar's face: twice a second the page finds it in a small greyscale copy of the frame (`faceFinder.ts`, pico's cascade) and eases `object-position` onto it (`faceFrame.ts`); after 2 s with no face it goes back to the frame's centre. A bot that handles `aspect` sizes its shared browser to it and asks the avatar for a matching stream; others ignore the frame, and the page still fills the screen.

## Avatar video

The avatar runs in a separate Node process (`video/ltx-tap.mjs`), so WebRTC and audio decoding stay out of omp. Its dependencies are installed with `npm ci --omit=optional` in `video/`. Without them, voice calls still work, and only `video on` refuses to start.

When the realtime API issues short-lived participant tokens, the tap refreshes its own token before it expires, and passes the bridge a play-only token for the avatar's room (the `avatar` frame). A call page that joins the room itself answers `avatar-direct`. From then on, the avatar's video and voice go straight from the room to the browser instead of through the bridge.

## Create mode

Create mode turns a web call into a video workspace. The bot video stops showing the avatar and becomes the generator's viewfinder. Each shot the agent writes is recorded as a clip on a timeline, which the caller edits and exports. Create mode starts from the page's `create {on:true}` frame or the agent's `create_mode` tool (bot video turns on if it was off). Turning it off brings the avatar back.

- **Workspace.** It lives in `create/<slug>/` under omp's working directory. Only omp writes `workspace.json`, and it writes it atomically. The file holds the clips, the program order with trims, the overlays, the exports, and a `version` that every change bumps. Next to it are `clips/<id>.mp4` and `.jpg`, `overlays/<id>.html` and `exports/<id>/`. When a workspace is reopened, clips and exports that a crash left half-done are marked failed.
- **Shots.** `create_shot` builds the LTX prompt with `composeLtxPrompt`; its `say` is spoken by the shot's character, in LTX's own voice. The generator (`src/create/generator.ts`) sits behind a model-agnostic `Generator` interface. It writes one shot per 121-frame chunk, and writes the next shot only once the last one is streaming, so that no shot is cut short on screen. The voice agent's speech stays the call's audio; LTX's audio is only recorded.
- **Recording** (`src/create/recorder.ts`). A shot starts at the scene cut nearest its `streaming` status. It ends one shot length later, or at the next shot's cut. Frames lost on the way are held over their gap, so the clip stays in sync with its audio. Each clip is encoded to an mp4 with a keyframe every second.
- **Editing.** Clips are moved, trimmed or deleted with `create_edit` or the page's `create-edit {version, op}`. An edit naming an older version is refused. After every change the page gets the whole `timeline`. It pulls a clip's or an export's bytes with `create-play`; the bytes come back in `clip-data` chunks that keep every frame under 256 KiB.
- **Overlays.** `create_overlay` adds either a text title card or the agent's own HyperFrames composition.
- **Export.** `create_export` (or the page's `create-export`) renders the program and its overlays with `npx --yes hyperframes@0.10.32 render` to a 9:16, 1:1 or 16:9 mp4. HyperFrames needs Node.js 22.19 or newer, its headless Chrome (downloaded on first use) and about 1 GB of free disk.

## Fast mode

⚡ Fast mode lets the call drive the shared screen itself, without a coding-agent turn per click, using only public APIs: the voice agent, the Sense SDK and Dexter. No server, model or hub change. It is off by default and off changes nothing: the call's one `voice-agent` session delegates as before, and no Sense or Dexter session opens. `/urun-live fast on` or the page's `fast {on}` turns it on.

Everything ⚡ does is a **module** (`src/module.ts`): an arming condition (a yes/no question about what the caller says) plus the code that does the task. The extension ships a few (`scroll_down`, `scroll_up`, `go_back`) and one more, the **escalation**, whose condition is "the caller asked for something to be done".

* Sessions: ⚡ on opens ONE Sense session and ONE Dexter session and holds both until ⚡ off closes them. The voice agent keeps its one session for the whole call; ⚡ never moves it, and no module or escalation reconnects anything. A voice pick or a redial starts a new voice session as before and appends the ⚡ prompt to it again. If Sense does not open, ⚡ stays off and the page shows "⚡ unavailable".
* Sense's front door (`src/front-door.ts`): with ⚡ on the page sends the caller's mic over the bridge to Sense (`sense-latest:bf16` through the `@urun-sh/sense` SDK, which dials and redials). Sense asks every module's condition of the mic on each wave (about 80 ms). A module whose condition turns true runs its code on the shown screen at once; a request no module covers is replayed once the caller stops speaking (the mic ring, from 0.8 s before they began) to the voice agent.
* Module code (`src/module-runner.ts`): the body of an async JavaScript function with `goto(url)`, `click(role, name)`, `fill(role, name, text)`, `press(key)`, `type(text)`, `evaluate(jsExpression)` (runs in the page over CDP and returns its value), `sleep(ms)` and `dexter(instruction)`: DOM and CDP first; Dexter, which sees only the screen and does one mouse gesture, only where the DOM will not do. Modules run one at a time, 60 s at most; the caller taking control stops the running one.
* Escalation: the voice agent (voice in, text out) is asked to write a new module. On ⚡ on `session.instructions.append` gives it the contract (`FAST_CONTRACT` in `src/skills.ts`, 500 tokens at most): never delegate, never speak, reply with one JSON `{name, when, code}`. The voice agent's reply is never shown or spoken; the first JSON object in it becomes a module that joins Sense's questions (`Session.setQuestions`, no new session) and runs now, and the next time the caller says it Sense arms it with no voice agent in between. A `delegation.created` during an escalation is never run; that hearing fails at once and the same words are replayed once more (a `FAST MODE` reminder goes before each replay, 8 s per hearing, 2 hearings). A reply that is not a module is refused and shown as a warning. At most 12 written modules are kept.
* Skills (`skills/*.md`, and `~/.omp/agent/urun-live/skills/*.md`): markdown written by Opus or omp that augments how the voice agent writes modules (which page does what, which helper to use); one append each, cut at 1800 characters, 8 at most. A skill never runs a task.
* Dexter (`src/dexter.ts`, `src/dexter-held.ts`): fast mode on also opens one `dexter` hub session beside Sense's on prod lax (`POST /v1/sessions`, Dexter's thin protocol v106 over its `thin_up`/`thin_down` streams), ready before any step needs it (config, a 1280x720 view, a warmup), and holds it until fast mode turns off or the call ends, which terminates it. A dexter session ends about 2.5 minutes after it starts whatever its traffic, so the hold renews it: at 90 s the next one opens beside it and takes over once ready and no gesture plays on it. Idle, a `keepalive` and the view go up every 20 s; a dropped session reopens. A module's `dexter(instruction)` call plays upstream's pointer loop on the shown screen: 30 Hz stills scaled to 1280x720 go up, and the rows Dexter answers play frame by frame until a held button is released (the shared browser through CDP screenshots and mouse events, the desktop through an ffmpeg x11grab stream and XTest). On the shared browser a drag is checked against its last quoted name: when the page shows an element of that name, a release off it fails the call with where it landed. `@msgpack/msgpack` is installed from `deps/` like Sense's client.
* Screen: While fast mode is on and a screen is shared, the call's H.264 screen (1920x1080, 15 fps) is published as stream `screen` into the room the session names in `session.media` (`src/screen-room.ts` runs `video/screen-pub.mjs` under Node). The session sees exactly what the caller sees.

The module helpers run through the same acts as before (`src/act.ts`): `goto` and `navigate` load an http(s) URL in the shown tab with `Page.navigate` (a bare host gets `https://`; it fails on the desktop), keys and text go over CDP on the shown tab or XTest on the desktop, and the page's cursor follows them through the tab's own `pointer` frames.

The caller taking control (`control {human:true}`) stops the running module between helper calls; while the caller holds the screen, modules are refused. Fast mode also keeps the share's 60 s idle timer from turning the share off.
