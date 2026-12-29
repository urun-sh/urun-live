/**
 * Pointer and keyboard input on a shared desktop, whatever drives it: XTest on an X display
 * (x11-input.ts), CoreGraphics events on macOS (mac-input.ts), SendInput on Windows
 * (windows-input.ts). Buttons and keys use X's numbering on every platform.
 */
export interface ScreenInput {
	/** The screen's size in the input's own units; points land in [0, width) x [0, height). */
	readonly width: number;
	readonly height: number;
	/** Moves the pointer to (`x`, `y`). */
	move(x: number, y: number): void;
	/** Presses or releases X button `button`: 1 left, 2 middle, 3 right, 4/5 wheel up/down, 6/7 left/right. */
	button(button: number, down: boolean): void;
	/** Presses or releases the key of X keysym `keysym`; modifier keys stay down until released. */
	key(keysym: number, down: boolean): Promise<void>;
	/** Types `text`, one character after another. */
	type(text: string): Promise<void>;
	close(): void;
}
