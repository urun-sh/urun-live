# ⚡ Fast mode

Fast mode is off by default. With it off, every request the caller makes goes to the coding agent
as a turn, the same as before fast mode existed. With it on, uRun's voice agent drives the call's
shared browser itself, one step at a time, and reaches the coding agent only when the screen cannot
do the job.

## Turning it on

- On the call page: the lightning button in the controls. The button shows only for a bot that has
  fast mode, which it announces with `fast {on: false}` after `ready`.
- From omp: `/urun-live fast on`, `/urun-live fast off`. `/urun-live fast` with no argument shows
  the mode. `/urun-live status` also shows the steps taken and their p50/p95 screen-change-to-action
  time.

Turning fast mode on also turns the browser share on, if it is not already. Fast mode needs a call
with the call page (a bridge).

## The pilot

The pilot (`src/fast.ts`, `Pilot`) is its own realtime session at
`<base url>/v1/realtime?model=<URUN_LIVE_PILOT_MODEL or voice-agent>`, in text mode, with
`x_urun: {pilot: true}`.

- **What it receives**
  - The call's audio: the same PCM the voice session gets.
  - The shared browser as 1280x720 JPEG `input_image` items. These go out at most once a second, and
    only when the screen changed.
- **What it can call**: the contract tools.
  - `act({kind: click|double_click|right_click|drag|scroll|move|type|key, x?, y?, path?, dx?, dy?, text?, keys?, target?: {css?, ax_ref?}}) -> {ok, error?, ms}`
    - Points are pixels of the frames. `target.css` resolves to the element's centre on the page.
  - `overlay({id, shape: circle|arrow|box|text|clear, x?, y?, w?, h?, text?, style?}) -> {ok}`
    - Draws on the caller's view of the screen.
  - `escalate({goal, context}) -> {plan?, result?}`
    - Becomes a coding agent turn. That turn's final message is the result.
- **After every call**, the client sends the screen the step left, then the call's output, so the
  pilot's next round sees what the step did.

There is no navigate kind. To open an address, the pilot presses `ctrl+l` (or `alt+d`, `F6`), types
the address, and presses `Enter`. The client emulates the address bar, because headless Chromium has
none. Text that is not an address becomes a DuckDuckGo search.

## Answers and requests

The voice session still talks to the caller. When it hands off a request, fast mode does not start a
coding agent turn. The request waits for the pilot's closing words for that task. The voice session
then says them, in the same way it says a claimer's answer.

- The pilot's words can arrive before the voice session hands off its request. In that case they are
  held for 15 s.
- A request the pilot does not answer within 90 s is answered as unfinished.

## The caller's own hands

When the caller takes control of the shared screen, the client sends `user_preempt {at}` on the
pilot's session. Every `act` fails with "the user took the screen" until the caller gives the screen
back.

## Timing

Each `act` records:

- `decideMs`: from the newest frame the pilot had been sent, to its call arriving.
- `execMs`: the step running in the browser, including the page settling.
- `screenToActionMs`: from that frame to the step landing.

The page receives each step's timing as `fast-step`.

## Limits

- The session answers a tool call it has waited on for 30 s without the call's output. An
  `escalate` that takes the coding agent longer than that comes back too late for the pilot's turn.
- The pilot drives the shared browser only. The call desktop is not part of fast mode.
