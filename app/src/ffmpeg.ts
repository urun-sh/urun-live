/**
 * The ffmpeg that ships with the app (scripts/stage-ffmpeg.mjs): the extension runs `ffmpeg` from
 * PATH for screen share, the camera's stills and clips, so the app puts its own copy first and a
 * fresh Mac needs nothing installed. It is an LGPL build, so no libx264: the extension is told which
 * H.264 encoder it does have (src/h264-encoder.ts). Plain Node, so it runs under `node --test`.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export const ffmpegName = (platform: NodeJS.Platform): string => (platform === "win32" ? "ffmpeg.exe" : "ffmpeg");

/** The H.264 encoder of the bundled build: the system's on macOS, OpenH264 elsewhere (scripts/stage-ffmpeg.mjs has the same table). */
export const h264EncoderFor = (platform: NodeJS.Platform): "h264_videotoolbox" | "libopenh264" => (platform === "darwin" ? "h264_videotoolbox" : "libopenh264");

/**
 * `env` with the bundled ffmpeg (`root` has `bin/ffmpeg`) first on PATH, and the encoder it has named
 * in `URUN_LIVE_H264_ENCODER` unless the caller set one. Windows spells the variable `Path`, and keeps
 * whatever case it has. Without a bundled ffmpeg, `env` is returned as it is.
 */
export function withBundledFfmpeg(env: NodeJS.ProcessEnv, root: string, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
	const bin = path.join(root, "bin");
	if (!fs.existsSync(path.join(bin, ffmpegName(platform)))) return env;
	const name = Object.keys(env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
	const rest = env[name];
	return {
		...env,
		[name]: rest ? `${bin}${path.delimiter}${rest}` : bin,
		URUN_LIVE_H264_ENCODER: env.URUN_LIVE_H264_ENCODER?.trim() || h264EncoderFor(platform),
	};
}
