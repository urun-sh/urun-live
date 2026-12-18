/**
 * Copyright 2025-2026 Vexa.ai Inc. and the Vexa contributors.
 * Licensed under the Apache License, Version 2.0 (src/join/vexa/LICENSE).
 *
 * From Vexa-ai/vexa services/vexa-bot/core/src/services/screen-share.ts at 90e5c726 (v0.10.7): the
 * bot's ScreenShareService, which clicks the meeting's own Present / Share (Google Meet, Teams).
 * Changed by uRun: getDisplayMedia answers with the screen canvas of screen-content.ts instead of
 * the Xvfb desktop, so no capture picker or --auto-select-desktop-capture-source is involved; start
 * and stop wait on the meeting's Stop presenting / Stop sharing button instead of fixed sleeps, and
 * report whether the meeting confirms them instead of succeeding regardless; Jitsi's and Zoom's
 * toolbar buttons are added.
 */
import type { Page } from "playwright-core";

const UI_WAIT_MS = 8_000;

const MEET_PRESENT = [
	'button[aria-label*="Share screen"]',
	'button[aria-label*="share screen"]',
	'button[aria-label*="Present now"]',
	'button[aria-label*="present now"]',
	'button[aria-label*="Показать"]',
	'button[aria-label*="Apresentar"]',
	'button[aria-label*="Präsentieren"]',
	'button[data-tooltip*="Present"]',
	'button[data-tooltip*="present"]',
	'button[data-tooltip*="Share screen"]',
].join(", ");
/** Older Meet asks which surface first. */
const MEET_ENTIRE_SCREEN = ['text="Your entire screen"', 'text="Entire screen"', 'text="Весь экран"', 'text="Tela inteira"'].join(", ");
const MEET_STOP = [
	'button[aria-label*="Stop presenting"]',
	'button[aria-label*="Stop sharing"]',
	'button[aria-label*="stop presenting"]',
	'button[aria-label*="stop sharing"]',
	'button[aria-label*="Прекратить"]',
].join(", ");

const TEAMS_SHARE = ['[role="toolbar"] button[aria-label*="Share"]', '[role="toolbar"] button[aria-label*="Present"]', 'button[aria-label*="Share content"]'].join(", ");
const TEAMS_SCREEN = ['button[aria-label*="Screen"]', 'button[aria-label*="Desktop"]'].join(", ");
const TEAMS_STOP = ['button[aria-label*="Stop sharing"]', 'button[aria-label*="Stop presenting"]'].join(", ");
/** Jitsi's toolbar button (urun): one toggle, its label says which way. */
const JITSI_SHARE = '[role="button"][aria-label="Start sharing your screen"], [role="button"][aria-label="Start screen sharing"]';
const JITSI_STOP = '[role="button"][aria-label="Stop sharing your screen"], [role="button"][aria-label="Stop screen sharing"]';

/** Zoom's web client (urun): Share Screen in the footer, Stop Share once presenting. */
const ZOOM_SHARE = ['button[aria-label="Share Screen" i]', 'button[aria-label="Share" i]', 'button[aria-label*="share screen" i]'].join(", ");
const ZOOM_STOP = ['button[aria-label*="Stop Share" i]', 'button[aria-label*="stop sharing" i]', 'button:has-text("Stop Share")'].join(", ");

export type PresentingPlatform = "google_meet" | "teams" | "jitsi" | "zoom";

export interface ScreenShare {
	/** True once the meeting shows the bot presenting. */
	start(): Promise<boolean>;
	/** True once the meeting no longer shows the bot presenting. */
	stop(): Promise<boolean>;
}

export function createScreenShare(page: Page, platform: PresentingPlatform, log: (line: string) => void): ScreenShare {
	const stopButton = page.locator(platform === "teams" ? TEAMS_STOP : platform === "jitsi" ? JITSI_STOP : platform === "zoom" ? ZOOM_STOP : MEET_STOP).first();

	/** The toolbar hides while the mouse is still. */
	const showToolbar = async (): Promise<void> => {
		await page.mouse.move(640, 400 + Math.random()).catch(() => {});
		await page.mouse.move(640, 690).catch(() => {});
	};

	const startMeet = async (): Promise<void> => {
		await showToolbar();
		await page.locator(MEET_PRESENT).first().click({ force: true, timeout: UI_WAIT_MS });
		// Either the share starts (getDisplayMedia answers at once), or the older menu asks which surface.
		const menu = page.locator(MEET_ENTIRE_SCREEN).first();
		await Promise.race([stopButton.waitFor({ state: "attached", timeout: UI_WAIT_MS }), menu.waitFor({ state: "visible", timeout: UI_WAIT_MS })]).catch(() => {});
		if (await menu.isVisible().catch(() => false)) await menu.click({ force: true, timeout: UI_WAIT_MS });
		await stopButton.waitFor({ state: "attached", timeout: UI_WAIT_MS });
	};

	const startTeams = async (): Promise<void> => {
		await showToolbar();
		await page.locator(TEAMS_SHARE).first().click({ timeout: UI_WAIT_MS });
		await page.locator(TEAMS_SCREEN).first().click({ timeout: UI_WAIT_MS });
		await stopButton.waitFor({ state: "attached", timeout: UI_WAIT_MS });
	};

	const startJitsi = async (): Promise<void> => {
		await showToolbar();
		await page.locator(JITSI_SHARE).first().click({ timeout: UI_WAIT_MS });
		await stopButton.waitFor({ state: "attached", timeout: UI_WAIT_MS });
	};

	const startZoom = async (): Promise<void> => {
		await showToolbar();
		await page.locator(ZOOM_SHARE).first().click({ timeout: UI_WAIT_MS });
		await stopButton.waitFor({ state: "attached", timeout: UI_WAIT_MS });
	};

	return {
		async start() {
			if (page.isClosed()) return false;
			try {
				await (platform === "teams" ? startTeams() : platform === "jitsi" ? startJitsi() : platform === "zoom" ? startZoom() : startMeet());
				return true;
			} catch (err) {
				log(`presenting did not start: ${(err as Error).message.split("\n")[0]}`);
				return false;
			}
		},
		async stop() {
			if (page.isClosed()) return true;
			if (!(await stopButton.count().catch(() => 0))) return true;
			try {
				await showToolbar();
				await stopButton.click({ force: true, timeout: UI_WAIT_MS });
				await stopButton.waitFor({ state: "detached", timeout: UI_WAIT_MS });
				return true;
			} catch (err) {
				log(`presenting did not stop: ${(err as Error).message.split("\n")[0]}`);
				return false;
			}
		},
	};
}
