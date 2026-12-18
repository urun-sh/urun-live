/** Zoom's web client as a guest, through Vexa's Zoom flow (vexa/zoom). */
import { leaveZoomMeeting, startZoomRemovalMonitor } from "./vexa";
import { linkOn, vexaDriver } from "./vexa-driver";

/** A zoom.us meeting link (/j/<id>, /wc/…, Zoom Events); null for anything else. */
export function zoomUrl(text: string): string | null {
	const url = linkOn(text, host => host === "zoom.us" || host.endsWith(".zoom.us"));
	if (!url) return null;
	return /\/(?:j|wc)\/\d+/.test(url.pathname) || url.hostname === "events.zoom.us" ? url.toString() : null;
}

export const zoom = vexaDriver({
	label: "Zoom",
	hosts: "zoom.us",
	platform: "zoom",
	match: zoomUrl,
	watch: (page, onRemoval) => startZoomRemovalMonitor(page, onRemoval),
	leave: page => leaveZoomMeeting(page),
	unmute: 'button[aria-label="unmute my microphone" i]',
});
