/** Jitsi Meet (meet.jit.si, 8x8.vc) as a guest, through Vexa's Jitsi flow (vexa/jitsi). */
import { leaveJitsiMeeting, startJitsiRemovalMonitor } from "./vexa";
import { linkOn, vexaDriver } from "./vexa-driver";

/** A meet.jit.si or 8x8.vc room link; null for anything else. */
export function jitsiUrl(text: string): string | null {
	const url = linkOn(text, host => host === "meet.jit.si" || host === "meet.ffmuc.net" || host === "8x8.vc" || host.endsWith(".8x8.vc"));
	return url && url.pathname.replace(/\/+$/, "").length > 1 ? url.toString() : null;
}

export const jitsi = vexaDriver({
	label: "Jitsi Meet",
	hosts: "meet.jit.si, meet.ffmuc.net, 8x8.vc",
	platform: "jitsi",
	match: jitsiUrl,
	watch: (page, onRemoval) => startJitsiRemovalMonitor(page, onRemoval),
	leave: page => leaveJitsiMeeting(page),
	unmute: '[aria-label="Unmute microphone" i], [aria-label^="Unmute" i][role="button"]',
});
