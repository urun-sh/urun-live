/**
 * Which ffmpeg H.264 encoder the call's video uses, and the options each one takes. Imports only Node's
 * child_process, so the desktop app's smoke test runs the same command line the call does.
 *
 * `URUN_LIVE_H264_ENCODER` names one. Otherwise the ffmpeg on PATH is asked what it has: libx264 if it
 * has it (a system ffmpeg usually does), else the operating system's encoder, which is what the LGPL
 * ffmpeg the desktop app ships has (libx264 is GPL): VideoToolbox on macOS, Media Foundation on Windows,
 * and on Linux OpenH264, the binary the app downloads from Cisco (the app's ffmpeg opens it from
 * `URUN_OPENH264_LIBRARY`).
 * The screen share needs access-unit delimiters and the SPS/PPS before every keyframe in the stream (the
 * splitter in screen.ts cuts at the delimiters, and a late joiner starts at a keyframe); only x264 writes
 * those itself, so for the others bitstream filters add them.
 */
import { spawnSync } from "node:child_process";

export const H264_ENCODERS = ["libx264", "h264_videotoolbox", "h264_mf", "libopenh264"] as const;
export type H264Encoder = (typeof H264_ENCODERS)[number];

/** The encoder each operating system's own ffmpeg build has when libx264 is left out. */
const OS_ENCODER: Partial<Record<NodeJS.Platform, H264Encoder>> = { darwin: "h264_videotoolbox", win32: "h264_mf", linux: "libopenh264" };

/** libx264 when `available` has it; else the operating system's encoder, or any other it has; else libx264, so ffmpeg names what is missing. */
export function defaultEncoder(platform: NodeJS.Platform, available: ReadonlySet<string>): H264Encoder {
	const os = OS_ENCODER[platform];
	const preferred: H264Encoder[] = ["libx264", ...(os ? [os] : []), ...H264_ENCODERS];
	return preferred.find(encoder => available.has(encoder)) ?? "libx264";
}

type Env = Record<string, string | undefined>;
const probed = new Map<string, ReadonlySet<string>>();

/** The encoders the ffmpeg first on PATH has, asked once per PATH; none if there is no ffmpeg. */
export function ffmpegEncoders(env: Env = process.env): ReadonlySet<string> {
	const key = env.PATH ?? env.Path ?? "";
	let found = probed.get(key);
	if (!found) {
		const run = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 15_000, windowsHide: true });
		const names = String(run.stdout ?? "").split("\n").map(line => line.match(/^\s*V\S*\s+(\S+)/)?.[1]);
		found = new Set(names.filter((name): name is string => !!name));
		probed.set(key, found);
	}
	return found;
}

/** The encoder `URUN_LIVE_H264_ENCODER` names; else the default for the ffmpeg on PATH (see the top of this file). */
export function h264Encoder(env: Env = process.env, platform: NodeJS.Platform = process.platform, available: (env: Env) => ReadonlySet<string> = ffmpegEncoders): H264Encoder {
	const named = env.URUN_LIVE_H264_ENCODER?.trim();
	if (!named) return defaultEncoder(platform, available(env));
	const known = H264_ENCODERS.find(encoder => encoder === named);
	if (!known) throw new Error(`URUN_LIVE_H264_ENCODER must be one of ${H264_ENCODERS.join(", ")}; got ${JSON.stringify(named)}`);
	return known;
}

/** Parameter sets repeated at every keyframe, then a delimiter opening every access unit. */
const ANNEX_B_STREAM = ["-bsf:v", "dump_extra=freq=keyframe,h264_metadata=aud=insert"];
/**
 * Media Foundation's encoder writes a delimiter before every frame itself, which `aud=insert` would double (CI: two per access unit,
 * 118 for 59 frames), so its own are removed first.
 */
const ANNEX_B_STREAM_MF = ["-bsf:v", "dump_extra=freq=keyframe,h264_metadata=aud=remove,h264_metadata=aud=insert"];

export interface StreamRates {
	kbps: number;
	maxKbps: number;
	/** Frames between keyframes. */
	gop: number;
}

/** Output options for a live Annex B stream, low latency, no B-frames. */
export function streamCodecArgs(encoder: H264Encoder, { kbps, maxKbps, gop }: StreamRates): string[] {
	const rates = ["-b:v", `${kbps}k`, "-maxrate", `${maxKbps}k`, "-g", String(gop), "-bf", "0"];
	switch (encoder) {
		case "libx264":
			return [
				"-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline", "-level", "4.1",
				"-threads", "2", "-b:v", `${kbps}k`, "-maxrate", `${maxKbps}k`, "-bufsize", `${maxKbps}k`,
				"-g", String(gop), "-bf", "0", "-x264-params", "aud=1:repeat-headers=1",
			];
		case "h264_videotoolbox":
			// allow_sw: a Mac or a VM without the hardware encoder still encodes.
			return ["-c:v", "h264_videotoolbox", "-realtime", "1", "-allow_sw", "1", "-profile:v", "baseline", "-level", "4.1", ...rates, ...ANNEX_B_STREAM];
		case "h264_mf":
			// Baseline is its default profile. Software encoder unless the machine offers hardware; low delay, tuned for a shared screen.
			return ["-c:v", "h264_mf", "-rate_control", "cbr", "-scenario", "display_remoting", "-flags", "+low_delay", ...rates, ...ANNEX_B_STREAM_MF];
		case "libopenh264":
			return ["-c:v", "libopenh264", "-profile:v", "constrained_baseline", ...rates, ...ANNEX_B_STREAM];
	}
}

/** Output options for a finished clip (Create mode), good quality, with a keyframe every `gop` frames. */
export function clipCodecArgs(encoder: H264Encoder, gop: string): string[] {
	switch (encoder) {
		case "libx264":
			return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-g", gop, "-pix_fmt", "yuv420p"];
		case "h264_videotoolbox":
			return ["-c:v", "h264_videotoolbox", "-allow_sw", "1", "-b:v", "8M", "-g", gop, "-pix_fmt", "yuv420p"];
		case "h264_mf":
			return ["-c:v", "h264_mf", "-rate_control", "cbr", "-b:v", "8M", "-g", gop, "-pix_fmt", "yuv420p"];
		case "libopenh264":
			return ["-c:v", "libopenh264", "-b:v", "8M", "-g", gop, "-pix_fmt", "yuv420p"];
	}
}

export interface ScreenEncode extends StreamRates {
	width: number;
	height: number;
	fps: number;
	/** An X display to grab; else MJPEG frames arrive on stdin. */
	display?: string;
	encoder?: H264Encoder;
}

/** ffmpeg arguments: MJPEG frames in at `fps` (or X display `display` grabbed), H.264 access units out on stdout. */
export function screenEncoderArgs({ width, height, fps, display, encoder = h264Encoder(), ...rates }: ScreenEncode): string[] {
	// No probing: the input is known, and probing would hold the first frames for seconds.
	const source = display
		? ["-f", "x11grab", "-draw_mouse", "1", "-framerate", String(fps), "-video_size", `${width}x${height}`, "-i", display]
		: ["-f", "image2pipe", "-c:v", "mjpeg", "-framerate", String(fps), "-i", "-"];
	return [
		"-loglevel", "error", "-probesize", "32", "-analyzeduration", "0", "-fflags", "nobuffer", ...source,
		"-vf", `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`,
		...streamCodecArgs(encoder, rates),
		"-flush_packets", "1", "-f", "h264", "pipe:1",
	];
}
