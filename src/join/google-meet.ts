/** Google Meet as a guest, through Vexa's Meet flow (vexa/googlemeet): humanized X11 input, up to 20 knocks. */
import { leaveGoogleMeet, startGoogleRemovalMonitor } from "./vexa";
import { linkOn, vexaDriver } from "./vexa-driver";

/** A meet.google.com meeting link, normalised to https://meet.google.com/<code>; null for anything
 *  else. Takes what people paste: no scheme, Slack's <...>, a /meet/ prefix, a query or a slash. */
export function googleMeetUrl(text: string): string | null {
	const url = linkOn(text, host => host === "meet.google.com");
	const code = url && /^\/(?:meet\/)?([a-z]{3}-[a-z]{4}-[a-z]{3}|lookup\/[\w-]+)\/?$/i.exec(url.pathname)?.[1];
	return code ? `https://meet.google.com/${code.toLowerCase()}` : null;
}

export const googleMeet = vexaDriver({
	label: "Google Meet",
	hosts: "meet.google.com",
	platform: "google_meet",
	match: googleMeetUrl,
	watch: (page, onRemoval) => startGoogleRemovalMonitor(page, onRemoval),
	leave: page => leaveGoogleMeet(page),
	unmute: 'button[aria-label*="Turn on microphone"]',
	muteControl: 'button[aria-label*="Turn off microphone"]',
	// Vexa's most. Live on item 4425 one join took 17 refused knocks before admission.
	maxKnocks: 20,
});
