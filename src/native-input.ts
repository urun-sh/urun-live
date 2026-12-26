/**
 * Input on this machine's own screen where it is not an X display: a helper process that posts
 * what it reads on stdin, one command a line, with what the OS ships. On macOS it is JavaScript for
 * Automation posting CoreGraphics events (osascript; the app needs Accessibility to post them and
 * Screen Recording for the share's capture). On Windows it is PowerShell compiling a SendInput
 * caller. Each answers once with its screen's size, then takes commands until stdin closes.
 */
import { type ChildProcess, spawn } from "node:child_process";
import type { ScreenInput } from "./screen-input";

/** A helper that has not answered by then is not coming (PowerShell compiles its C# first). */
const HELLO_TIMEOUT_MS = 20_000;

/** The character an X keysym stands for: Latin-1 is the code point, the rest 0x01000000 + it. */
function keysymChar(keysym: number): string | undefined {
	if ((keysym >= 0x20 && keysym <= 0x7e) || (keysym >= 0xa0 && keysym <= 0xff)) return String.fromCodePoint(keysym);
	if (keysym >= 0x0100_0000 && keysym <= 0x0110_ffff) return String.fromCodePoint(keysym - 0x0100_0000);
	return undefined;
}

/** A helper process taking one command a line; `hello` is its first line, parsed. */
async function startHelper(command: string, args: string[]): Promise<{ child: ChildProcess; hello: Record<string, unknown> }> {
	const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
	let stderr = "";
	child.stderr?.setEncoding("utf8");
	child.stderr?.on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(-2000);
	});
	const hello = Promise.withResolvers<string>();
	let out = "";
	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => {
		out += chunk;
		const end = out.indexOf("\n");
		if (end >= 0) hello.resolve(out.slice(0, end));
	});
	child.once("error", hello.reject);
	child.once("exit", () => hello.reject(new Error(`the input helper ended: ${stderr.trim() || "no reason given"}`)));
	const timer = setTimeout(() => hello.reject(new Error("the input helper did not start")), HELLO_TIMEOUT_MS);
	try {
		const parsed: unknown = JSON.parse(await hello.promise);
		if (!parsed || typeof parsed !== "object") throw new Error("the input helper answered no screen size");
		return { child, hello: parsed as Record<string, unknown> };
	} catch (error) {
		child.kill();
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

/** The screen size a helper answered with. */
function helloSize(hello: Record<string, unknown>): { width: number; height: number } {
	const { width, height } = hello;
	if (typeof width !== "number" || typeof height !== "number" || width < 1 || height < 1) throw new Error("the input helper answered no screen size");
	return { width, height };
}

/** The input helper's process: commands go to its stdin while it runs. */
class Helper {
	#child: ChildProcess;
	#ended = false;

	constructor(child: ChildProcess) {
		this.#child = child;
		child.once("exit", () => {
			this.#ended = true;
		});
		child.stdin?.on("error", () => {
			this.#ended = true;
		});
		// Nothing more is read from it.
		child.stdout?.resume();
	}

	send(line: string): void {
		const stdin = this.#child.stdin;
		if (this.#ended || !stdin?.writable) throw new Error("the input helper ended");
		stdin.write(`${line}\n`);
	}

	close(): void {
		this.#ended = true;
		this.#child.kill();
	}
}

/** macOS virtual key codes of X keysyms: the named keys, then the ANSI layout's characters. */
const MAC_KEYS = new Map<number, number>([
	[0xff08, 51], [0xff09, 48], [0xff0d, 36], [0xff1b, 53], [0xffff, 117], [0xff50, 115], [0xff51, 123], [0xff52, 126],
	[0xff53, 124], [0xff54, 125], [0xff55, 116], [0xff56, 121], [0xff57, 119], [0xff63, 114],
	// Shift, Control, Alt as Option, Meta as Command, Caps Lock.
	[0xffe1, 56], [0xffe3, 59], [0xffe9, 58], [0xffeb, 55], [0xffe5, 57],
	// F1-F12.
	...[122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111].map((code, i): [number, number] => [0xffbe + i, code]),
	...[..."asdfhgzxcv"].map((char, i): [number, number] => [char.charCodeAt(0), i]),
	...[..."bqweryt123465=97-80]ou[ip"].map((char, i): [number, number] => [char.charCodeAt(0), 11 + i]),
	...[..."lj'k;\\,/nm."].map((char, i): [number, number] => [char.charCodeAt(0), 37 + i]),
	[0x60, 50], [0x20, 49],
]);

/** The JXA helper: answers {width, height, post, capture} (the main screen in points, and whether
 *  this app may post input and record the screen, asking once when not), then posts commands. */
const MAC_HELPER = String.raw`
ObjC.import("Foundation"); ObjC.import("AppKit"); ObjC.import("CoreGraphics");
function run() {
  [["CGPreflightPostEventAccess", ["bool", []]], ["CGRequestPostEventAccess", ["bool", []]],
   ["CGPreflightScreenCaptureAccess", ["bool", []]], ["CGRequestScreenCaptureAccess", ["bool", []]],
   ["CGEventSourceCreate", ["void*", ["int"]]],
   ["CGEventCreateMouseEvent", ["void*", ["void*", "unsigned int", "double", "double", "unsigned int"]]],
   ["CGEventCreateKeyboardEvent", ["void*", ["void*", "unsigned short", "bool"]]],
   ["CGEventCreateScrollWheelEvent2", ["void*", ["void*", "unsigned int", "unsigned int", "int", "int", "int"]]],
   ["CGEventKeyboardSetUnicodeString", ["void", ["void*", "unsigned long", "void*"]]],
   ["CGEventSetIntegerValueField", ["void", ["void*", "unsigned int", "long long"]]],
   ["CGEventSetFlags", ["void", ["void*", "unsigned long long"]]],
   ["CGEventPost", ["void", ["unsigned int", "void*"]]],
   ["CFRelease", ["void", ["void*"]]]
  ].forEach(function (f) { ObjC.bindFunction(f[0], f[1]); });
  var out = $.NSFileHandle.fileHandleWithStandardOutput;
  var size = $.NSScreen.screens.objectAtIndex(0).frame.size;
  var post = $.CGPreflightPostEventAccess() || $.CGRequestPostEventAccess();
  var capture = $.CGPreflightScreenCaptureAccess() || $.CGRequestScreenCaptureAccess();
  out.writeData($(JSON.stringify({width: size.width, height: size.height, post: post, capture: capture}) + "\n").dataUsingEncoding($.NSUTF8StringEncoding));
  var source = $.CGEventSourceCreate(1), HID = 0, SESSION = 1, F20 = 0x5a, RETURN = 36, TAB = 48;
  /* X button: [CG button, down, up, dragged] */
  var BUTTONS = {1: [0, 1, 2, 6], 3: [1, 3, 4, 7], 2: [2, 25, 26, 27]};
  var MODIFIERS = {56: 0x20000, 60: 0x20000, 59: 0x40000, 62: 0x40000, 58: 0x80000, 61: 0x80000, 55: 0x100000, 54: 0x100000};
  var flags = 0, held = {}, x = 0, y = 0, last = {button: 0, at: 0, x: 0, y: 0, clicks: 0};
  function keyClass(code) {
    if (code >= 123 && code <= 126) return 0xa00000;
    return [122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111, 115, 119, 116, 121, 117, 114].indexOf(code) >= 0 ? 0x800000 : 0;
  }
  function post(event, tap, eventFlags) {
    $.CGEventSetFlags(event, eventFlags);
    $.CGEventPost(tap, event);
    $.CFRelease(event);
  }
  function mouse(type, button, clicks) {
    var event = $.CGEventCreateMouseEvent(source, type, x, y, button);
    if (clicks) $.CGEventSetIntegerValueField(event, 1, clicks);
    post(event, HID, flags);
  }
  function key(code, down, eventFlags, text) {
    var event = $.CGEventCreateKeyboardEvent(source, code, down);
    if (text !== undefined) {
      var units = $.NSMutableData.dataWithData($(text).dataUsingEncoding($.NSUTF16LittleEndianStringEncoding));
      $.CGEventKeyboardSetUnicodeString(event, text.length, units.mutableBytes);
    }
    post(event, SESSION, eventFlags | keyClass(code));
  }
  function apply(command) {
    var op = command[0];
    if (op === "m") {
      x = command[1]; y = command[2];
      var drag = [1, 3, 2].filter(function (b) { return held[b]; })[0];
      mouse(drag ? BUTTONS[drag][3] : 5, drag ? BUTTONS[drag][0] : 0, 0);
    } else if (op === "b") {
      var b = command[1], down = command[2];
      if (b >= 4) {
        if (down) post($.CGEventCreateScrollWheelEvent2(source, 1, 2, b === 4 ? 1 : b === 5 ? -1 : 0, b === 6 ? 1 : b === 7 ? -1 : 0, 0), HID, flags);
        return;
      }
      if (!BUTTONS[b]) return;
      var now = Date.now();
      if (down) {
        var again = last.button === b && now - last.at < 500 && Math.abs(x - last.x) < 5 && Math.abs(y - last.y) < 5;
        last = {button: b, at: now, x: x, y: y, clicks: again ? last.clicks + 1 : 1};
      }
      held[b] = down;
      mouse(BUTTONS[b][down ? 1 : 2], BUTTONS[b][0], last.button === b ? last.clicks : 1);
    } else if (op === "k") {
      var code = command[1], pressed = command[2], mask = MODIFIERS[code] || 0;
      flags = pressed ? flags | mask : flags & ~mask;
      key(code, pressed, flags);
    } else if (op === "t") {
      Array.from(command[1]).forEach(function (ch) {
        var code = ch === "\n" || ch === "\r" ? RETURN : ch === "\t" ? TAB : F20;
        var text = code === F20 ? ch : undefined;
        key(code, true, 0, text);
        key(code, false, 0, text);
        delay(0.004);
      });
    }
  }
  var input = $.NSFileHandle.fileHandleWithStandardInput, buffer = "";
  for (;;) {
    var chunk = input.availableData;
    if (!chunk || chunk.length === 0) break;
    buffer += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(chunk, $.NSUTF8StringEncoding));
    for (var end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      var line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line) apply(JSON.parse(line));
    }
  }
}
`;

/** Input on this Mac's main screen, in points, through the JXA helper. */
export class MacInput implements ScreenInput {
	readonly width: number;
	readonly height: number;
	#helper: Helper;

	private constructor(helper: Helper, size: { width: number; height: number }) {
		this.#helper = helper;
		this.width = size.width;
		this.height = size.height;
	}

	/** Starts the helper; rejects, asking macOS for them, while this app may not post input or record the screen. */
	static async connect(): Promise<MacInput> {
		const { child, hello } = await startHelper("osascript", ["-l", "JavaScript", "-e", MAC_HELPER]);
		const helper = new Helper(child);
		try {
			if (hello.post !== true) throw new Error("allow uRun Live in System Settings > Privacy & Security > Accessibility, then share the computer again");
			if (hello.capture !== true) throw new Error("allow uRun Live in System Settings > Privacy & Security > Screen Recording, then share the computer again");
			return new MacInput(helper, helloSize(hello));
		} catch (error) {
			helper.close();
			throw error;
		}
	}

	/** One command, with every character past ASCII escaped: a read never splits a character. */
	#send(command: unknown[]): void {
		this.#helper.send(JSON.stringify(command).replace(/[\u0080-\uffff]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`));
	}

	move(x: number, y: number): void {
		this.#send(["m", x, y]);
	}

	button(button: number, down: boolean): void {
		this.#send(["b", button, down]);
	}

	async key(keysym: number, down: boolean): Promise<void> {
		const char = keysymChar(keysym);
		// A letter's key is the same with Shift or without.
		const code = MAC_KEYS.get(keysym) ?? (char ? MAC_KEYS.get(char.toLowerCase().charCodeAt(0)) : undefined);
		if (code !== undefined) this.#send(["k", code, down]);
		else if (char && down) this.#send(["t", char]);
	}

	async type(text: string): Promise<void> {
		if (text) this.#send(["t", text]);
	}

	close(): void {
		this.#helper.close();
	}
}

/** Windows virtual key codes of named X keysyms; characters go by the active layout (VkKeyScan). */
const WINDOWS_KEYS = new Map<number, number>([
	[0xff08, 0x08], [0xff09, 0x09], [0xff0d, 0x0d], [0xff1b, 0x1b], [0xffff, 0x2e], [0xff50, 0x24], [0xff51, 0x25], [0xff52, 0x26],
	[0xff53, 0x27], [0xff54, 0x28], [0xff55, 0x21], [0xff56, 0x22], [0xff57, 0x23], [0xff63, 0x2d], [0xff67, 0x5d],
	// Shift, Control, Alt, Meta as the Windows key, Caps Lock.
	[0xffe1, 0x10], [0xffe3, 0x11], [0xffe9, 0x12], [0xffeb, 0x5b], [0xffe5, 0x14],
	// F1-F12.
	...Array.from({ length: 12 }, (_, i): [number, number] => [0xffbe + i, 0x70 + i]),
]);

/** The PowerShell helper's C#: answers {width, height} (the virtual screen, every monitor), then
 *  takes "m x y", "b button 0|1", "k vk 0|1", "c char 0|1" and "t unit unit ..." (UTF-16 units). */
const WINDOWS_HELPER_CS = String.raw`
using System;
using System.Runtime.InteropServices;

public static class UrunInput {
	[StructLayout(LayoutKind.Sequential)]
	struct MOUSEINPUT { public int dx; public int dy; public int mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
	[StructLayout(LayoutKind.Sequential)]
	struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
	[StructLayout(LayoutKind.Explicit)]
	struct EVENT { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
	[StructLayout(LayoutKind.Sequential)]
	struct INPUT { public uint type; public EVENT e; }

	[DllImport("user32.dll")] static extern uint SendInput(uint count, INPUT[] inputs, int size);
	[DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
	[DllImport("user32.dll")] static extern bool SetProcessDPIAware();
	[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern short VkKeyScanW(char ch);

	static void Send(INPUT input) { SendInput(1, new INPUT[] { input }, Marshal.SizeOf(typeof(INPUT))); }

	static void Mouse(int dx, int dy, uint flags, int data) {
		INPUT input = new INPUT();
		input.type = 0;
		input.e.mi.dx = dx;
		input.e.mi.dy = dy;
		input.e.mi.dwFlags = flags;
		input.e.mi.mouseData = data;
		Send(input);
	}

	static void Key(ushort vk, ushort scan, uint flags) {
		INPUT input = new INPUT();
		input.type = 1;
		input.e.ki.wVk = vk;
		input.e.ki.wScan = scan;
		input.e.ki.dwFlags = flags;
		Send(input);
	}

	// Page Up to the arrows, Insert, Delete, the Windows keys and Menu are extended keys.
	static void VirtualKey(int vk, bool down) {
		bool extended = (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || (vk >= 0x5B && vk <= 0x5D);
		Key((ushort)vk, 0, (down ? 0u : 2u) | (extended ? 1u : 0u));
	}

	static void Unit(int unit) {
		Key(0, (ushort)unit, 4u);
		Key(0, (ushort)unit, 6u);
	}

	public static void Run() {
		SetProcessDPIAware();
		int width = GetSystemMetrics(78), height = GetSystemMetrics(79);
		Console.Out.WriteLine("{\"width\":" + width + ",\"height\":" + height + "}");
		Console.Out.Flush();
		string line;
		while ((line = Console.In.ReadLine()) != null) {
			string[] part = line.Split(' ');
			if (part[0] == "m") {
				int x = int.Parse(part[1]), y = int.Parse(part[2]);
				// Absolute on the virtual desktop, 0-65535 across it.
				Mouse((int)Math.Round(x * 65535.0 / Math.Max(1, width - 1)), (int)Math.Round(y * 65535.0 / Math.Max(1, height - 1)), 0x0001u | 0x4000u | 0x8000u, 0);
			} else if (part[0] == "b") {
				int button = int.Parse(part[1]);
				bool down = part[2] == "1";
				if (button == 1) Mouse(0, 0, down ? 0x0002u : 0x0004u, 0);
				else if (button == 3) Mouse(0, 0, down ? 0x0008u : 0x0010u, 0);
				else if (button == 2) Mouse(0, 0, down ? 0x0020u : 0x0040u, 0);
				else if (down && button == 4) Mouse(0, 0, 0x0800u, 120);
				else if (down && button == 5) Mouse(0, 0, 0x0800u, -120);
				else if (down && button == 6) Mouse(0, 0, 0x1000u, -120);
				else if (down && button == 7) Mouse(0, 0, 0x1000u, 120);
			} else if (part[0] == "k") {
				VirtualKey(int.Parse(part[1]), part[2] == "1");
			} else if (part[0] == "c") {
				int unit = int.Parse(part[1]);
				bool down = part[2] == "1";
				short vk = VkKeyScanW((char)unit);
				if (vk != -1) VirtualKey(vk & 0xff, down);
				else if (down) Unit(unit);
			} else if (part[0] == "t") {
				for (int i = 1; i < part.Length; i++) {
					int unit = int.Parse(part[i]);
					if (unit == 10 || unit == 13) { VirtualKey(0x0D, true); VirtualKey(0x0D, false); }
					else Unit(unit);
				}
			}
		}
	}
}
`;

const WINDOWS_HELPER = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
${WINDOWS_HELPER_CS}
'@
[UrunInput]::Run()
`;

/** Input on this PC's virtual screen (every monitor), in its pixels, through the PowerShell helper. */
export class WindowsInput implements ScreenInput {
	readonly width: number;
	readonly height: number;
	#helper: Helper;

	private constructor(helper: Helper, size: { width: number; height: number }) {
		this.#helper = helper;
		this.width = size.width;
		this.height = size.height;
	}

	static async connect(): Promise<WindowsInput> {
		const script = Buffer.from(WINDOWS_HELPER, "utf16le").toString("base64");
		const { child, hello } = await startHelper("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", script]);
		const helper = new Helper(child);
		try {
			return new WindowsInput(helper, helloSize(hello));
		} catch (error) {
			helper.close();
			throw error;
		}
	}

	move(x: number, y: number): void {
		this.#helper.send(`m ${Math.round(x)} ${Math.round(y)}`);
	}

	button(button: number, down: boolean): void {
		this.#helper.send(`b ${button} ${down ? 1 : 0}`);
	}

	async key(keysym: number, down: boolean): Promise<void> {
		const vk = WINDOWS_KEYS.get(keysym);
		if (vk !== undefined) return this.#helper.send(`k ${vk} ${down ? 1 : 0}`);
		const char = keysymChar(keysym);
		// One UTF-16 unit: the layout's key for it, else the character itself.
		if (char && char.length === 1) this.#helper.send(`c ${char.charCodeAt(0)} ${down ? 1 : 0}`);
		else if (char && down) await this.type(char);
	}

	async type(text: string): Promise<void> {
		if (!text) return;
		const units = Array.from({ length: text.length }, (_, i) => text.charCodeAt(i));
		this.#helper.send(`t ${units.join(" ")}`);
	}

	close(): void {
		this.#helper.close();
	}
}
