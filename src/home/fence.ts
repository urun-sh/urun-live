// Vendored from urun-sh/orca da73acc, src/shared/quoted-text-fence.ts:3-12 (MIT, Copyright (c) 2026 Lovecast Inc.).

/** Text between markers it cannot close: the closing marker is one longer than the text's longest
 *  run of '>' (at least three), found in one pass so a long run of '>' costs no more than other text. */
export function fenceQuotedText(text: string): string {
	let longest = 0;
	let run = 0;
	for (let index = 0; index < text.length; index += 1) {
		run = text.charCodeAt(index) === 62 ? run + 1 : 0;
		longest = Math.max(longest, run);
	}
	const length = Math.max(3, longest + 1);
	return ["<".repeat(length), text, ">".repeat(length)].join("\n");
}
