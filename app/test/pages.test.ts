import * as assert from "node:assert/strict";
import { test } from "node:test";

import { API_KEYS_URL, CONTINUE_URL, CREDITS_URL, errorPage, GRANT_URL, KEY_URL, keyPage, messagePage, outOfCreditPage, permissionsPage, readyPage, RETRY_URL, SIGN_UP_URL } from "../src/pages.ts";

test("the key page has a masked field that submits to the app, and links to sign up and to the console's API keys", () => {
	const html = keyPage();
	assert.match(html, /<input type="password" name="key"/);
	assert.ok(html.includes(`action="${KEY_URL}"`));
	assert.ok(html.includes(`href="${API_KEYS_URL}"`));
	assert.ok(html.includes(`href="${SIGN_UP_URL}"`));
	assert.doesNotMatch(html, /role="alert"/);
	assert.match(keyPage("uRun did not accept that key."), /role="alert">uRun did not accept that key\./);
});

test("before the first call the balance and the prices are shown, and without credits the way to add some", () => {
	const ready = readyPage(1000);
	for (const said of ["1,000 credits, about 10 minutes of talking", "100 credits a minute", "90 credits a second"]) assert.ok(ready.includes(said), said);
	assert.doesNotMatch(readyPage(null), /null|NaN/);
	for (const html of [ready, outOfCreditPage()]) {
		assert.ok(html.includes(`href="${CONTINUE_URL}"`));
		assert.ok(html.includes(`href="${CREDITS_URL}"`));
	}
});

test("an error page offers Retry, and keeps the log's path and the technical account behind Details", () => {
	const html = errorPage("uRun Live could not start", "uRun Live took too long to start.", "omp did not serve the call page.\n\nLog: /Users/k/Library/Logs/uRun Live/omp.log");
	assert.ok(html.includes(`href="${RETRY_URL}"`));
	const [visible, details] = html.split("<details>");
	assert.doesNotMatch(visible.slice(visible.indexOf("<main>")), /omp|Log:|\.log/);
	assert.match(details, /<summary>Details<\/summary><pre>omp did not serve[\s\S]*Log: \/Users\/k\/Library\/Logs\/uRun Live\/omp\.log/);
});

test("the permissions page has a button for each permission macOS has not given, and only for those", () => {
	const html = permissionsPage({ accessibility: true, screen: false, microphone: false });
	assert.ok(!html.includes(`${GRANT_URL}?grant=accessibility`));
	assert.ok(html.includes(`${GRANT_URL}?grant=screen`));
	assert.ok(html.includes(`${GRANT_URL}?grant=microphone`));
});

test("text is escaped, so a message cannot add markup", () => {
	assert.doesNotMatch(messagePage("<b>x</b>", `"><script>alert(1)</script>`), /<script>|<b>/);
	assert.doesNotMatch(keyPage(`<img src=x onerror=alert(1)>`), /<img/);
});
