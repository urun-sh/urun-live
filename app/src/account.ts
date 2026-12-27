/**
 * What a uRun key's account has left, from the endpoint `urun account credit` reads, and the published
 * prices (https://urun.sh/pricing). Plain Node, no Electron, so it runs under `node --test`.
 */
const CREDITS_API = "https://api.urun.sh/v1/cli/credits";

/** Credits a minute of talking costs, a minute of fast mode adds, and a second of the bot's video costs. 1,000 credits are $1. */
export const PRICES = { talking: 100, fastMode: 80, videoSecond: 90 };

/** `credits`: what is left, or null for an account that is not charged. */
export type Account = { credits: number | null };

/** The key's account; "rejected" when uRun does not know the key, undefined when it does not answer. */
export async function readAccount(apiKey: string, fetcher: typeof fetch = fetch, timeoutMs = 8000): Promise<Account | "rejected" | undefined> {
	try {
		const response = await fetcher(CREDITS_API, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(timeoutMs) });
		if (response.status === 401) return "rejected";
		if (!response.ok) return undefined;
		const { credits } = (await response.json()) as { credits?: { available_credits?: unknown; exempt?: unknown } };
		if (credits?.exempt === true) return { credits: null };
		const left = Number(credits?.available_credits ?? Number.NaN);
		return Number.isFinite(left) ? { credits: Math.floor(left) } : undefined;
	} catch {
		return undefined;
	}
}

/** "1,000 credits, about 10 minutes of talking". */
export function creditsLeft(credits: number): string {
	const minutes = Math.floor(credits / PRICES.talking);
	const time = minutes < 1 ? "less than a minute" : `about ${minutes.toLocaleString("en-US")} ${minutes === 1 ? "minute" : "minutes"}`;
	return `${credits.toLocaleString("en-US")} ${credits === 1 ? "credit" : "credits"}, ${time} of talking`;
}
