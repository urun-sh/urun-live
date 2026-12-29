# Desktop app

`app/` packages the local call page (`/urun-live page`) as a desktop app for macOS, Windows and Linux. It is an Electron shell whose packaging, signing and CI are ported from [urun-sh/tau](https://github.com/urun-sh/tau). Tau's agent and UI are not part of it.

## How it finds the page

1. `URUN_LIVE_PAGE_URL`, if set.
2. An omp you started that already serves the page. `/urun-live page` writes its link to `urun-live-page.json` in the agent dir (owner-only, removed when that omp exits).
3. Otherwise the app starts an omp: `omp --mode rpc --no-extensions -e <app>/urun-live/src/index.ts -e <app>/urun-models/index.ts --model urun/<model> --cwd <folder>`, and sends it `/urun-live page`. The app sets `URUN_LIVE_PAGE_FILE`, so that omp writes the link there and opens no browser. The app answers omp's dialogs with "cancelled". If omp exits, finishes `/urun-live page` without a page, or serves none within 10 s, the window says in plain words that uRun Live could not start, with a Retry button. What omp said and the path of the app's log are behind its Details. Nothing the window says to a caller mentions omp.

A first launch asks for nothing but the uRun API key. With no `URUN_API_KEY` (the app's or the login shell's) and no key file, the window shows a page that opens the console in the browser, to create an account or to sign in, on its API keys page (`https://console.urun.sh/settings/api-keys`, the page `urun login` opens). When the caller comes back from there, the app reads the clipboard and takes a copied uRun key; the page also has a masked field to paste one. The key is checked with one `GET /v1/models`, kept encrypted with the operating system's store (the macOS Keychain, through Electron's `safeStorage`; where there is none the key is not saved and is asked for again next time), and passed to omp as `URUN_API_KEY`. It is never written to a file in plain text nor to the log.

The window then shows the credits left on the account (`GET https://api.urun.sh/v1/cli/credits`) and what a call costs, before the first call. Later starts read the credits again: a key uRun no longer knows is asked for again, and an account with none left gets a page that says so, with a link to add some. The Account menu shows the credits and changes the account. With a key from the environment or the key file none of this is shown. The prices are in `app/src/account.ts`.

The agent's model needs no second login: the uRun key is the login. The app's own omp extension (`app/urun-models/index.ts`, shipped as `Resources/urun-models/`) registers uRun's inference endpoint (`https://inference.urun.sh/v1`, OpenAI-compatible chat completions; `URUN_BASE_URL` overrides) as the provider `urun`, with the key read from `URUN_API_KEY`. Its models are the text models of the key's own `GET /v1/models` with a context window of at least 32768 (speech and perception models are left out), those serving now first, and reasoning is passed as uRun accepts it (`low`, `medium`, `xhigh`). At each start the app asks that listing once (4 s) and starts omp with `--model urun/<first model>`; `URUN_LIVE_MODEL` names another (`urun/<id>`). If uRun does not answer, the app starts omp without `--model` and omp picks for itself; `qwen3.8-27b:nvfp4` is built in, so there is always one to pick. The app never reads or edits `~/.omp/agent/models.yml`.

The app ships its own copy of the extension (`src/`, `page/dist`, `video/` and their production dependencies). The page and the extension it talks to therefore always come from one commit. `--no-extensions` keeps an installed urun-live plugin from registering `/urun-live` twice.

`URUN_LIVE_EXTENSION_DIR=<folder> npm run stage:extension` packages another build of the extension instead: a folder with `src/index.ts` and its dependencies installed, copied as it is beside this repo's call page. An `app.json` in it says what it asks of the app (`app/src/extension-needs.ts`):

- `env`: variables for its omp.
- `ownScreen: true`: it acts on this computer's own screen. On macOS the app then asks, before the call page, for Accessibility, Screen Recording and the microphone, on one page that shows which are on. macOS gives them to uRun Live, and its omp, a child of the app, acts under them. It does not attach to another omp, which would not have them.

