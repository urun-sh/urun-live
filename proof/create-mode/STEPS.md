# Create-mode call proof: steps

Status: written against the page source, **not run against any call**.

Cap: one call, 5 minutes, at most 3 shots (2 `create_shot` + 1 `create_puppet`).

## Before the call

- The call's agent can start video (a call without it answers Create with "not available").
- The caller's machine can reach the call host and run Chromium.
- Run `caller.py '<link>'` within the link's lifetime. The link starts one call: never reload.
- Wait for `"phase": "live"` in its output before step 1.

## Agent side, in order

| Item | Call | Proven when `events.jsonl` shows | Target |
| --- | --- | --- | --- |
| 1 on | `create_mode {on: true, title: "Proof", agreed: true}` | `create: true` | 0:00 |
| 2 | `create_shot {label: "Road", subject: "a red vintage convertible", scene: "a coastal road at golden hour", camera: "low wide tracking shot", action: "the car drives toward the camera", sound: "engine hum and waves"}` | a clip, `recording` then `ready` | 0:05 |
| 2 | `create_shot {label: "Driver", subject: "a woman in a yellow raincoat", scene: "a stone harbour wall at golden hour", camera: "medium close-up, static", action: "she turns to the camera and smiles", say: "The coast road is open again.", sound: "gulls and surf", new_cast: true}` | second `ready` clip | 0:10 |
| 3 | `create_puppet {label: "Puppet", look: "<the avatar's look, verbatim>", say: "Book your summer drive with us today.", camera: "medium close-up, static camera"}` | third `ready` clip | 0:15 |
| 4 seek | `create_seek {at: 6}` (after all three are `ready`) | `playhead` near 6 | 1:00 |
| 4 edit | `create_edit {kind: "trim", clip: "clip1", in: 0.5, out: 4}` | `program` seconds drop by about 1.5 | 1:15 |
| 4 headline | `create_overlay {id: "headline", text: "Summer drives are back", place: "top", start: 0, seconds: 4}` | no page change; visible in the export | 1:25 |
| 4 export | `create_export {aspect: "9:16"}` (about 5 s per second of video) | an export `ready`, then `export` with size, duration, levels | 1:35 |
| 1 off | `create_mode {on: false}` after the `export` line | `create: false` | 2:45 |

Then stop `caller.py` by letting it reach `--minutes`, or end the call from the agent's side.

## What each item needs as evidence

1. `create` true then false, with both screenshots.
2. Two `ready` clips; the export's level shows sound (`silent: false`), and playing it shows picture.
3. The third clip `ready`; in the export its window has the spoken line (listen; a level alone does not prove speech).
4. The `playhead`, `program` and export lines; the headline visible in the exported frames.
5. The `*-desktop.png` / `*-phone.png` pairs, `export-9x16.mp4`, and its `export` line (1080x1920, duration, mean/max dB).
