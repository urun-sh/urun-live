/**
 * What every driver uses to read and work a meeting client's page: ordered selector lists (the first
 * visible match wins) and phrase lists matched in the page's text. Ported from urun-sh/examples
 * qwen-live/meeting/backend/meeting_runtime/drivers (3d7df62e), a port of Vexa's Apache-2.0 join bricks.
 */
import type { CdpTab } from "./cdp";

/** A page expression: the first visible, enabled element any of `selectors` matches, list order first. */
export function firstVisible(selectors: readonly string[]): string {
	return `(() => {
		for (const sel of ${JSON.stringify(selectors)}) {
			for (const el of document.querySelectorAll(sel)) {
				const r = el.getBoundingClientRect();
				if (r.width > 0 && r.height > 0 && el.getAttribute('aria-disabled') !== 'true') return el;
			}
		}
		return null;
	})()`;
}

/** A page expression: the first visible button whose own text is one of `labels` (an icon's text after
 *  it allowed), list order first. */
export function buttonByText(labels: readonly string[]): string {
	return `(() => {
		const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
		const buttons = [...document.querySelectorAll('button, [role="button"]')].filter((el) => {
			const r = el.getBoundingClientRect();
			return r.width > 0 && r.height > 0 && el.getAttribute('aria-disabled') !== 'true';
		});
		for (const label of ${JSON.stringify(labels.map(label => label.toLowerCase()))}) {
			const hit = buttons.find((el) => norm(el.innerText) === label || norm(el.innerText).startsWith(label + ' '));
			if (hit) return hit;
		}
		return null;
	})()`;
}

/** The page's visible text, whitespace folded and lower-cased; empty while the page cannot answer. */
export function bodyText(tab: CdpTab): Promise<string> {
	return tab.evaluate<string>("(document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').toLowerCase()").catch(() => "");
}

/** The first of `phrases` in `text`. */
export function found(text: string, phrases: readonly string[]): string | undefined {
	return phrases.find(phrase => text.includes(phrase));
}

export function sleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}
