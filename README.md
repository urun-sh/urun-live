# urun-live

Talk to your [omp](https://github.com/can1357/oh-my-pi) or [Pi](https://github.com/badlogic/pi-mono) coding agent by voice, powered by [uRun](https://urun.sh)'s GPT-Live realtime API.

You speak; uRun's voice agent transcribes you and decides when to hand work to your coding agent. This extension turns each hand-off (a *client delegation*) into a normal agent turn in your session, then speaks the result back.

```
mic -> uRun GPT-Live (wss) -> session.input_transcript.delta + session.delegation.created
                                        |
                          pi.sendUserMessage(request)  ->  agent turn in your session
                                        |
       speaker <- session.output_audio.delta <- session.commentary.append (final answer)
```

It is a standalone extension built on the public extension API only (no core patches). It registers its own `/urun-live` command and `ctrl+alt+u`, so it never collides with omp's built-in `/live` or `ctrl+l`.

## Install

omp:

```sh
omp plugin install /path/to/urun-live        # or: omp plugin install @urun-sh/urun-live
# one-off, without installing:
omp -e /path/to/urun-live/src/index.ts
```

Pi:

```sh
pi install /path/to/urun-live
# or: pi -e /path/to/urun-live/src/index.ts
```

Audio uses command-line tools, so install one recorder and one player:

| OS | Install |
| --- | --- |
| macOS | `brew install sox` |
| Debian/Ubuntu | `sudo apt install sox` (or `alsa-utils`, or `ffmpeg`) |

Detected automatically: `rec`/`play` (sox), `arecord`/`aplay`, `paplay`, `ffmpeg`/`ffplay`. Use headphones, or leave the default echo gate on (the mic sends silence while the assistant is speaking).

## Paste your key, then talk

1. Get an API key from your uRun dashboard.
2. In omp/Pi run `/urun-live key` and paste it into the masked prompt. It is saved to `<agent dir>/urun-live.json` (`~/.omp/agent` for omp, `~/.pi/agent` for Pi) with mode `0600`, and never printed. Alternatively set `URUN_API_KEY` in your environment (it takes precedence).
3. Run `/urun-live` (or press `ctrl+alt+u`) and start speaking: "list the files in this repo and tell me which are tests". The reply is spoken and also appears in your session.

## Commands

| Command | What it does |
| --- | --- |
| `/urun-live` | Toggle a voice session |
| `/urun-live key [--clear]` | Paste (masked) or remove the stored API key |
| `/urun-live start` / `stop` | Start or end the session |
| `/urun-live text` | Connect without audio devices; drive with `say`/`play` |
| `/urun-live bridge <ws-url> [by]` | Voice call whose audio comes from and goes to that WebSocket instead of the mic/speaker (`by` names the caller) |
| `/urun-live say <text>` | Type what you would say (text injection is not answered by every uRun voice agent) |
| `/urun-live play <file>` | Stream an audio file as if spoken (needs ffmpeg) |
| `/urun-live mute` / `unmute` | Gate the microphone |
| `/urun-live headphones [on\|off]` | Disable the echo gate |
| `/urun-live endpoint [url\|reset]` | Show or set the API base URL |
| `/urun-live video [on\|off]` | The bot's avatar video beside the call (see Bot video); no argument shows its stats |
| `/urun-live video clip [65\|121]` | Frames per avatar clip: 65 (default) speaks sooner, 121 runs longer shots |
| `/urun-live avatar [prompt\|reset]` | Show or set the avatar's look and scene (kept in the key file) |
| `/urun-live status` | Key source, endpoint, session, video stats, recent transcript |

Environment: `URUN_API_KEY` (key), `URUN_BASE_URL` (endpoint origin, default `https://inference.urun.sh`), `URUN_LIVE_KEY_FILE` (key file path).

## Protocol notes

* WebSocket `GET /v1/live/sessions` with `Authorization: Bearer <key>`; first frame `session.start` carries `model` (`voice-agent`), `instructions`, `audio.format` (`audio/pcm`, 24000 Hz mono PCM16) and `delegation: {type: "client"}`.
* Per the GPT-Live spec, `session.delegation.created` carries only the delegation id. The request is reconstructed from the `session.input_transcript.delta` text received since the previous delegation.
* The coding agent's progress goes back as `session.thinking.append` (quiet), the final answer as `session.commentary.append` (spoken); both carry the `delegation_id` and are split into pieces under uRun's 2000-character per-append limit.

## Bridge

Orca uses `/urun-live bridge` for voice calls from admin.urun.sh: it types the command into the bot's chat, and the page's audio arrives over a loopback WebSocket from Orca, so the bot's own omp hears and answers. Closing either the socket or the live session ends both. The frame schema (v2) is at the top of `src/bridge-audio.ts`:

* Every media stream of the call rides the page's WebRTC leg at Orca; the bridge carries it to Orca only. Binary frames are PCM16 mono 24 kHz both ways until the `media` ack. Every other frame is JSON; unknown types are ignored. One frame is at most 1 MB.
* In: `mute {muted}`, `video-enable {who:'you'|'bot', on}`, `voice {voice}`, `media {video:'h264', camera?:'h264'}`, `media-tags`, `share {target:'browser'|'computer', on}`, `stop`.
* Out: `status {text}`, `ready {sessionId}`, `transcript {who, text}`, `state {mic, camera, botVideo}` (once after ready and after each mute or video-enable), `voices {voices:[{id, label, hint?}], voice}` (once after ready and after each `voice` pick), `share {browser, computer}` (once after ready, both off, and after every share change), `screen {on, title, source:'browser'|'desktop'}` (the shared screen goes on or off, or its title changes), `media {video:'h264', camera?:'h264'}`, `ended {reason}` then close 1000.
* `media`: Orca asks for `h264` when the call attaches, optionally with `camera`. The bot acks with what it takes; after the ack its binary frames carry a tag byte, 0 PCM, 1 one Annex-B H.264 access unit of the avatar (LTX's own stream passed through, 24 fps, starting at a keyframe; Orca repeats its last picture while LTX stalls), or 2 one of the shared screen (1920x1080, 15 fps, 4 Mbps baseline, keyframe every 2 s). Video before the ack is dropped.
* `media-tags`: Orca sends it after a `camera` ack; its binary frames after it carry a tag byte, 0 the caller's mic PCM, 4 one Annex-B H.264 access unit of the caller's camera (from the page's WebRTC camera track).

## Screen share

On a bridge call the caller can watch the bot's screen, like a Meet screen share. Two shares exist, both off and costing nothing until turned on: `browser`, the call's own Chromium, and `computer`, an Xvfb desktop omp's `computer` helpers drive. The caller turns either on or off with `share {target, on}`; the coding agent does the same with the `set_screen_share {target, on}` tool, which the spoken-request prompt tells it to call before using a browser or the computer. Every change answers with `share {browser, computer}`, the state now; Orca types `/computer on` or `/computer off` into the bot's chat when `computer` flips, and `/computer off` at hang-up. A share goes off when turned off, after 60 s with the coding agent idle and no `browser` or `computer.` tool use, on a failure, or when the call ends.

`browser` launches a headless Chromium (`URUN_LIVE_CHROMIUM`, else the newest Playwright Chromium, else one on PATH; needs `ffmpeg`). Bots' homes are a network filesystem that pages a cold Chromium in at about 27 MB/s (over 15 s per launch), so at call start the extension copies that install to the pod's local disk (`$TMPDIR/urun-live-chromium/`, once per install and pod; a file copy, no Chromium runs) and launches the copy once it is there. `set_screen_share` returns `app: "http://127.0.0.1:<port>"`, its CDP endpoint, for omp's stock `browser` tool. Chromium opens on a plain "Browser ready" page, so `screen {on:true, title, source:'browser'}` and frames go up as soon as it runs; `src/screen.ts` then follows the tab the agent last opened or navigated off `about:blank`, and CDP `Page.startScreencast` frames feed one ffmpeg at a steady 15 fps (a still page repeats its last frame).

`computer` starts `Xvfb` (`URUN_LIVE_XVFB`, else on PATH) on a free display from `:90`, 1920x1080, and points the bot's process at it (`DISPLAY`, also through libc for omp's native helpers). On it starts the host's desktop session (`URUN_LIVE_DESKTOP_SESSION`, else `urun-desktop-session` on PATH; none leaves the display bare): on the orca-server image an XFCE desktop with Chromium, a terminal, a file manager, a text editor, VS Code, LibreOffice, image and PDF viewers and a calculator, which `computer.apps.list()` lists and `computer.apps.open()` starts. The session leads its own process group. Apps the agent opens are children of omp, outside that group, and VS Code outlives its X server. So turning the share off ends the group, then every process started with this `DISPLAY` (read from `/proc/<pid>/environ`), then Xvfb, and nothing runs between calls. Its share is the whole display, grabbed by ffmpeg `x11grab`, `screen {on:true, source:'desktop'}` from the start.

The two are independent: each runs on its own, and turning one on or off never restarts the other (Chromium stays headless, off the desktop). With both on, the stage shows the one turned on last, then whichever the agent uses (the `browser` tool, or `computer.` in eval); turning one off puts the other on the stage without a `screen {on:false}` between.

Either way ffmpeg encodes 1920x1080 H.264 at a fixed size, so text stays legible, and sends it as tag-2 frames. `/urun-live status` shows the share's frame counts and rate.

## Voice

`voices` lists the voices the prod `voice-agent` member speaks (`src/voices.ts`): Graham (the default), Cole, Nigel, Diana, Ava, Mackenzie, and `input`, "My voice", which clones the caller from their last 3 s of call audio on the member's qwen3 mouth. A `voice {voice}` pick restarts the GPT-Live session with that `audio.output.voice` and the call's transcript as its `input` seed, because the member fixes a session's voice at `session.start`. The bridge, mute and video carry over; the coding agent's open requests are answered in the new session as session-wide commentary. An unknown id, or a session that fails to start, keeps the current voice. `voices.voice` is always the voice speaking.

## Bot video

`video-enable {who:'bot', on:true}` (or `/urun-live video on`) adds an avatar beside the voice session without restarting it: `video/ltx-tap.mjs`, a node child, dials the LTX realtime pool (`ltx-realtime:nvfp4`, the playground's avatar setup) with the same key, joins its WebRTC room, reassembles the H.264 track's RTP into access units without decoding or re-encoding them (from the first keyframe), which go down the bridge, and decodes the room's Opus `audio` track, the avatar's own voice, to PCM16 24 kHz. `src/avatar.ts` prompts it from the look (`/urun-live avatar`) plus what the bot is saying: listening while the user talks, speaking the bot's output transcript a clip at a time (6 words per 65-frame clip, 12 per 121). A new look cuts to a new still; speech alone keeps the face.

* While the avatar runs, its voice is the call's audio: from the avatar's first audio chunk, the bridge carries the avatar's PCM instead of the voice session's TTS, so voice and lips come from one clip. Video off (or the avatar ending) goes back to TTS. User speech while the avatar still speaks drops the rest of that reply's avatar audio.
* LTX has no audio input: it speaks the transcript text a clip render after the session's TTS would have. Measured on prod, end of the user's question to first voiced audio (three replies each): TTS 0.67-0.93 s; avatar 65 frames 5.7-7.7 s, 121 frames 12.4-13.6 s. Transcript frames still arrive on the TTS's timing, ahead of the avatar's voice.
* The node child needs `video/node_modules` (`npm ci --omit=optional` in `video/`; factory-apply does this). Without it, `video on` says so and the call goes on.
* The prompt is the LTX playground's own: `src/ltxDirector.ts` is platform `codebase/packages/garden/src/ltxDirector.ts` copied whole, so the default look (`LTX_AVATAR_START`, the playground's Avatar preset) and every clip's prompt (`composeLtxPrompt`, speaker avatar) come from the file the playground runs. Copy it again after that file changes: `gh api -H 'Accept: application/vnd.github.raw' repos/urun-sh/platform/contents/codebase/packages/garden/src/ltxDirector.ts > src/ltxDirector.ts`.
* The caller's camera goes to the voice session as stills: one ffmpeg (`src/camera-stills.ts`) decodes its access units to JPEGs, and the newest goes every 3 s while it changes, as a `conversation.item.create` `input_image` item. GPT-Live has no video input; the voice-agent member puts the latest still on the brain's next turn (urun-sh/examples#2413).

## Claiming a request (factory hook)

Before a spoken request becomes a coding-agent turn, it is offered on omp's event bus as `urun-live:request` with `{ text, claim() }`. A listener (the factory's `orca-bot-chat`, for "ask CEO ...") calls `claim()` synchronously and answers through the responder it returns (`progress(text)` quiet, `answer(text)` spoken); a claimed request never reaches the coding agent. No listener, or none claiming, leaves behaviour unchanged. See `src/router.ts`.

## Tests

```sh
bun test test
```

`test/mock-live-server.ts` is a spec-exact GPT-Live server used for the delegation round trip.

## License and credits

MIT. Derived from the built-in live voice module of [oh-my-pi](https://github.com/can1357/oh-my-pi) (c) Mario Zechner, Can Bölük, Stencil Labs; see `LICENSE`.
