/**
 * A call hands its spoken requests to the coding agent, which needs a model of its own. A first-time
 * omp or Pi with only a uRun API key has none, so every request failed with "No model selected"
 * while the voice said it would do it. The key is a model login too (app/urun-models does the same
 * for the desktop app), so such a session takes uRun's first chat model. One that has a model is
 * left alone, and nothing is written to the agent's settings.
 */
import type { ExtensionAPI, ExtensionContext, ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { chatModels } from "../app/urun-models/index";
import type { UrunCredentials } from "./config";

export async function ensureAgentModel(pi: ExtensionAPI, ctx: ExtensionContext, { apiKey, baseUrl }: UrunCredentials): Promise<void> {
	// With no model omp has none and Pi holds a placeholder whose provider is "unknown".
	if (ctx.model && ctx.model.provider !== "unknown") return;
	try {
		const response = await fetch(`${baseUrl}/v1/models`, {
			headers: { Authorization: `Bearer ${apiKey}` },
			signal: AbortSignal.timeout(8_000),
		});
		if (!response.ok) throw new Error(`${baseUrl}/v1/models answered ${response.status}`);
		const [spec] = chatModels(await response.json());
		if (!spec) throw new Error("this key lists no model an agent can run on");
		// omp reads the efforts uRun takes from `thinking`; Pi reads them from `thinkingLevelMap`.
		const config = { ...spec, thinking: spec.thinking as ProviderModelConfig["thinking"], thinkingLevelMap: spec.thinking?.effortMap };
		pi.registerProvider("urun", { baseUrl: `${baseUrl}/v1`, apiKey, api: "openai-completions", models: [config] });
		const model = ctx.modelRegistry.find("urun", spec.id);
		if (!model || !(await pi.setModel(model))) throw new Error(`could not select urun/${spec.id}`);
		ctx.ui.notify(`Your agent had no model, so this session uses uRun's ${spec.id}. /model changes it.`, "info");
	} catch (error) {
		ctx.ui.notify(
			`Your agent has no model, so spoken requests cannot run (${error instanceof Error ? error.message : String(error)}). Set one with /login or /model.`,
			"warning",
		);
	}
}
