/**
 * The ffmpeg that ships with the app (scripts/stage-ffmpeg.mjs): the extension runs `ffmpeg` from
 * PATH for screen share, the camera's stills and clips, so the app puts its own copy first and a
 * fresh Mac needs nothing installed. Plain Node, so it runs under `node --test`.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export const ffmpegName = (platform: NodeJS.Platform): string => (platform === "win32" ? "ffmpeg.exe" : "ffmpeg");

/** `env` with `dir` first on PATH, when ffmpeg is in `dir`. Windows spells the variable `Path`, and keeps whatever case it has. */
export function withFfmpegOnPath(env: NodeJS.ProcessEnv, dir: string, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
	if (!fs.existsSync(path.join(dir, ffmpegName(platform)))) return env;
	const name = Object.keys(env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
	const rest = env[name];
	return { ...env, [name]: rest ? `${dir}${path.delimiter}${rest}` : dir };
}