The extension's side programs need a node: the app sets `URUN_LIVE_NODE` to `Resources/node-shim.sh`, which runs the app's own runtime as node.

The app bundles omp: a pinned release (`OMP_VERSION` in `app/scripts/stage-omp.mjs`, checked against the SHA-256 pinned there) in `Resources/omp/`, signed with the rest of the app. It needs no omp installed. It starts a system omp only when you configure one: `URUN_LIVE_OMP`, or `"omp": "<path>"` in `settings.json` in the app's user data folder (`~/Library/Application Support/uRun Live/` on macOS).

An app opened from Finder only gets launchd's environment, so the app takes the environment of your login shell (`$SHELL -ilc`), killed after 5 s if it does not answer: a `URUN_API_KEY` or model key exported in `~/.zshrc` reaches its omp, and so does the PATH with sox and ffmpeg. The folder the agent works in is the app's own `workspace` folder in its user data (`~/Library/Application Support/uRun Live/workspace` on macOS), created on first launch; File > Choose Agent Folder… (or `URUN_LIVE_WORKSPACE`) picks another, and File > Use the Default Agent Folder goes back. omp uses your own agent dir (`~/.omp/agent`), so its models, keys and sessions are yours, and so is the agent's home (`<agent dir>/urun-live/home`, see the README): the app's omp and yours share memory and skills, and the app's call resumes the Home Chat. omp still needs a model it can use: a login in that agent dir, or a provider's key in the environment. `OmpOptions.agentHome` in `app/src/omp.ts` is where an agent dir of the app's own would be passed.

