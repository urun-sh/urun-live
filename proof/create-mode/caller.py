#!/usr/bin/env python3
"""The caller's side of a Create-mode proof on a real call page.

    uv run --no-project --with playwright --with imageio-ffmpeg python caller.py '<call link>' --out out/
    (first run: uv run --no-project --with playwright python -m playwright install chromium)

Opens the link once (a link starts one call), joins with a silent fake microphone, logs every
change of the page with its UTC time to `events.jsonl`, takes a desktop and a phone-width
screenshot at each change that matters, downloads the 9:16 export when it is ready, measures it,
and hangs up at the time cap. The agent's side is driven by hand (STEPS.md); this only watches.
"""

import argparse
import json
import re
import subprocess
import sys
import time
import wave
from datetime import datetime, timezone
from pathlib import Path

from imageio_ffmpeg import get_ffmpeg_exe
from playwright.sync_api import Error, sync_playwright

DESKTOP = {"width": 1440, "height": 900}
PHONE = {"width": 390, "height": 844}
# Quieter than this (mean, dBFS) counts as silence.
SILENCE_DB = -60.0

STATE = """() => {
  const room = document.querySelector("main.oc-room");
  const position = document.querySelector('input[aria-label="Program position"]');
  return {
    phase: room?.dataset.phase ?? null,
    create: room?.dataset.create === "true",
    status: room?.querySelector(".oc-conn")?.textContent ?? document.querySelector("h1")?.textContent ?? "",
    clips: [...document.querySelectorAll(".oc-create-tile")].map((t) => ({ state: t.dataset.state, text: t.innerText.replace(/\\s+/g, " ") })),
    program: document.querySelector(".oc-create-head span")?.textContent ?? "",
    playhead: position ? Number(position.value) : null,
    exports: [...document.querySelectorAll('[aria-label="Exports"] li')].map((li) => ({ state: li.dataset.state, text: li.innerText })),
  };
}"""


def now() -> str:
    return datetime.now(timezone.utc).strftime("%H:%M:%S.%f")[:-3] + "Z"


def silence(path: Path) -> None:
    """Chromium's own fake microphone beeps, which the bot would hear as speech."""
    with wave.open(str(path), "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(48000)
        out.writeframes(bytes(48000 * 2))


def measure(video: Path) -> dict:
    run = subprocess.run(
        [get_ffmpeg_exe(), "-hide_banner", "-i", str(video), "-af", "volumedetect", "-vn", "-f", "null", "-"],
        capture_output=True,
        text=True,
    )
    head = subprocess.run([get_ffmpeg_exe(), "-hide_banner", "-i", str(video)], capture_output=True, text=True).stderr

    def find(pattern: str, text: str) -> str | None:
        match = re.search(pattern, text)
        return match.group(1) if match else None

    mean = find(r"mean_volume: (-?[\d.]+) dB", run.stderr)
    return {
        "bytes": video.stat().st_size,
        "duration": find(r"Duration: ([\d:.]+)", head),
        "size": find(r"Video:.*?, (\d{3,4}x\d{3,4})", head),
        "mean_db": mean,
        "max_db": find(r"max_volume: (-?[\d.]+) dB", run.stderr),
        "silent": mean is None or float(mean) < SILENCE_DB,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("link")
    parser.add_argument("--out", type=Path, default=Path("out"))
    parser.add_argument("--minutes", type=float, default=5.0, help="hang up after this long")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    silence(args.out / "silence.wav")

    with sync_playwright() as playwright, (args.out / "events.jsonl").open("w") as log:

        def event(kind: str, **data) -> None:
            line = json.dumps({"at": now(), "event": kind, **data})
            print(line, flush=True)
            log.write(line + "\n")
            log.flush()

        browser = playwright.chromium.launch(
            args=[
                "--use-fake-ui-for-media-stream",
                "--use-fake-device-for-media-stream",
                f"--use-file-for-fake-audio-capture={(args.out / 'silence.wav').resolve()}",
                "--autoplay-policy=no-user-gesture-required",
            ]
        )
        context = browser.new_context(viewport=DESKTOP, permissions=["microphone"], accept_downloads=True)
        page = context.new_page()
        page.on("console", lambda message: message.type == "error" and event("console", text=message.text))

        def shots(name: str) -> None:
            for width, viewport in (("desktop", DESKTOP), ("phone", PHONE)):
                page.set_viewport_size(viewport)
                page.wait_for_timeout(400)
                page.screenshot(path=str(args.out / f"{name}-{width}.png"))
            page.set_viewport_size(DESKTOP)

        event("open")
        page.goto(args.link)
        deadline = time.monotonic() + args.minutes * 60
        last: dict = {}
        downloaded = False
        number = 0
        while time.monotonic() < deadline:
            state = page.evaluate(STATE)
            changed = {key: value for key, value in state.items() if last.get(key) != value}
            if changed:
                event("state", **changed)
                marks = [key for key in ("phase", "create", "clips", "exports", "program") if key in changed]
                if "playhead" in changed and ("playhead" not in last or last["playhead"] is None):
                    marks.append("monitor")
                if marks:
                    number += 1
                    shots(f"{number:02d}-{'-'.join(marks)}")
                last = state
            if state["phase"] == "ended" or state["phase"] is None and "expired" in state["status"]:
                break
            ready = page.locator('[aria-label="Exports"] li[data-state="ready"] button', has_text="9:16")
            if not downloaded and ready.count():
                try:
                    ready.first.click()
                    link = page.locator('[aria-label="Export"] a[download]')
                    link.wait_for(timeout=30_000)
                    with page.expect_download(timeout=60_000) as download:
                        link.click()
                    video = args.out / "export-9x16.mp4"
                    download.value.save_as(video)
                    event("export", **measure(video))
                    shots("export-open")
                    page.get_by_role("button", name="Live", exact=True).click()
                    downloaded = True
                except Error as error:
                    event("export-failed", error=str(error))
            page.wait_for_timeout(500)

        shots("end")
        hang_up = page.get_by_role("button", name="Hang up")
        if hang_up.count():
            hang_up.first.click()
            event("hang-up")
        browser.close()
    return 0 if downloaded else 1


if __name__ == "__main__":
    sys.exit(main())
