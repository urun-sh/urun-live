/** Microsoft Teams as an anonymous guest, through Vexa's Teams flow (vexa/msteams). */
import { leaveMicrosoftTeams, startTeamsRemovalMonitor } from "./vexa";
import { linkOn, vexaDriver } from "./vexa-driver";

/** A teams.microsoft.com or teams.live.com meeting link; null for anything else. */
export function teamsUrl(text: string): string | null {
	const url = linkOn(text, host => host === "teams.microsoft.com" || host.endsWith(".teams.microsoft.com") || host === "teams.live.com");
	return url && url.pathname.length > 1 ? url.toString() : null;
}

export const teams = vexaDriver({
	label: "Microsoft Teams",
	hosts: "teams.microsoft.com, teams.live.com",
	platform: "teams",
	match: teamsUrl,
	watch: (page, onRemoval) => startTeamsRemovalMonitor(page, onRemoval),
	leave: page => leaveMicrosoftTeams(page),
	unmute: '#microphone-button[aria-label^="Unmute"]',
});
