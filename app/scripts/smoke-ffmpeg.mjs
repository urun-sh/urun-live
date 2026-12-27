// The packaged app's own ffmpeg, as the call runs it: the environment the app gives the agent (its
// ffmpeg first on PATH), the encoder the extension picks on its own from what that ffmpeg has
// (src/h264-encoder.ts, no override: it must be the operating system's), the screen-share command line
// fed MJPEG frames, and the Create-mode clip options. On Linux Cisco's OpenH264 is first downloaded by the
// app's own code and checked against its pinned SHA-256. Run by smoke-test-packaged-app.mjs on every OS.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { withBundledFfmpeg } from "../src/ffmpeg.ts";
import { install as installOpenH264, linkPath, setEnabled as setOpenH264Enabled } from "../src/openh264.ts";
import { clipCodecArgs, h264Encoder, screenEncoderArgs } from "../../src/h264-encoder.ts";

/** NAL units of an Annex B stream, as `{ type, fourByte }`, in order. */
function nalUnits(stream) {
	const units = [];
	for (let i = 0; i + 4 < stream.length; i++) {
		if (stream[i] !== 0 || stream[i + 1] !== 0) continue;
		const fourByte = stream[i + 2] === 0 && stream[i + 3] === 1;
		if (!fourByte && stream[i + 2] !== 1) continue;
		const header = i + (fourByte ? 4 : 3);
		units.push({ type: stream[header] & 31, fourByte });
		i = header;
	}
	return units;
}

/** What the call's splitter and a late joiner need of the stream: access units opened by a delimiter, and parameter sets before every keyframe. */
export function describeStream(stream) {
	const units = nalUnits(stream);
	const accessUnits = [];
	for (const unit of units) {
		if (unit.type === 9) accessUnits.push([unit]);
		else accessUnits.at(-1)?.push(unit);
	}
	const keyframes = accessUnits.filter(unit => unit.some(nal => nal.type === 5));
	const parameterSets = keyframes.filter(unit => {
		const types = unit.map(nal => nal.type);
		return types.indexOf(7) >= 0 && types.indexOf(8) >= 0 && types.indexOf(7) < types.indexOf(5) && types.indexOf(8) < types.indexOf(5);
	});
	return {
		first: units[0],
		accessUnits: accessUnits.length,
		delimiters: accessUnits.filter(unit => unit[0].fourByte).length,
		keyframes: keyframes.length,
		keyframesWithParameterSets: parameterSets.length,
	};
}

/** Finds the ffmpeg in the app's resources (`<dir>/resources/ffmpeg/bin`, or on macOS `Contents/Resources/ffmpeg/bin`). */
export function bundledFfmpeg(binary) {
	const name = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
	const candidates = [path.join(path.dirname(binary), "resources", "ffmpeg", "bin", name), path.join(path.dirname(binary), "..", "Resources", "ffmpeg", "bin", name)];
	const found = candidates.find(file => fs.existsSync(file));
	if (!found) throw new Error(`the app has no ffmpeg of its own (looked for ${candidates.join(" and ")})`);
	return found;
}

const ENCODERS = { darwin: "h264_videotoolbox", win32: "h264_mf", linux: "libopenh264" };

/** Only what a program needs of the system's environment, so nothing but what the app carries can be found. */
function minimalEnv() {
	const keep = new Set(["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME", "COMSPEC", "PATHEXT", "LANG"]);
	return Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.has(key.toUpperCase())));
}

const text = result => `${result.error ?? ""}${result.stderr?.toString() ?? ""}`.trim();

