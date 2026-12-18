/**
 * The ffmpeg that ships with the app (scripts/stage-ffmpeg.mjs): the extension runs `ffmpeg` from
 * PATH for screen share, the camera's stills and clips, so the app puts its own copy first and a
 * fresh Mac needs nothing installed. It is an LGPL build, so no libx264: the extension asks the ffmpeg
 * what it has and takes the operating system's H.264 encoder (src/h264-encoder.ts). Plain Node, so it
 * runs under `node --test`.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export const ffmpegName = (platform: NodeJS.Platform): string => (platform === "win32" ? "ffmpeg.exe" : "ffmpeg");

/**
 * `env` with the bundled ffmpeg (`root` has `bin/ffmpeg`) first on PATH. Windows spells the variable
 * `Path`, and keeps whatever case it has. Without a bundled ffmpeg, `env` is returned as it is.
 */
export function withBundledFfmpeg(env: NodeJS.ProcessEnv, root: string, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
	const bin = path.join(root, "bin");
	if (!fs.existsSync(path.join(bin, ffmpegName(platform)))) return env;
	const name = Object.keys(env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
	const rest = env[name];
	return {
		...env,
		[name]: rest ? `${bin}${path.delimiter}${rest}` : bin,
	};
}