The app also bundles ffmpeg, an LGPL build with no GPL or non-free part (the app is MIT, and libx264 is GPL), dynamically linked in `Resources/ffmpeg/` (`bin/ffmpeg` and its libraries, `LICENSE.txt`, `NOTICE.txt`). `app/scripts/stage-ffmpeg.mjs` builds it from FFmpeg's release tarball (SHA-256 pinned) on the machine that packages, for that machine's own OS and arch, so packaging needs gcc, make and pkg-config on Linux, the Xcode tools on macOS, and MSYS2 on Windows (GitHub's runners have it; the script installs gcc, make and nasm with pacman). The extension runs `ffmpeg` from PATH for screen share, the camera's stills and clips, so the app puts `Resources/ffmpeg/bin` first on its omp's PATH. No H.264 encoder is compiled in from a third party, and the extension (`src/h264-encoder.ts`) asks that ffmpeg what it has: libx264 if there is one (a system ffmpeg usually has), otherwise the operating system's:
- macOS: `h264_videotoolbox`, Apple's.
- Windows: `h264_mf`, Media Foundation's, the encoder Windows has.
- Linux: `libopenh264`, with Cisco's own binary, so that Cisco's H.264 patent licence for it applies (https://www.openh264.org/BINARY_LICENSE.txt). The app does not ship it. On the first start the app asks, in a plain dialog, whether to download it from `ciscobinary.openh264.org` (about 0.6 MB); it checks the file against a SHA-256 pinned in `app/src/openh264.ts`, keeps it in the app's data folder, and checks it again at each start. Help > "OpenH264 Video Codec provided by Cisco Systems, Inc." turns it off and on, as Cisco's licence requires, and Cisco's licence text is in the notices. ffmpeg links to `lib/libopenh264.so.8`, a loader of uRun's (`app/scripts/openh264-loader.c`) that has OpenH264's name and entry points and none of its code, and opens Cisco's binary from the link `URUN_OPENH264_LIBRARY` names (it exists only while the codec is downloaded and on, so switching takes effect at the next encode). Without it, ffmpeg runs, and only an H.264 encode says why it cannot. `URUN_LIVE_OPENH264=on` or `off` answers the question for a script.

`URUN_LIVE_H264_ENCODER` names an encoder instead (`libx264`, `h264_videotoolbox`, `h264_mf`, `libopenh264`). Help > FFmpeg Notice and Source… opens `NOTICE.txt`: the licence, where the source is, and the written offer. The libraries can be replaced with your own build of FFmpeg. The Linux build has x11grab (building it needs libxcb's headers: `libxcb1-dev libxcb-shm0-dev libxcb-xfixes0-dev libxcb-shape0-dev`), and no PulseAudio or ALSA. sox is not bundled.


The app logs how it started omp and what omp said to `omp.log` in its logs folder (`~/Library/Logs/uRun Live/` on macOS), rewritten at each launch. The page's code is not logged.

The window shows only the page's origin. Other links open in your browser. The page gets the microphone, the camera, fullscreen and clipboard writes, and no other permission. On macOS, before the system asks for the microphone or the camera, a plain dialog says what it is for and that the Mac will ask next (Continue / Not now); if the caller has refused before, it says so and opens the Privacy pane in System Settings. The words are in `app/src/consent.ts`. Screen Recording has the same step in the handler for `getDisplayMedia`; the page does not call it today, since the screen the agent sees is the agent's own, so the app asks the Mac for Screen Recording only if that changes. Windows and Linux show nothing of their own.

When the bot asks for the confirm button, the Mac app shows it in a small panel at the top right of the display the pointer is on, over other apps and full screen ones, not in the call window (`app/src/confirm-panel.ts`). The panel never takes the keyboard. The call page reports the button as shown only once macOS says the panel is uncovered and the screen is not locked.

## Control computer bar

⌘⇧Space (Ctrl+Shift+Space on Windows and Linux) opens a floating text bar from any app, as does Call > Control Computer…. Enter sends what you typed into the call as if you had said it, by the same path as `/urun-live say`. The bar hides on Esc or when it loses focus. If the call is not live, it says why instead.

The path: the bar window → the main process → the call page's preload (`window.urunDesktop.onCommand`) → `CallRoom`'s chat → the host's `{type:"chat"}` frame → `controller.say` in `src/page-host.ts`. The page echoes the text in its in-call messages, marked sent or not.

## Mic and push to talk

⌘⇧⌥M (Ctrl+Shift+Alt+M) mutes and unmutes the call's mic from any app, as does Call > Mute or Unmute. Holding ⌃Space (Ctrl+Space) in any app unmutes a muted mic until you let go: push to talk. When the mic is already on, holding the key changes nothing. If you mute or unmute while holding it, letting go keeps your choice.

Electron's global shortcuts report only key presses, never releases, so push to talk uses [uiohook-napi](https://github.com/SnosMe/uiohook-napi)'s system-wide key hook (`app/src/talk.ts`). It is a native module that ships prebuilt N-API binaries, so `npmRebuild` is off.
- macOS: the hook needs Accessibility. Until you allow it, the Call menu shows Allow Push to Talk…. That item asks for Accessibility and starts push to talk once you allow it.
- Linux: the hook sees X11 and XWayland keys only, and needs libXtst and libXt.
- If the hook cannot load, the menu says Push to Talk Unavailable and shows why. The rest of the app keeps working.
- macOS also uses ⌃Space to switch input sources when you have more than one. That still happens when you hold the key.

## Fast mode, stop, show and hide

Three more shortcuts work from any app, and each has an item in the Call menu:

| Shortcut | Does |
| --- | --- |
| ⌘⇧⌥F (Ctrl+Shift+Alt+F) | Turns ⚡ fast mode on or off, like the page's ⚡ button. A bot without fast mode ignores it: the extension offers none since #105, so for now it does nothing. |
| ⌘⇧⌥X (Ctrl+Shift+Alt+X) | Stops what the coding agent is doing: it aborts the current turn of the omp the app started (RPC `abort`). The call goes on. |
| ⌘⇧⌥U (Ctrl+Shift+Alt+U) | Brings the call window to the front, or hides it if it is already in front. The call goes on while the window is hidden. |

Stop does not use Esc, as Skydive's double Esc does. A global Esc would stop every other app from getting Esc. If the page comes from an omp you started yourself, or from `URUN_LIVE_PAGE_URL`, the app cannot reach that agent. Stop then tells you to stop it where it runs.

## Screen mirror and your own screen

While the bot shares a screen it runs itself (its browser, or a call desktop on an Xvfb display) and the call window is hidden, minimized or behind another app, a small mirror of that screen stays on top of your other apps. It is on every desktop, full-screen apps included. It shows the agent's pointer on the browser and the agent's marks (box, circle, arrow, freehand, text). The marks land on what they point at because they are drawn on the screen's own picture. The mirror hides when the call window comes to the front, where the stage shows the same screen. You can move it and resize it. Once you close it, it stays closed until the next share.

When the app starts omp itself, the computer share is your own screen: omp gets `URUN_LIVE_OWN_SCREEN=1`, and the agent sees and drives the machine you sit at.

| OS | What is shared | Input | Needs |
| --- | --- | --- | --- |
| Linux | the X display in `DISPLAY` (every monitor) | XTest, with the `~/.Xauthority` cookie | an X11 session (not Wayland) |
| macOS | the main display (ffmpeg avfoundation) | CoreGraphics events (an `osascript` helper) | Accessibility and Screen Recording for the app |
| Windows | every monitor (ffmpeg gdigrab) | `SendInput` (a PowerShell helper) | nothing more |

All three need `ffmpeg` on `PATH`. No mirror opens for your own screen. In ⚡ fast mode its marks go on the screen itself instead, in a transparent window over the shared area that takes no clicks. That window is open only while there are marks, and closes when the share stops. macOS and Windows keep it out of the capture, so the agent does not see its own marks; on Linux the capture shows them too. On Linux it needs a compositing manager (GNOME, KDE and Xfce run one; a bare window manager such as i3 may not): without one a transparent window is black, so there are no marks at all. An omp you started yourself and the app attaches to keeps the call desktop and the mirror.

The page renders both windows into same-origin popups (`page/src/screenMirror.tsx`, `page/src/screenOverlayWindow.tsx`). The app lets those two popups through by their names (`MIRROR_WINDOW`, `OVERLAY_WINDOW`), then places them (`app/src/mirror.ts`, `app/src/overlay.ts`). The share's side is `src/desktop.ts` (`OwnScreen`) and `src/native-input.ts`.

## Shortcut settings

Shortcuts are set in `settings.json` in the app's user data folder (on macOS, `~/Library/Application Support/uRun Live/`):
- `shortcuts.bar`, `.mic`, `.fast`, `.stop` and `.window` take [Electron accelerators](https://www.electronjs.org/docs/latest/api/accelerator). If one is taken, the app falls back to the default. If both are taken, only the menu item works.
- `shortcuts.talk` takes modifiers plus Space, a letter, a digit or F1–F24, for example `"Alt+F5"`. `""` turns push to talk off.

## Build

Builds and tests run in a uRun sandbox or in CI, not on shared machines.

```sh
cd app
npm ci
npm run typecheck && npm test
npm run package          # release/<platform>-unpacked; downloads the pinned omp and FFmpeg's source into build/omp-cache and build/ffmpeg-cache, and builds ffmpeg here (a few minutes; needs xz for `tar`, and on Linux gcc, make, pkg-config and libxcb's headers)
npm run dist             # dmg + zip (macOS), AppImage + deb (Linux), nsis (Windows)
node scripts/smoke-test-packaged-app.mjs <packaged binary> [--call]
```

`npm start` runs the app from this checkout, with omp staged in `build/omp` by `npm run stage:omp` and ffmpeg in `build/ffmpeg` by `npm run stage:ffmpeg`.

The smoke test launches the packaged app as on a clean machine (a fresh home, no omp configured) and asks its window over the DevTools protocol whether the call page is rendered, and the app's log whether the bundled omp served it. It also runs the ffmpeg in the app's resources, with only the system's PATH, through the screen share's command (the encoder the app names for the OS, checked for access-unit delimiters and parameter sets before every keyframe) and Create mode's clip command, and requires an LGPL build. Without `--call`, stand-in keys let omp start and serve the page; with `--call` and a real `URUN_API_KEY` it waits for the call to connect. On macOS it also re-signs a copy of the bundled omp ad hoc with the hardened runtime and `build/entitlements.mac.inherit.plist`, as a Developer ID build signs it, and proves that copy serves the page.

## CI

The app's version is `app/package.json`'s, except on a build of an `app-vX.Y.Z` tag, where it is `X.Y.Z` (`app/scripts/tag-version.mjs`, an electron-builder parent config reading `GITHUB_REF_TYPE` and `GITHUB_REF_NAME`). Installers, update metadata and the app's own version all follow it, so `app-v0.1.2` ships `urun-live-0.1.2-*`. Keep `package.json` at the latest tag's version.

`.github/workflows/desktop-app.yml` builds macOS arm64 and x64, Linux x64 and Windows x64 on pull requests that touch `app/` or the workflow, on `app-v*` tags and on demand. `docs/patches/desktop-app.yml` is where the bot proposes changes to it, since it cannot push workflows. Each job type-checks, tests, packages, smoke-tests the packaged app, checks the macOS signature, and uploads the installers with their update metadata (`latest-<os>-<arch>.yml`) and `SHA256SUMS`.

`docs/patches/test.yml` is the workflow for `.github/workflows/test.yml`. It runs on every pull request and every push to main, with no path filter, so its jobs can be required checks. `Test extension` runs `bun run typecheck` and `bun run test` at the root. `Test page` and `Test app` run `npm run typecheck` and `npm test` in `page/` and `app/`.

## Signing

On a Mac with `gh` signed in as a repo admin, one command makes the certificate and the Team Key and sets all six secrets below (it opens the two Apple pages and waits for your downloads):

```sh
curl -fsSL https://raw.githubusercontent.com/urun-sh/urun-live/main/scripts/mac-signing-setup.sh | bash
```

Without secrets, macOS builds are ad-hoc signed, the minimum arm64 macOS launches. Gatekeeper asks the user to allow the app once: Privacy & Security > Open Anyway. Windows builds are unsigned.

The workflow signs and notarizes once these repository secrets exist:

| Secret | What |
| --- | --- |
| `MAC_CSC_LINK` | Base64 of a "Developer ID Application" certificate exported as .p12 |
| `MAC_CSC_KEY_PASSWORD` | That .p12's password |
| `MAC_SIGNING_IDENTITY` | The certificate's name, e.g. `Developer ID Application: uRun Inc (TEAMID)` |
| `APPLE_API_KEY_BASE64` | Base64 of an App Store Connect API key (.p8) with the Developer role, for notarization |
| `APPLE_API_KEY_ID` | That key's ID |
| `APPLE_API_ISSUER` | The issuer ID from App Store Connect > Users and Access > Integrations |
| `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` | Optional: a Windows code-signing certificate (.pfx) and its password |

Signed builds turn on the hardened runtime with `app/build/entitlements.mac.plist` (JIT, microphone, camera) for the app, and `app/build/entitlements.mac.inherit.plist` for every other executable in it: Electron's helpers and the bundled omp. omp is a Bun executable that JITs and loads the native addon it extracts to `~/.omp/natives`, so that file adds `disable-executable-page-protection` and `disable-library-validation`. electron-builder signs `Resources/omp/omp` with the rest of the bundle, and notarization covers it.

## Updates

electron-builder writes the update feed (`latest-*.yml`, publish target GitHub releases of urun-sh/urun-live) next to every installer. The app does not install updates: on macOS, Squirrel only installs them to an app signed with a Developer ID, so the updater is added together with signing. It does say when there is one: at each start, and from Help > Check for Updates…, it compares its version with the newest `urun-live-app-vX.Y.Z` release here (`app/src/updates.ts`) and offers to open the download page.
