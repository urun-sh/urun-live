# Desktop app

`app/` packages the local call page (`/urun-live page`) as a desktop app for macOS, Windows and Linux. It is an Electron shell whose packaging, signing and CI are ported from [urun-sh/tau](https://github.com/urun-sh/tau). Tau's agent and UI are not part of it.

## How it finds the page

1. `URUN_LIVE_PAGE_URL`, if set.
2. An omp you started that already serves the page. `/urun-live page` writes its link to `urun-live-page.json` in the agent dir (owner-only, removed when that omp exits).
3. Otherwise the app starts its own omp: `omp --mode rpc --no-extensions -e <app>/urun-live/src/index.ts --cwd <folder>`, and sends it `/urun-live page`. The app sets `URUN_LIVE_PAGE_FILE`, so that omp writes the link there and opens no browser. The app answers omp's dialogs with "cancelled" and shows omp's warnings if no page comes.

The app ships its own copy of the extension (`src/`, `page/dist`, `video/` and their production dependencies). The page and the extension it talks to therefore always come from one commit. `--no-extensions` keeps an installed urun-live plugin from registering `/urun-live` twice.

omp itself is not bundled. The app looks for it on the login shell's PATH, because an app opened from Finder only gets launchd's PATH. `URUN_LIVE_OMP` overrides the path. The folder the agent works in is picked on first launch (File > Change Agent Folder…, or `URUN_LIVE_WORKSPACE`). omp uses your own agent dir (`~/.omp/agent`), so its models, keys and sessions are yours, and so is the agent's home (`<agent dir>/urun-live/home`, see the README): the app's omp and yours share memory and skills, and the app's call resumes the Home Chat. `OmpOptions.agentHome` in `app/src/omp.ts` is where an agent dir of the app's own would be passed.

The window shows only the page's origin. Other links open in your browser. The page gets the microphone, the camera, fullscreen and clipboard writes, and no other permission.

## Control computer bar

⌘⇧Space (Ctrl+Shift+Space on Windows and Linux) opens a floating text bar from any app, as does Call > Control Computer…. Enter sends what you typed into the call as if you had said it: to the voice agent, or to the planner in ⚡ fast mode. This is the same path as `/urun-live say`. The bar hides on Esc or when it loses focus. If the call is not live, it says why instead.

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
| ⌘⇧⌥F (Ctrl+Shift+Alt+F) | Turns ⚡ fast mode on or off, like the page's ⚡ button. A bot without fast mode ignores it. |
| ⌘⇧⌥X (Ctrl+Shift+Alt+X) | Stops what the coding agent is doing: it aborts the current turn of the omp the app started (RPC `abort`). The call goes on. |
| ⌘⇧⌥U (Ctrl+Shift+Alt+U) | Brings the call window to the front, or hides it if it is already in front. The call goes on while the window is hidden. |

Stop does not use Esc, as Skydive's double Esc does. A global Esc would stop every other app from getting Esc. If the page comes from an omp you started yourself, or from `URUN_LIVE_PAGE_URL`, the app cannot reach that agent. Stop then tells you to stop it where it runs.

## Screen mirror and your own screen

While the bot shares a screen it runs itself (its browser, or a call desktop on an Xvfb display) and the call window is hidden, minimized or behind another app, a small mirror of that screen stays on top of your other apps. It is on every desktop, full-screen apps included. It shows the agent's pointer on the browser and, in ⚡ fast mode, the agent's marks (box, circle, arrow, text). The marks land on what they point at because they are drawn on the screen's own picture. The mirror hides when the call window comes to the front, where the stage shows the same screen. You can move it and resize it. Once you close it, it stays closed until the next share.

When the app starts omp itself, the computer share is your own screen: omp gets `URUN_LIVE_OWN_SCREEN=1`, and the agent sees and drives the machine you sit at.

| OS | What is shared | Input | Needs |
| --- | --- | --- | --- |
| Linux | the X display in `DISPLAY` (every monitor) | XTest, with the `~/.Xauthority` cookie | an X11 session (not Wayland) |
| macOS | the main display (ffmpeg avfoundation) | CoreGraphics events (an `osascript` helper) | Accessibility and Screen Recording for the app |
| Windows | every monitor (ffmpeg gdigrab) | `SendInput` (a PowerShell helper) | nothing more |

All three need `ffmpeg` on `PATH`. No mirror opens for your own screen. In ⚡ fast mode its marks go on the screen itself instead, in a transparent window over the shared area that takes no clicks. That window is open only while there are marks, and closes when the share stops. macOS and Windows keep it out of the capture, so the agent does not see its own marks; on Linux the capture shows them too. On Linux it needs a compositing manager (GNOME, KDE and Xfce run one; a bare window manager such as i3 may not): without one a transparent window is black, so there are no marks at all. An omp you started yourself and the app attaches to keeps the call desktop and the mirror.

The page renders both windows into same-origin popups (`page/src/screenMirror.tsx`, `page/src/screenOverlay.tsx`). The app lets those two popups through by their names (`MIRROR_WINDOW`, `OVERLAY_WINDOW`), then places them (`app/src/mirror.ts`, `app/src/overlay.ts`). The share's side is `src/desktop.ts` (`OwnScreen`) and `src/native-input.ts`.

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
npm run package          # release/<platform>-unpacked
npm run dist             # dmg + zip (macOS), AppImage + deb (Linux), nsis (Windows)
node scripts/smoke-test-packaged-app.mjs <packaged binary> [--omp]
```

The smoke test launches the packaged app and asks its window over the DevTools protocol whether the call page is rendered. By default it serves `page/dist` itself. With `--omp`, the app starts omp as it would for a user.

## CI

`.github/workflows/desktop-app.yml` builds macOS arm64 and x64, Linux x64 and Windows x64 on pull requests that touch `app/` or the workflow, on `app-v*` tags and on demand. `docs/patches/desktop-app.yml` is where the bot proposes changes to it, since it cannot push workflows. Each job type-checks, tests, packages, smoke-tests the packaged app, checks the macOS signature, and uploads the installers with their update metadata (`latest-<os>-<arch>.yml`) and `SHA256SUMS`.

`docs/patches/test.yml` is the workflow for `.github/workflows/test.yml`. It runs on every pull request and every push to main, with no path filter, so its jobs can be required checks. `Test extension` runs `bun run typecheck` and `bun run test` at the root. `Test page` and `Test app` run `npm run typecheck` and `npm test` in `page/` and `app/`.

## Signing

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

Signed builds turn on the hardened runtime with `app/build/entitlements.mac.plist` (JIT, microphone, camera).

## Updates

electron-builder writes the update feed (`latest-*.yml`, publish target GitHub releases of urun-sh/urun-live) next to every installer. The app does not check for updates yet: on macOS, Squirrel only installs updates to an app signed with a Developer ID, so the updater is added together with signing.
