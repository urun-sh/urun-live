// bun test test/h264-encoder.test.ts: which H.264 encoder the call's ffmpeg uses, and its options.
import { describe, expect, it } from "bun:test";

import { clipCodecArgs, h264Encoder, screenEncoderArgs, streamCodecArgs } from "../src/h264-encoder";
import { encoderArgs, SCREEN_FPS } from "../src/screen";

describe("h264Encoder", () => {
	const has = (...names: string[]) => () => new Set(names);

	it("takes the one the environment names, and refuses a name it does not know", () => {
		expect(h264Encoder({ URUN_LIVE_H264_ENCODER: " h264_videotoolbox " }, "linux", has("libx264"))).toBe("h264_videotoolbox");
		expect(h264Encoder({ URUN_LIVE_H264_ENCODER: "libopenh264" }, "darwin", has())).toBe("libopenh264");
		expect(() => h264Encoder({ URUN_LIVE_H264_ENCODER: "h265" }, "linux", has())).toThrow(/URUN_LIVE_H264_ENCODER/);
	});

	it("is libx264 when the ffmpeg has it, on any system", () => {
		for (const platform of ["darwin", "win32", "linux"] as const) {
			expect(h264Encoder({}, platform, has("libx264", "h264_videotoolbox", "h264_mf", "libopenh264"))).toBe("libx264");
		}
	});

	it("is the operating system's encoder when the ffmpeg has no libx264, as the app's does", () => {
		expect(h264Encoder({}, "darwin", has("h264_videotoolbox", "libopenh264", "h264_mf"))).toBe("h264_videotoolbox");
		expect(h264Encoder({}, "win32", has("h264_mf", "libopenh264"))).toBe("h264_mf");
		expect(h264Encoder({}, "linux", has("libopenh264", "h264_videotoolbox"))).toBe("libopenh264");
		// An ffmpeg that lacks the system's own still gets one it has; with none, libx264, which ffmpeg then names as missing.
		expect(h264Encoder({}, "linux", has("h264_mf"))).toBe("h264_mf");
		expect(h264Encoder({}, "linux", has())).toBe("libx264");
	});
});

describe("the screen share's ffmpeg command", () => {
	const rates = { kbps: 4000, maxKbps: 6000, gop: 30 };

	it("is the libx264 command it always was when that is the encoder", () => {
		process.env.URUN_LIVE_H264_ENCODER = "libx264";
		const args = encoderArgs();
		delete process.env.URUN_LIVE_H264_ENCODER;
		expect(args.slice(args.indexOf("-c:v", args.indexOf("-vf")))).toEqual([
			"-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline", "-level", "4.1",
			"-threads", "2", "-b:v", "4000k", "-maxrate", "6000k", "-bufsize", "6000k",
			"-g", String(SCREEN_FPS * 2), "-bf", "0", "-x264-params", "aud=1:repeat-headers=1",
			"-flush_packets", "1", "-f", "h264", "pipe:1",
		]);
	});

	it("gives the other encoders what x264 writes itself: parameter sets at every keyframe, a delimiter before every access unit", () => {
		for (const encoder of ["h264_videotoolbox", "h264_mf", "libopenh264"] as const) {
			const args = streamCodecArgs(encoder, rates);
			expect(args).toContain(encoder);
			expect(args).not.toContain("libx264");
			expect(args.join(" ")).not.toContain("x264-params");
			// The parameter sets are repeated first, so each delimiter still opens its access unit.
			const filters = args[args.indexOf("-bsf:v") + 1];
			expect(filters).toStartWith("dump_extra=freq=keyframe,");
			expect(filters).toEndWith("h264_metadata=aud=insert");
			// Media Foundation writes its own delimiters, so they are removed before the new ones go in, or every access unit would have two.
			expect(filters.includes("aud=remove")).toBe(encoder === "h264_mf");
			expect(args[args.indexOf("-g") + 1]).toBe("30");
			expect(args[args.indexOf("-b:v") + 1]).toBe("4000k");
		}
	});

	it("takes its source and size from the caller", () => {
		const source = ["-f", "gdigrab", "-framerate", "10", "-i", "desktop"];
		const grabbed = screenEncoderArgs({ width: 640, height: 360, fps: 10, grab: source, encoder: "libopenh264", ...rates });
		expect(grabbed.slice(grabbed.indexOf("-f"), grabbed.indexOf("-vf"))).toEqual(source);
		expect(grabbed[grabbed.indexOf("-vf") + 1]).toStartWith("scale=640:360:");
		const piped = screenEncoderArgs({ width: 640, height: 360, fps: 10, encoder: "libopenh264", ...rates });
		expect(piped).toContain("image2pipe");
		expect(piped.slice(-5)).toEqual(["-flush_packets", "1", "-f", "h264", "pipe:1"]);
	});
});

describe("Create mode's clips", () => {
	it("keep libx264's quality setting, and ask the others for a bitrate", () => {
		expect(clipCodecArgs("libx264", "30")).toEqual(["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-g", "30", "-pix_fmt", "yuv420p"]);
		for (const encoder of ["h264_videotoolbox", "h264_mf", "libopenh264"] as const) {
			const args = clipCodecArgs(encoder, "30");
			expect(args.slice(0, 2)).toEqual(["-c:v", encoder]);
			expect(args).toContain("8M");
			expect(args).not.toContain("-crf");
		}
	});
});
