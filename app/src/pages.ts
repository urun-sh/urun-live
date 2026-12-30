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
/** Checks a pasted key again, after uRun could not be reached: the app has kept it. */
export const CHECK_AGAIN_URL = "urun-live://check-again";
/** Shows the app's log file. */
export const SHOW_LOG_URL = "urun-live://show-log";
export const HELP_URL = "https://urun.sh/contact";

export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

// The call page's own colours (page/src/call.css, its --oc-* tokens): the app is one dark window from start to call.
const SHELL = (body: string, busy = false): string => `<!doctype html><meta charset="utf-8"><title>uRun Live</title>
<style>
:root{color-scheme:dark;--surface:oklch(22.64% 0 0);--raised:oklch(26.86% 0 0);--raised-hover:oklch(32.11% 0 0);--stroke:oklch(100% 0 0/10%);--sub:oklch(71.55% 0 0);--accent:oklch(55.5% .2449 266.68);--accent-hover:oklch(53.11% .2206 267.25);--link:oklch(78.95% .106 263.43)}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:oklch(20.46% 0 0);color:#fff;font:15px/1.5 system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{width:min(520px,100vw - 48px);padding:24px;box-sizing:border-box}h1{font-size:24px;line-height:32px;font-weight:600;letter-spacing:-.01em;margin:20px 0 8px}p{margin:0 0 20px;color:var(--sub)}strong{color:#fff;font-weight:600}
.mark{display:block;width:40px;height:40px;fill:var(--link)}.busy .mark{animation:busy 1.6s ease-in-out infinite}@keyframes busy{50%{opacity:.35}}@media (prefers-reduced-motion:reduce){.busy .mark{animation:none}}
a{color:var(--link)}.button,button{display:inline-block;flex:none;padding:10px 18px;border:0;border-radius:10px;background:var(--accent);color:#fff;font:inherit;font-weight:600;white-space:nowrap;cursor:pointer;text-decoration:none}.button:hover{background:var(--accent-hover)}form button{background:var(--raised)}form button:hover{background:var(--raised-hover)}
input{box-sizing:border-box;width:100%;margin:8px 0 16px;padding:10px 12px;border:1px solid var(--stroke);border-radius:10px;background:var(--surface);color:inherit;font:inherit}label{color:var(--sub)}:focus-visible{outline:2px solid oklch(63.6% .1945 264.29);outline-offset:2px}
.error{color:oklch(78.69% .125 14.78)}ul{list-style:none;margin:0 0 20px;padding:0}li{display:flex;gap:16px;align-items:center;justify-content:space-between;padding:14px 0;border-top:1px solid var(--stroke)}li p{margin:0}.on{color:var(--sub);white-space:nowrap}
details{margin-top:24px;color:var(--sub)}pre{white-space:pre-wrap;word-break:break-word;font:12px/1.5 ui-monospace,monospace}
</style><body${busy ? ` class="busy"` : ""}><main><svg class="mark" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 11a1 1 0 0 1 2 0v2a1 1 0 0 1-2 0zM7 8a1 1 0 0 1 2 0v8a1 1 0 0 1-2 0zM11 5a1 1 0 0 1 2 0v14a1 1 0 0 1-2 0zM15 8a1 1 0 0 1 2 0v8a1 1 0 0 1-2 0zM19 11a1 1 0 0 1 2 0v2a1 1 0 0 1-2 0z"/></svg>${body}</main></body>`;

/** Starting up: a heading and one line, with the mark breathing while it works. */
export function messagePage(heading: string, body: string): string {
	return SHELL(`<h1>${escapeHtml(heading)}</h1><p>${escapeHtml(body)}</p>`, true);
}

/** A failure in plain words with a Retry and ways to get help; the technical account and the log's path are behind Details. */
export function errorPage(heading: string, summary: string, details: string): string {
	return SHELL(
		`<h1>${escapeHtml(heading)}</h1><p>${escapeHtml(summary)}</p><p>If Retry does not help, install uRun Live again.</p>` +
			`<a class="button" href="${RETRY_URL}">Retry</a>&emsp;<a href="${HELP_URL}">Get help</a>&emsp;<a href="${SHOW_LOG_URL}">Show log</a>` +
			`<details><summary>Details</summary><pre>${escapeHtml(details)}</pre></details>`,
	);
}

/**
 * The first-run page: sign up or sign in, and a masked field for the API key. `problem` is why the last try failed;
 * `after`: uRun turned a key down (the caller has an account), or could not be reached to check one.
 */
export function keyPage(problem?: string, after?: "rejected" | "unreachable"): string {
	const actions = {
		first: `<a class="button" href="${SIGN_UP_URL}">Create an account</a>&emsp;<a href="${API_KEYS_URL}">I have an account</a>`,
		rejected: `<a class="button" href="${API_KEYS_URL}">Create a new key</a>`,
		unreachable: `<a class="button" href="${CHECK_AGAIN_URL}">Try again</a>`,
	}[after ?? "first"];
	return SHELL(
		`<h1>Connect your uRun account</h1>` +
			`<p>uRun Live runs on your uRun account. In your browser, choose <strong>Create API key</strong> and copy the key. When you come back here, uRun Live picks it up.</p>` +
			`<p>${actions}</p>` +
			(problem ? `<p class="error" role="alert">${escapeHtml(problem)}</p>` : "") +
			`<form action="${KEY_URL}" method="get" autocomplete="off"><label>Or paste the API key. It is kept in your Mac's Keychain.<input type="password" name="key" required spellcheck="false" autocomplete="off"></label>` +
			`<button type="submit">Continue</button></form>`,
	);
}

/** After the first sign-in: what is left on the account and what a call costs. `credits` is undefined when uRun did not say. */
export function readyPage(credits: number | null | undefined): string {
	const left = typeof credits === "number" ? `You have ${creditsLeft(credits)}.` : "Your account is connected.";
	const row = (what: string, credits: number, per: string) =>
		`<li><strong>${what}</strong><span>${credits.toLocaleString("en-US")} credits ($${(credits / 1000).toFixed(2)}) ${per}</span></li>`;
	return SHELL(
		`<h1>You are ready to talk</h1><p>${escapeHtml(left)}</p>` +
			`<ul>${row("Talking", PRICES.talking, "a minute")}${row("Fast mode, on until you turn it off", PRICES.fastMode, "more a minute")}${row("Bot video, when you turn it on", PRICES.videoSecond * 60, "a minute")}</ul>` +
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
			// A call without the microphone ends at once.
			(granted.microphone ? `<p><a href="${GO_ON_URL}">Go on without the others</a>: you can talk, but fast mode stays off.</p>` : ""),
	);
}

export const pageUrl = (html: string): string => `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
