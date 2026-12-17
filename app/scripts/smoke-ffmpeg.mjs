// The packaged app's own ffmpeg, as the call runs it: the same screen-share command line (the
// extension's src/h264-encoder.ts) fed MJPEG frames, and the Create-mode clip options, with the H.264
// encoder the app names for this OS (src/ffmpeg.ts). Run by smoke-test-packaged-app.mjs on every OS.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { h264EncoderFor } from "../src/ffmpeg.ts";
import { clipCodecArgs, screenEncoderArgs } from "../../src/h264-encoder.ts";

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

/** Runs ffmpeg with only the system's PATH, so nothing but what the app carries can be found. */
const run = (ffmpeg, args, input) => spawnSync(ffmpeg, args, { input, env: { PATH: process.env.PATH ?? "" }, maxBuffer: 1 << 28, timeout: 120_000 });
const text = result => `${result.error ?? ""}${result.stderr?.toString() ?? ""}`.trim();

export function checkBundledFfmpeg(binary) {
	const ffmpeg = bundledFfmpeg(binary);
	const encoder = h264EncoderFor(process.platform);

	const version = run(ffmpeg, ["-hide_banner", "-version"]);
	if (version.status !== 0) throw new Error(`the app's ffmpeg does not start: ${text(version)}`);
	const configuration = version.stdout.toString().match(/configuration:.*/)?.[0] ?? "";
	if (/--enable-(gpl|nonfree|libx264|libx265|libxvid)\b/.test(configuration)) throw new Error(`the app's ffmpeg is not LGPL: ${configuration}`);

	const frames = run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=15", "-t", "2", "-f", "image2pipe", "-c:v", "mjpeg", "-"]);
	if (frames.status !== 0) throw new Error(`the app's ffmpeg could not make MJPEG frames: ${text(frames)}`);
	const share = run(ffmpeg, screenEncoderArgs({ width: 640, height: 360, fps: 15, kbps: 1000, maxKbps: 1500, gop: 30, encoder }), frames.stdout);
	if (share.status !== 0) throw new Error(`the screen share's ffmpeg command failed with ${encoder}: ${text(share)}`);
	const stream = describeStream(share.stdout);
	if (stream.accessUnits < 20 || stream.delimiters !== stream.accessUnits || stream.keyframes < 1 || stream.keyframesWithParameterSets !== stream.keyframes) {
		throw new Error(`${encoder}'s stream is not what the call's splitter reads: ${JSON.stringify(stream)}`);
	}

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "urun-live-smoke-clip-"));
	const clip = path.join(dir, "clip.mp4");
	const made = run(ffmpeg, [
		"-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "1",
		...clipCodecArgs(encoder, "15"), "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", clip,
	]);
	if (made.status !== 0) throw new Error(`Create mode's clip command failed with ${encoder}: ${text(made)}`);
	const played = run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-i", clip, "-f", "null", "-"]);
	fs.rmSync(dir, { recursive: true, force: true });
	if (played.status !== 0) throw new Error(`the clip does not play: ${text(played)}`);

	return `smoke ok: the app's own LGPL ffmpeg (${ffmpeg}) runs the call's commands with ${encoder}: ${stream.accessUnits} access units, ${stream.keyframes} keyframes with parameter sets, and a clip that plays`;
}
