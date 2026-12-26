# urun-live

Talk to your [omp](https://github.com/can1357/oh-my-pi) or [Pi](https://github.com/badlogic/pi-mono) coding agent by voice (and video), powered by [uRun](https://urun.sh)'s realtime API.

<!-- Call screenshot: docs/call-view.png goes here once the local call page lands. -->

## Features

- **Voice.** Speak to your coding agent and hear it answer. Spoken requests become normal agent turns in your session, and the result is read back to you.
- **Avatar video.** On a web call, your agent can appear as a talking avatar, and you choose its look and scene.
- **Screen share.** On a web call, watch the agent work in its browser or on a full desktop, in the call or full screen (Esc brings the call back).
- **Take control.** Take over the shared screen with your own mouse and keyboard (press Take control, or just click or type on it), then hand it back, or talk to the agent after a few idle seconds and it takes the screen back.
- **Transcripts.** Both sides of the conversation are transcribed live in your session.
- **Voices.** On a web call, pick one of several voices, or have the agent speak in your own voice.
- **Create mode.** On a web call, direct short video shots live, cut them into a program, add titles, and export mp4s for 9:16, 1:1 or 16:9. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#create-mode).
- **⚡ Fast mode.** On a web call, ⚡ (or `/urun-live fast on`) runs your requests on the shared screen without a coding-agent turn, on shared models through their public APIs: the voice agent, Sense and Dexter. The call keeps its one voice-agent session; ⚡ on opens one Sense session and one Dexter session beside it, and ⚡ off closes both. Each request is a module: a yes/no question Sense asks about your words, and a short task program that runs the moment Sense says yes: clicks and typing by control name on the shared browser, keys on either screen, and pointer gestures (drags, clicks on what has no name) by Dexter. Each step is checked on the page or by Sense. When no module fits a request, the voice agent writes a new one, which joins Sense for the rest of the call; when it cannot, the call moves to a planner session that writes the task program as you talk, and can click, type, scroll and draw marks over the screen itself. Taking control of the screen stops it at once. Off by default; off, calls behave as before. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#fast-mode).

## Requirements

- omp or Pi.
- A uRun API key ([get one](https://docs.urun.sh/docs/console/api-keys)).
- An audio recorder and player for local voice: `sox` (macOS: `brew install sox`; Debian/Ubuntu: `sudo apt install sox`). `alsa-utils` and `ffmpeg` also work.
- Optional, for avatar video: Node.js 22 or newer.
- Optional, for screen share: `ffmpeg` and Chromium. The desktop share also needs `Xvfb`.
- Optional, for Create mode: avatar video's requirements and `ffmpeg`. Exports also need Node.js 22.19 or newer and about 1 GB of free disk.

## Install

```sh
omp plugin install github:urun-sh/urun-live          # omp
pi install git:github.com/urun-sh/urun-live          # Pi
```

Both install the extension with its dependencies. The call page (`/urun-live page`) and meeting join need omp.

Your agent's own model does the work you ask for. If it has none, as on a first run where you skip omp's sign-in, a call uses uRun's chat model on the same API key; `/model` changes it.

For avatar video, also install its dependencies, in `video/` of the installed copy (`~/.omp/plugins/node_modules/@urun-sh/urun-live`, or `~/.pi/agent/git/github.com/urun-sh/urun-live` for Pi):

```sh
cd ~/.omp/plugins/node_modules/@urun-sh/urun-live/video && npm ci --omit=optional
```

To run a checkout instead, install its dependencies first: `git clone https://github.com/urun-sh/urun-live && cd urun-live && npm install --omit=dev`, then `omp -e ./src/index.ts`.

For a window of its own instead of a browser tab, build the desktop app in `app/` (macOS, Windows, Linux). It shows the same call page and starts the omp bundled with it, so it needs no omp installed, or attaches to an omp that already serves the page. See [docs/desktop-app.md](docs/desktop-app.md).

## Configure

Set your API key in the environment:

```sh
export URUN_API_KEY=...
```

Or run `/urun-live key` inside omp or Pi and paste the key into the masked prompt. The key is saved to a file in your agent directory that only you can read.

## Quick start

1. Run `/urun-live`, or press `ctrl+alt+u`.
2. Say something like: "List the files in this repo and tell me which ones are tests."
3. Listen to the answer. Run `/urun-live` again to hang up.

Use headphones if you can. Without them, the mic stays silent while the agent speaks, so the agent doesn't hear itself.

## Commands

| Command | What it does |
| --- | --- |
| `/urun-live` | Start or stop a voice session (`ctrl+alt+u`) |
| `/urun-live key [--clear]` | Save or remove your API key |
| `/urun-live status` | Show the session, settings and recent transcript |
| `/urun-live mute` / `unmute` | Mute or unmute your microphone |
| `/urun-live headphones [on\|off]` | Tell urun-live you use headphones, so the mic stays live |
| `/urun-live say <text>` | Type a request instead of speaking it |
| `/urun-live play <file>` | Send an audio file as if you spoke it (needs `ffmpeg`) |
| `/urun-live text` | Start a session without audio devices; drive it with `say` and `play` |
| `/urun-live video [on\|off]` | Turn the avatar on or off during a web call |
| `/urun-live fast [on\|off]` | Show or set ⚡ fast mode: Sense arms modules on the caller's words and their programs act on the shared screen; with no module that fits, a planner session takes the request |
| `/urun-live avatar [look\|reset]` | Show or set the avatar's look and scene |
| `/urun-live page` | Open the call page in your browser, served from this machine: voice, avatar, camera, screen and chat |
| `/urun-live home [new\|forget <fact>\|remember <fact>]` | Show the agent's home, start a fresh Home Chat, or forget or add a memory line |
| `/urun-live bridge <ws-url>` | Connect a web call page to the session |
| `/urun-live endpoint [url\|reset]` | Show or set the uRun API endpoint |

## Settings

| Variable | Default | What it sets |
| --- | --- | --- |
| `URUN_API_KEY` | none | Your uRun API key. It takes precedence over a saved key. |
| `URUN_BASE_URL` | `https://inference.urun.sh` | The uRun API endpoint |
| `URUN_LIVE_KEY_FILE` | your agent directory | Where `/urun-live key` saves the key |
| `URUN_LIVE_CHROMIUM` | auto-detected | The Chromium binary for the browser share |
| `URUN_LIVE_XVFB` | `Xvfb` on `PATH` | The X server binary for the desktop share |
| `URUN_LIVE_DESKTOP_SESSION` | `urun-desktop-session` on `PATH` | The desktop session started on the shared desktop |
| `URUN_LIVE_OWN_SCREEN` | unset | `1`: the desktop share is this machine's own screen, not a new Xvfb display. The desktop app sets it for the omp it starts. |
| `URUN_LIVE_NODE` | `node` | The Node.js binary that runs avatar video |
| `URUN_LIVE_HOME` | `<agent dir>/urun-live/home` | The agent's home: `SOUL.md`, `MEMORY.md`, `memory/`, `skills/` |
| `URUN_LIVE_SENSE_MODEL` | `sense-latest` | The Sense model ⚡ fast mode asks about the shown screen (`/v1/systemone`) |

## How it works

urun-live connects your session to uRun's realtime voice agent. The voice agent listens, keeps up the conversation, and hands real work to your coding agent. Your agent's progress and answers flow back and are spoken to you. On a web call, the avatar is rendered live by uRun's realtime video model, and the shared screen is streamed from the agent's own browser or desktop.

Other extensions can claim spoken requests before they reach the coding agent, for example to route them to a teammate. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

The call page lives in [`page/`](page): React components for a web call through a call host. The host bridges the call's signaling over one WebSocket, `/voice/call`. The page takes the bot's voice, shared screen and avatar from their own realtime video rooms, and answers the host's single WebRTC peer only as a fallback: when a room does not carry its stream in time, when the bot's `ready {rooms: false}` says its session has no room (answered at once), or when the caller takes control of the shared screen. An app installs this repo at a commit (`github:urun-sh/urun-live#<sha>`), imports `CallRoom` from `@urun-sh/urun-live/page/src` and the styles from `@urun-sh/urun-live/page/src/call.css`, and transpiles `@urun-sh/urun-live`, which ships TypeScript sources. It brings its own `react` and `@urun-sh/openai`.

`/urun-live page` is the same page with no app: a server on `127.0.0.1` serves the prebuilt bundle in `page/dist` and is its call host. It offers no WebRTC peer, so every stream rides the rooms and the caller's control of the shared screen rides the socket. The link carries a random code in its fragment; only a page opened from that link can start a call. After changing the page, run `npm run build` in `page/` (`npm run build:check` fails while `page/dist` is stale).

### The agent's home

The plugin and `/urun-live page` share one home folder (`URUN_LIVE_HOME`). Each session starts with `SOUL.md` and the first 200 lines of `MEMORY.md` in its system prompt; when `MEMORY.md` changes outside the chat, the next turn gets the diff. Lines leave `MEMORY.md` only through a forget (the `memory_forget` tool or `/urun-live home forget`): a line removed any other way is put back when the turn ends, and a forget is kept in `.forgotten.jsonl` so another session's put-back cannot revive it. Lines added during a call are marked `· from: uRun Live call`.

Skills in `<home>/skills/<name>/SKILL.md` are linked into omp's `<agent dir>/skills` at session start (omp 19.1.1 does not run `resources_discover`); a clash with an existing skill is reported and left alone. A newly added skill shows from the next session. Pi gets them through `resources_discover`.

`/urun-live page` in a session with no messages resumes the Home Chat, the last session that ran a turn; `/urun-live home new` starts a fresh one. The home replaces omp's own memory: if `memory.backend` is on in `config.yml`, the plugin warns that both will load.

## Learn more

- [uRun documentation](https://docs.urun.sh)
- [Voice agent API](https://docs.urun.sh/docs/voice/use-the-voice-agent-api)
- [Realtime video](https://docs.urun.sh/docs/video/use-ltx-realtime-from-a-browser)

## License

MIT. Derived from the built-in live voice module of [oh-my-pi](https://github.com/can1357/oh-my-pi) (c) Mario Zechner, Can Bölük, Stencil Labs. See [LICENSE](LICENSE). The agent's home (`src/home/`) adapts code from [Orca](https://github.com/urun-sh/orca); see [NOTICE](NOTICE).
