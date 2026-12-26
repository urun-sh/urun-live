/*
 * Vendored from Vexa-ai/vexa core/meetings/modules/join/src/_host.ts at 6b26f7b9 (Apache-2.0; see NOTICE).
 * urun-live changes: Hooks.onLog and Hooks.onCheckpoint, so log lines and checkpoint screenshots go
 * where the embedder says instead of stdout and /app/storage/screenshots.
 */
import type { Page } from "playwright-core";
/**
 * _host.ts — the ENTIRE contract between the isolated joining layer and the
 * outside world. Every file in this package imports host symbols from HERE and
 * nowhere else. This file imports nothing but Node builtins, so the package has
 * zero edges back into vexa-bot/core. That is the isolation guarantee: cut this
 * one file's deps and the join layer is provably standalone.
 *
 * The monolith previously supplied these via ../../utils, ../../types,
 * ../../index and ./recording. Here they are reduced to: a logger, a tiny
 * config shape, and a Hooks object the embedder installs to observe state.
 */

// ── Config: only the fields the join layer actually reads ──────────────
export interface BotConfig {
  platform?: "google_meet" | "teams" | "zoom" | "jitsi" | string;
  botName?: string;
  /** meeting passcode (zoom passcode screen / jitsi room password) */
  passcode?: string;
  authenticated?: boolean;
  uiInteractionMode?: "humanized" | "synthetic";
  automaticLeave?: {
    waitingRoomTimeout: number;
    noOneJoinedTimeout?: number;
    everyoneLeftTimeout?: number;
  };
  [k: string]: any; // tolerate extra fields the embedder passes through
}

// ── Logger (structured single-line JSON, like the monolith's) ──────────
export function logJSON(obj: Record<string, any>): void {
  try { hooks.onLog(JSON.stringify({ ts: new Date().toISOString(), ...obj })); }
  catch { hooks.onLog(String(obj?.msg ?? obj)); }
}
export function log(message: string): void { logJSON({ level: "info", msg: message }); }
export function randomDelay(amount: number): number {
  // deterministic-ish jitter; no Math.random dependency required by callers
  return (2 * 0.5 - 1) * (amount / 10) + amount;
}

// ── Hooks: the embedder's window into join-layer state ─────────────────
export type JoinState =
  | "joining" | "awaiting_admission" | "admitted" | "rejected"
  | "blocked" | "leaving" | "needs_human_help";

export interface Hooks {
  onState: (state: JoinState, detail?: any) => void | Promise<void>;
  /** recording is a HOST concern — the join layer never records. */
  onStopRecording: (page: any, botConfig: BotConfig) => void | Promise<void>;
  /** urun-live: where the join layer's log lines go (upstream: stdout). */
  onLog: (line: string) => void;
  /** urun-live: a diagnostic screenshot the join layer asks for (upstream: /app/storage/screenshots). */
  onCheckpoint: (page: Page, path: string) => void | Promise<void>;
}

const defaultHooks: Hooks = {
  onState: (s, d) => log(`>>> [JOIN-STATE] ${s}${d ? " — " + JSON.stringify(d) : ""}`),
  onStopRecording: () => {},
  onLog: (line) => console.log(line),
  onCheckpoint: async (page, path) => { await page.screenshot({ path, fullPage: true }); },
};
let hooks: Hooks = { ...defaultHooks };
export function setHooks(h: Partial<Hooks>): void { hooks = { ...defaultHooks, ...h }; }

/** urun-live: replaces upstream's `page.screenshot({ path, fullPage: true })` checkpoints. */
export async function checkpoint(page: Page, path: string): Promise<void> {
  await hooks.onCheckpoint(page, path);
}

// ── The exact symbols the copied files import ──────────────────────────
export async function callJoiningCallback(_botConfig: BotConfig): Promise<void> {
  await hooks.onState("joining");
}
export async function callAwaitingAdmissionCallback(_botConfig: BotConfig): Promise<void> {
  await hooks.onState("awaiting_admission");
}
export async function callLeaveCallback(_botConfig: BotConfig, ...rest: any[]): Promise<void> {
  await hooks.onState("leaving", rest?.[0]);
}
/**
 * Bot-detection block (reCAPTCHA / blank block page). The join layer does NOT
 * quit — a human via VNC or an agent via CDP may still solve it — but it MUST
 * surface the state so the host stops waiting blind. Emitted once per block.
 */
export async function callBlockedCallback(
  _botConfig: BotConfig, reason: string, detail?: any,
): Promise<void> {
  await hooks.onState("blocked", { reason, ...detail });
}
export async function callNeedsHumanHelpCallback(
  _botConfig: BotConfig, reason?: string, screenshotPath?: string,
): Promise<void> {
  await hooks.onState("needs_human_help", { reason, screenshotPath });
}
export async function stopGoogleRecording(page?: any, botConfig?: BotConfig): Promise<void> {
  await hooks.onStopRecording(page, botConfig as BotConfig);
}
export async function stopTeamsRecording(page?: any, botConfig?: BotConfig): Promise<void> {
  await hooks.onStopRecording(page, botConfig as BotConfig);
}
export async function stopZoomRecording(page?: any, botConfig?: BotConfig): Promise<void> {
  await hooks.onStopRecording(page, botConfig as BotConfig);
}
export async function stopJitsiRecording(page?: any, botConfig?: BotConfig): Promise<void> {
  await hooks.onStopRecording(page, botConfig as BotConfig);
}