export async function checkBundledFfmpeg(binary) {
	const ffmpeg = bundledFfmpeg(binary);
	const root = path.dirname(path.dirname(ffmpeg));
	const cleanup = [];
	try {
		// The environment the app gives the agent: the bundled ffmpeg first on PATH, and on Linux the link to Cisco's binary,
		// downloaded and verified by the app's own code (what the user's "Download" does).
		let env = withBundledFfmpeg(minimalEnv(), root);
		if (process.platform === "linux") {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "urun-live-smoke-openh264-"));
			cleanup.push(dir);
			env.URUN_OPENH264_LIBRARY = linkPath(dir);
			const off = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15", "-t", "1", "-c:v", "libopenh264", "-f", "null", "-"], { env, timeout: 60_000 });
			if (off.status === 0 || !/not installed, or is turned off/.test(text(off))) throw new Error(`without Cisco's binary the encoder should refuse and say why: exit ${off.status}, ${text(off)}`);
			await installOpenH264(dir, process.arch);
			setOpenH264Enabled(dir, process.arch, true);
		}
		const run = (args, input) => spawnSync(ffmpeg, args, { input, env, maxBuffer: 1 << 28, timeout: 120_000 });

		const version = run(["-hide_banner", "-version"]);
		if (version.status !== 0) throw new Error(`the app's ffmpeg does not start: ${text(version)}`);
		const configuration = version.stdout.toString().match(/configuration:.*/)?.[0] ?? "";
		if (/--enable-(gpl|nonfree|libx264|libx265|libxvid)\b/.test(configuration)) throw new Error(`the app's ffmpeg is not LGPL: ${configuration}`);

		// The default path: no encoder named, as when the extension runs in the app. It must be the operating system's.
		const encoder = h264Encoder(env);
		if (encoder !== ENCODERS[process.platform]) throw new Error(`the extension picked ${encoder} from the app's ffmpeg, not ${ENCODERS[process.platform]}`);

		const frames = run(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=15", "-t", "4", "-f", "image2pipe", "-c:v", "mjpeg", "-"]);
		if (frames.status !== 0) throw new Error(`the app's ffmpeg could not make MJPEG frames: ${text(frames)}`);
		const share = run(screenEncoderArgs({ width: 640, height: 360, fps: 15, kbps: 1000, maxKbps: 1500, gop: 30, encoder }), frames.stdout);
		if (share.status !== 0) throw new Error(`the screen share's ffmpeg command failed with ${encoder}: ${text(share)}`);
		const stream = describeStream(share.stdout);
		if (stream.accessUnits < 50 || stream.delimiters !== stream.accessUnits || stream.keyframes < 2 || stream.keyframesWithParameterSets !== stream.keyframes) {
			// What the stream looks like, and what other bitstream filter chains would make of the same encoder: NAL types in order ("s" is a 3-byte start code).
			const shape = bytes => nalUnits(bytes).slice(0, 24).map(unit => `${unit.type}${unit.fourByte ? "" : "s"}`).join(" ");
			const variants = [];
			for (const filter of [undefined, "dump_extra=freq=keyframe", "h264_metadata=aud=insert", "h264_metadata=aud=remove,h264_metadata=aud=insert", "dump_extra=freq=keyframe,h264_metadata=aud=remove,h264_metadata=aud=insert"]) {
				const args = screenEncoderArgs({ width: 640, height: 360, fps: 15, kbps: 1000, maxKbps: 1500, gop: 30, encoder });
				const at = args.indexOf("-bsf:v");
				const changed = filter ? [...args.slice(0, at + 1), filter, ...args.slice(at + 2)] : [...args.slice(0, at), ...args.slice(at + 2)];
				const out = run(changed, frames.stdout);
				variants.push(`  [${filter ?? "no bsf"}] exit ${out.status}: ${JSON.stringify(describeStream(out.stdout))} ${shape(out.stdout)}`);
			}
			throw new Error(`${encoder}'s stream is not what the call's splitter reads: ${JSON.stringify(stream)}\n  [as used] ${shape(share.stdout)}\n${variants.join("\n")}`);
		}

		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "urun-live-smoke-clip-"));
		cleanup.push(dir);
		const clip = path.join(dir, "clip.mp4");
		const made = run([
			"-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "1",
			...clipCodecArgs(encoder, "15"), "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", clip,
		]);
		if (made.status !== 0) throw new Error(`Create mode's clip command failed with ${encoder}: ${text(made)}`);
		const played = run(["-hide_banner", "-loglevel", "error", "-i", clip, "-f", "null", "-"]);
		if (played.status !== 0) throw new Error(`the clip does not play: ${text(played)}`);

		return `smoke ok: the app's own LGPL ffmpeg (${ffmpeg}) is what the extension finds, picks ${encoder} on its own, and runs the call's commands with it: ${stream.accessUnits} access units, ${stream.keyframes} keyframes with parameter sets, and a clip that plays`;
	} finally {
		for (const dir of cleanup) fs.rmSync(dir, { recursive: true, force: true });
	}
}
