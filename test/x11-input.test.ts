// bun test test/x11-input.test.ts: the cookie the user's own X display asks for, found in an
// Xauthority file the way libXau finds it.
import { describe, expect, it } from "bun:test";

import { xauthCookie } from "../src/x11-input";

const LOCAL = 256;
const WILD = 65535;

/** One Xauthority entry: family, then address, display number, auth name and data, each length-prefixed. */
function entry(family: number, address: string, display: string, name: string, data: string): Buffer {
	const field = (value: string) => {
		const bytes = Buffer.from(value, "latin1");
		const length = Buffer.alloc(2);
		length.writeUInt16BE(bytes.length);
		return Buffer.concat([length, bytes]);
	};
	const head = Buffer.alloc(2);
	head.writeUInt16BE(family);
	return Buffer.concat([head, field(address), field(display), field(name), field(data)]);
}

const anyHost = entry(WILD, "", "", "MIT-MAGIC-COOKIE-1", "cookie-any");
const file = Buffer.concat([
	entry(LOCAL, "elsewhere", "0", "MIT-MAGIC-COOKIE-1", "cookie-elsewhere"),
	entry(LOCAL, "desk", "1", "MIT-MAGIC-COOKIE-1", "cookie-desk-1"),
	entry(LOCAL, "desk", "0", "XDM-AUTHORIZATION-1", "xdm-desk-0"),
	entry(LOCAL, "desk", "0", "MIT-MAGIC-COOKIE-1", "cookie-desk-0"),
	anyHost,
]);

describe("xauthCookie", () => {
	it("picks this host's MIT cookie for the display, else one for any host", () => {
		expect(xauthCookie(file, "desk", "0")?.toString()).toBe("cookie-desk-0");
		expect(xauthCookie(file, "desk", "1")?.toString()).toBe("cookie-desk-1");
		expect(xauthCookie(file, "elsewhere", "0")?.toString()).toBe("cookie-elsewhere");
		expect(xauthCookie(file, "desk", "2")?.toString()).toBe("cookie-any");
	});

	it("finds nothing without a matching entry, and stops at a truncated one", () => {
		expect(xauthCookie(file.subarray(0, file.length - anyHost.length), "desk", "2")).toBeUndefined();
		// Cut inside the display field.
		expect(xauthCookie(entry(LOCAL, "desk", "0", "MIT-MAGIC-COOKIE-1", "x").subarray(0, 9), "desk", "0")).toBeUndefined();
	});
});
