/**
 * The app's own pages, shown in the window while the call page is not: starting up, a failure, and
 * what a fresh install has to ask (the uRun API key, and on a Mac whose screen the extension acts on,
 * macOS's permissions). Plain strings, no Electron, so they run under `node --test`. The buttons are
 * links to `urun-live://` addresses the window intercepts (src/main.ts); nothing here talks to the network.
 */

import { creditsLeft, PRICES } from "./account.ts";
import { type Grant, GRANTS } from "./consent.ts";

/** Where a caller creates an API key (the CLI's `urun login` opens the same page); signed out, it asks to sign in first. */
export const API_KEYS_URL = "https://console.urun.sh/settings/api-keys";
/** Creates an account, then lands on the API keys page. */
export const SIGN_UP_URL = "https://console.urun.sh/auth/start?screen=sign-up&returnPathname=/settings/api-keys";
export const CREDITS_URL = "https://console.urun.sh/settings/credits";
const PRICING_URL = "https://urun.sh/pricing";
export const RETRY_URL = "urun-live://retry";
/** The button of a page that waits to be read: the price, or that the credit is used up. */
export const CONTINUE_URL = "urun-live://continue";
/** Forgets the saved key and asks for another. */
export const SWITCH_ACCOUNT_URL = "urun-live://switch-account";
/** The key form's address: the key arrives as its `key` query, and is never navigated to. */
export const KEY_URL = "urun-live://key";
/** The permissions page's buttons: ask macOS for one (`?grant=`), reopen the app, go on without the rest. */
export const GRANT_URL = "urun-live://grant";
export const REOPEN_URL = "urun-live://reopen";
export const GO_ON_URL = "urun-live://go-on";

export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

const SHELL = (body: string): string => `<!doctype html><meta charset="utf-8"><title>uRun Live</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0d12;color:#e8eaf0;font:15px/1.5 system-ui,sans-serif}
main{width:min(560px,100vw - 48px);padding:24px}h1{font-size:20px;font-weight:600;margin:0 0 12px}p{margin:0 0 16px;color:#c3c7d4}
a{color:#8ab4ff}.button,button{display:inline-block;padding:8px 16px;border:0;border-radius:8px;background:#3b6cf6;color:#fff;font:inherit;cursor:pointer;text-decoration:none}form button{background:#232838}
input{box-sizing:border-box;width:100%;margin:4px 0 16px;padding:8px 10px;border:1px solid #394055;border-radius:8px;background:#141824;color:inherit;font:inherit}
.error{color:#ff9b9b}ul{list-style:none;margin:0 0 16px;padding:0}li{display:flex;gap:16px;align-items:center;justify-content:space-between;padding:12px 0;border-top:1px solid #232838}li p{margin:0}.on{color:#7ddc9b}
details{margin-top:24px;color:#8b90a0}pre{white-space:pre-wrap;word-break:break-word;font:12px/1.5 ui-monospace,monospace}
</style><body><main>${body}</main></body>`;

/** Starting up: a heading and one line. */
export function messagePage(heading: string, body: string): string {
	return SHELL(`<h1>${escapeHtml(heading)}</h1><p>${escapeHtml(body)}</p>`);
}

/** A failure in plain words with a Retry; the technical account and the log's path are behind Details. */
export function errorPage(heading: string, summary: string, details: string): string {
	return SHELL(
		`<h1>${escapeHtml(heading)}</h1><p>${escapeHtml(summary)}</p><a class="button" href="${RETRY_URL}">Retry</a>` +
			`<details><summary>Details</summary><pre>${escapeHtml(details)}</pre></details>`,
	);
}

/** The first-run page: sign up or sign in, and a masked field for the API key. `problem` is why the last try failed. */
export function keyPage(problem?: string): string {
	return SHELL(
		`<h1>Connect your uRun account</h1>` +
			`<p>uRun Live runs on your uRun account. In your browser, choose <strong>Create API key</strong> and copy the key. When you come back here, uRun Live picks it up.</p>` +
			`<p><a class="button" href="${SIGN_UP_URL}">Create an account</a>&emsp;<a href="${API_KEYS_URL}">I have an account</a></p>` +
			(problem ? `<p class="error" role="alert">${escapeHtml(problem)}</p>` : "") +
			`<form action="${KEY_URL}" method="get" autocomplete="off"><label>Or paste the API key. It is kept in your Mac's Keychain.<input type="password" name="key" required spellcheck="false" autocomplete="off"></label>` +
			`<button type="submit">Continue</button></form>`,
	);
}

/** After the first sign-in: what is left on the account and what a call costs. `credits` is undefined when uRun did not say. */
export function readyPage(credits: number | null | undefined): string {
	const left = typeof credits === "number" ? `You have ${creditsLeft(credits)}.` : "Your account is connected.";
	const row = (what: string, price: string) => `<li><strong>${what}</strong><span>${price}</span></li>`;
	return SHELL(
		`<h1>You are ready to talk</h1><p>${escapeHtml(left)}</p>` +
			`<ul>${row("Talking", `${PRICES.talking} credits a minute`)}${row("Fast mode, when you turn it on", `${PRICES.fastMode} more a minute`)}${row("Bot video, when you turn it on", `${PRICES.videoSecond} credits a second`)}</ul>` +
			`<p>1,000 credits are $1. The model your agent thinks with is charged by use, at the <a href="${PRICING_URL}">published prices</a>. Your Mac may ask for permissions next. The call then starts by itself, and ends when you hang up or close the window.</p>` +
			`<p><a class="button" href="${CONTINUE_URL}">Continue</a>&emsp;<a href="${CREDITS_URL}">Add credits</a></p>`,
	);
}

/** The account has nothing left to talk with. */
export function outOfCreditPage(): string {
	return SHELL(
		`<h1>You are out of credits</h1><p>uRun Live needs credits for a call. Add some, then come back here.</p>` +
			`<p><a class="button" href="${CREDITS_URL}">Add credits</a>&emsp;<a href="${CONTINUE_URL}">Check again</a>&emsp;<a href="${SWITCH_ACCOUNT_URL}">Use another account</a></p>`,
	);
}

/** What macOS still has to allow before the agent can act on this Mac's screen. */
export function permissionsPage(granted: Record<Grant, boolean>): string {
	const rows = (Object.keys(GRANTS) as Grant[]).map(grant => {
		const { title, why } = GRANTS[grant];
		const state = granted[grant] ? `<span class="on">On</span>` : `<a class="button" href="${GRANT_URL}?grant=${grant}">Turn on</a>`;
		return `<li><div><strong>${escapeHtml(title)}</strong><p>${escapeHtml(why)}</p></div>${state}</li>`;
	});
	return SHELL(
		`<h1>Let uRun Live use your Mac</h1>` +
			`<p>Your Mac asks you to allow each of these. Turn on uRun Live in the System Settings window that opens, then come back here: the call page opens once all three are on.</p>` +
			`<ul>${rows.join("")}</ul>` +
			`<p>Turned one on and it still says Turn on? <a href="${REOPEN_URL}">Reopen uRun Live</a>.</p>` +
			`<p><a href="${GO_ON_URL}">Go on without them</a>: you can talk, but fast mode stays off.</p>`,
	);
}

export const pageUrl = (html: string): string => `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
