/**
 * Whether a newer uRun Live is out. The app only says so and links to the download: macOS installs
 * updates by itself only for an app signed with a Developer ID. Plain Node, no Electron.
 */
const RELEASES_API = "https://api.github.com/repos/urun-sh/urun-live/releases?per_page=30";
export const DOWNLOAD_URL = "https://urun.sh/live";

/** The app's release tags; the repository also releases other things. */
const TAG = /^urun-live-app-v(\d+)\.(\d+)\.(\d+)$/;

/** Above 0 when `a` is the newer of two x.y.z versions. */
function compare(a: string, b: string): number {
	const [left, right] = [a, b].map(version => version.split(".").map(part => Number.parseInt(part, 10) || 0));
	return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

/** GitHub answered, with an error status: not the person's connection. */
export class AnswerError extends Error {}

/** The newest published version if it is newer than `current`, else undefined. Throws when there is no answer, or an AnswerError. */
export async function newerVersion(current: string, fetcher: typeof fetch = fetch, timeoutMs = 8000): Promise<string | undefined> {
	const response = await fetcher(RELEASES_API, { headers: { Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(timeoutMs) });
	if (!response.ok) throw new AnswerError(`GitHub answered ${response.status}`);
	const releases = (await response.json()) as { tag_name: string; draft: boolean; prerelease: boolean }[];
	const [newest] = releases
		.filter(release => !release.draft && !release.prerelease && TAG.test(release.tag_name))
		.map(release => release.tag_name.replace("urun-live-app-v", ""))
		.sort((a, b) => compare(b, a));
	return newest && compare(newest, current) > 0 ? newest : undefined;
}
