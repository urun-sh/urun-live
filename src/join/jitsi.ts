/** Jitsi Meet (meet.jit.si, 8x8.vc, and self-hosted ones in URUN_LIVE_JITSI_HOSTS) as a guest, through Vexa's Jitsi flow (vexa/jitsi). */
import { leaveJitsiMeeting, startJitsiRemovalMonitor } from "./vexa";
import { linkOn, vexaDriver } from "./vexa-driver";

/** Self-hosted Jitsi Meet hostnames, comma-separated in URUN_LIVE_JITSI_HOSTS. */
export function selfHostedJitsi(env: NodeJS.ProcessEnv = process.env): string[] {
	return (env.URUN_LIVE_JITSI_HOSTS ?? "")
		.split(",")
		.map(host => host.trim().toLowerCase())
		.filter(Boolean);
}

/** A meet.jit.si, 8x8.vc or self-hosted room link; null for anything else. */
export function jitsiUrl(text: string, selfHosted: readonly string[] = selfHostedJitsi()): string | null {
	const url = linkOn(text, host => host === "meet.jit.si" || host === "8x8.vc" || host.endsWith(".8x8.vc") || selfHosted.includes(host));
	return url && url.pathname.replace(/\/+$/, "").length > 1 ? url.toString() : null;
}

export const jitsi = vexaDriver({
	label: "Jitsi Meet",
	hosts: ["meet.jit.si", "8x8.vc", ...selfHostedJitsi()].join(", "),
	platform: "jitsi",
	match: link => jitsiUrl(link),
	watch: (page, onRemoval) => startJitsiRemovalMonitor(page, onRemoval),
	// The app's own count of the conference's visible participants, the bot included.
	others: page =>
		page.evaluate<number | undefined>(
			`(() => { const count = window.APP?.conference?.membersCount; return typeof count === "number" ? count - 1 : undefined; })()`,
		),
	leave: page => leaveJitsiMeeting(page),
	unmute: '[aria-label="Unmute microphone" i], [aria-label^="Unmute" i][role="button"]',
});
