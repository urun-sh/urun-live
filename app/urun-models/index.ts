/**
 * An omp extension the desktop app loads beside urun-live: the uRun API key is also the login for
 * the model that runs the agent's turns, so a caller never signs in to a second service. It offers
 * uRun's own text models (OpenAI-compatible chat completions on the inference endpoint) as the
 * provider "urun". The app passes the key in `URUN_API_KEY`; the provider's `apiKey` names that
 * variable, so the key itself is never in its config.
 *
 * Erasable TypeScript only, and no imports: omp loads this file as it is.
 */

const DEFAULT_BASE_URL = "https://inference.urun.sh";
/** An agent that reads files and runs tools needs room: this leaves out uRun's speech, image and perception models. */
const MIN_CONTEXT = 32_768;
const MAX_OUTPUT = 32_768;
/** uRun's reasoning models take low, medium and xhigh as `reasoning_effort` and refuse "high" and "minimal". */
const THINKING = { mode: "effort", efforts: ["low", "medium", "high"], defaultLevel: "medium", effortMap: { high: "xhigh" } } as const;
/** The listing does not say which models take images: these do. */
const SEES = /^qwen3\.8-/;
/** What omp starts on until the key's listing answers: with no model at all it exits, and the app never opens. */
const BUILT_IN = { data: [{ id: "qwen3.8-27b:nvfp4", context_length: 262_144, capabilities: { reasoning: true } }] };

export interface ModelSpec {
	id: string;
	name: string;
	reasoning: boolean;
	thinking?: { mode: "effort"; efforts: string[]; defaultLevel: string; effortMap: Record<string, string> };
	input: ("text" | "image" | "audio")[];
	supportsTools: boolean;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
}

/** The text models in a `GET /v1/models` listing, those serving now first. */
export function chatModels(listing: unknown): ModelSpec[] {
	const rows = (listing as { data?: unknown } | undefined)?.data;
	if (!Array.isArray(rows)) return [];
	const models: { spec: ModelSpec; ready: boolean }[] = [];
	for (const row of rows) {
		if (!row || typeof row !== "object") continue;
		const { id, context_length: context, capabilities, ready } = row as Record<string, any>;
		if (typeof id !== "string" || typeof context !== "number" || context < MIN_CONTEXT) continue;
		models.push({
			ready: ready === true,
			spec: {
				id,
				name: id,
				reasoning: capabilities?.reasoning === true,
				...(capabilities?.reasoning === true ? { thinking: { ...THINKING, efforts: [...THINKING.efforts], effortMap: { ...THINKING.effortMap } } } : {}),
				input: SEES.test(id) ? ["text", "image"] : ["text"],
				supportsTools: true,
				// uRun bills prepaid credits, not per token to the caller's provider account.
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: context,
				maxTokens: Math.min(MAX_OUTPUT, context),
			},
		});
	}
	return models.sort((a, b) => Number(b.ready) - Number(a.ready)).map(model => model.spec);
}

export default function (pi: { registerProvider(name: string, config: object): void }, env: NodeJS.ProcessEnv = process.env): void {
	if (!env.URUN_API_KEY?.trim()) return;
	const baseUrl = (env.URUN_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
	// The Mac app's name and version, on the agent's model requests too.
	const client: Record<string, string> = env.URUN_LIVE_CLIENT ? { "x-urun-client": env.URUN_LIVE_CLIENT } : {};
	pi.registerProvider("urun", {
		baseUrl: `${baseUrl}/v1`,
		apiKey: "URUN_API_KEY",
		api: "openai-completions",
		models: chatModels(BUILT_IN),
		headers: client,
		// The key's own listing says which models it may use and which are serving.
		fetchDynamicModels: async (apiKey: string | undefined) => {
			const response = await fetch(`${baseUrl}/v1/models`, {
				headers: { Authorization: `Bearer ${apiKey ?? env.URUN_API_KEY}`, ...client },
				signal: AbortSignal.timeout(8000),
			});
			if (!response.ok) throw new Error(`uRun answered ${response.status} for its model list`);
			return chatModels(await response.json());
		},
	});
}
