/**
 * The API key prompt for Pi. omp's `ui.input` masks with `{ secret: true }`; Pi's ignores it and
 * showed the pasted key on screen, so Pi gets a component of its own that draws only stars.
 */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";

/** The markers a terminal puts around pasted text. */
const PASTE_MARKS = /\x1b\[20[01]~/g;

export function maskedInput(ctx: ExtensionContext, title: string): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>((tui, _theme, keybindings, done) => {
		// Pi's keybindings match raw terminal input; the types here are omp's, which match parsed keys.
		const keys = keybindings as unknown as { matches(data: string, id: string): boolean };
		let value = "";
		return {
			render: width => [title, `> ${"*".repeat(Math.min(value.length, width - 3))}`, "enter submit  escape cancel"],
			handleInput: (data: string) => {
				if (keys.matches(data, "tui.select.confirm") || data === "\n") return done(value);
				if (keys.matches(data, "tui.select.cancel")) return done(undefined);
				if (keys.matches(data, "tui.editor.deleteCharBackward")) value = value.slice(0, -1);
				else {
					const text = data.replace(PASTE_MARKS, "");
					// Any other escape sequence is a key, not text.
					if (!text.startsWith("\x1b")) value += text.replace(/[\x00-\x1f\x7f]/g, "");
				}
				tui.requestRender();
			},
			invalidate: () => {},
		};
	});
}
