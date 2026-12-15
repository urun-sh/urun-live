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
| `src/screen.ts`, `src/desktop.ts`, `src/human-input.ts`, `src/x11-input.ts` | Screen share and the caller's input on it |
| `src/front-door.ts`, `src/program.ts`, `src/executor.ts`, `src/dom.ts`, `src/act.ts`, `src/overlay.ts`, `src/screen-room.ts`, `video/screen-pub.mjs` | ⚡ Fast mode: Sense hearing the caller first, the planner's task programs and their steps, the session's acts and marks, and the screen published into its room (below) |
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

⚡ fast mode lets the voice session act on the shared screen itself instead of handing each step to the coding agent. It is off by default and turned on by the page's `fast {on}` frame (the ⚡ button, shown once the bot sends `fast`) or `/urun-live fast on`. Off, nothing below runs: the call's session is the voice agent, with no `session.fast` on the wire, no screen published and function calls ignored.

- **Front door** (`src/front-door.ts`). Sense hears the caller first. Turning fast mode on opens a Sense session through the `@urun-sh/sense` SDK (`sense-latest:bf16`; the SDK dials, opens its turns and redials) that answers, many times a second, who should handle what the caller is saying (`route`) and the live voice agent's turn questions, worded as in examples `qwen-voice-sense`: `user_speaking`, `eou_prob`, `mid_sentence_pause` and `thought_complete`. The caller's mic goes to Sense and into a 30 s ring, not to the planner. The first wave that hears the caller speaking starts an utterance. Once two waves in a row agree on a route other than "nothing new" or "not for the agent", the ring is replayed into the planner from 1 s before the utterance began and the live mic follows, so the caller never repeats themselves; Sense's route can land after the words end. Sense ends the turn by the voice agent's one-wave rule (P(end of turn) ≥ 0.7, nobody speaking, no mid-sentence pause, the thought complete); the planner keeps the mic through the pause after it, which its own ASR ends its turn on, and the next utterance Sense hears is Sense's alone again until its route is stable. If the SDK cannot redial Sense, fast mode ends.
- **Planner** (`src/controller.ts`). Turning fast mode on then moves the call to a new session, the way a voice pick does: model `s2s-fastmode` with the planner instructions (`PLANNER_INSTRUCTIONS` in `src/program.ts`), `session.fast {on}` and `turn_detection {type: pass_through}`. It hears only the turns Sense routes to it; each handed turn opens with a `Time now: YYYY-MM-DD HH:MM:SS UTC` text item (audio after a gap of over 1 s is a new turn). Its reply text is a task program; its audio never plays and the avatar does not speak it. Turning fast mode off closes Sense and moves the call back to the voice agent, seeded with the transcript. A move that fails keeps the mode in force.
- **Executor** (`src/program.ts`, `src/executor.ts`, `src/dom.ts`). The program is Python-shaped; `src/program.ts` holds its grammar, `src/executor.ts` runs it. Statements: `step(name, until, do=lambda: …, timeout_s=5)`, `repeat(name, until, do, every_s, timeout_s=30)`, `when(name, event, do, timeout_s=120)`, bare `overlay.*`/`answer(text)`, `cancel()` and `done()`. `do` is one action or a list run in order: `dom.click(role, name)`, `dom.fill(role, name, text)`, `dom.format(role, name, text, underline?, bold?, italic?, color?, size?, font?)` (the editor's own `execCommand` on every occurrence, or on the element holding exactly the text), `keys.press(key)`, `keys.type(text)`, `pointer.click|double_click(x, y)`, `pointer.drag(x1, y1, x2, y2)`, `browser.go(url)`, `overlay.text|box|circle|arrow|checklist|check|clear(...)` and `answer(text)` (an `answer` text mark top centre). Each statement runs the moment its parentheses close in the stream, while the planner is still writing. A step acts first, then is confirmed: on the shared browser the page answers for its last non-overlay action (a filled field holds its text, a toggle reads `aria-pressed`, text that `until` quotes in single quotes shows up) before the next step; on the desktop Sense (`sense-latest` on `/v1/systemone`, one yes/no question on a fresh still) answers in the background, for at least 8 s, while the next step runs. A step of overlays only is not checked. `repeat` runs its actions every `every_s` while Sense polls `until`, and fails at its timeout; `when` polls its event with Sense in the background, runs its actions once, and keeps watching after `done()`. `done()` waits for the Sense answers and asks Sense the last `until` once more. A step that does not work stops its program and sends the planner a `[fast loop]` text item naming it and the steps that worked. Programs are continuous: the planner writes one per clause while the caller talks, and each new program runs after the ones before it; one that opens with `cancel()` stops every earlier program, repeat and watcher as it parses. DOM steps find their control in the accessibility tree (`Accessibility.queryAXTree`, exact name, then a case-insensitive substring) and need the shared browser; on the desktop they fail and the planner hears why.
- **Wire** (`src/protocol.ts`). `session.start` carries `session.fast {on}` and `turn_detection`. The session calls functions with `response.function_call_arguments.done`; each is answered with a `conversation.item.create` `function_call_output`. The caller taking control sends `session.user_preempt {at}`.
- **Screen.** While fast mode is on and a screen is shared, the call's H.264 screen (1920x1080, 15 fps) is published as stream `screen` into the room the session names in `session.media` (`src/screen-room.ts` runs `video/screen-pub.mjs` under Node). The session sees exactly what the caller sees.
- **Act** (`src/act.ts`). `act({kind, x?, y?, path?, dx?, dy?, text?, keys?, url?, target?})` → `{ok, error?, ms}`. Points are pixels of the published frame. On the shared browser, a `target` (`css`, or `ax_ref` as a DOM backend node id) is scrolled into view and hit at its centre; when it is missing the act falls back to `x, y`, mapped through the letterbox into the page. Input goes over CDP (`Input.*`), on the desktop through X11 (`src/x11-input.ts`). `navigate` loads `url` (http or https; a bare host gets `https://`) in the shown tab with `Page.navigate`, and fails on the desktop. Acts run one at a time; drags and moves step 40 px at a time so the page sees real motion.
- **Preempt.** The caller taking control (`control {human:true}`) aborts the running act between steps, answers it `{ok:false}`, and sends `session.user_preempt`. While the caller holds control, acts are refused.
- **Overlay** (`src/overlay.ts`). `overlay({id, shape: circle|arrow|box|text|clear, ..., style?: {color?, size?}})` → `{ok}` is forwarded to the page as an `overlay` frame and drawn over the shared screen in frame pixels; `clear`, fast mode off or the screen going off removes marks. The planner's overlay actions send the same frames; `Marks` (`src/program.ts`) keeps their state, so a restyle keeps the text, and draws a checklist as one text mark per item (`id.i`).
