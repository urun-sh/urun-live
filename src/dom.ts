/**
 * ⚡ Fast mode's DOM steps on the shared browser (executor.ts), over the shown tab's CDP session: a
 * control found by its accessible role and name is clicked or filled, and the page itself answers
 * whether the step worked, in milliseconds, where Sense would take a still and a model call.
 *
 * A name matches exactly first, else as a case-insensitive substring (Playwright's getByRole).
 */
import { type BrowserTab, runBrowserAct } from "./act";
import type { StepAction } from "./executor";

interface AXNode {
	ignored?: boolean;
	name?: { value?: unknown };
	backendDOMNodeId?: number;
}

/** Text that `until` quotes ('Meet at noon.'): the page check waits for it to show. */
const QUOTED = /'([^']{2,}?)'/;
/** The page check polls quoted text this often. */
const POLL_MS = 50;

/** The backend node id of the control with accessible `role` and `name`. */
export async function findControl(tab: BrowserTab, role: string, name: string): Promise<number> {
	const { root } = (await tab.send("DOM.getDocument", { depth: 0 })) as { root: { nodeId: number } };
	const { nodes } = (await tab.send("Accessibility.queryAXTree", { nodeId: root.nodeId, role })) as { nodes: AXNode[] };
	const want = name.toLowerCase();
	const named = nodes.filter(node => !node.ignored && node.backendDOMNodeId !== undefined).map(node => ({ id: node.backendDOMNodeId as number, name: String(node.name?.value ?? "").toLowerCase() }));
	const hit = named.find(node => node.name === want) ?? named.find(node => node.name.includes(want));
	if (!hit) throw new Error(`no ${role} named "${name}" on the page`);
	return hit.id;
}

/** Runs `fn` (a function declaration) with the node as `this`; its JSON result. */
async function onNode(tab: BrowserTab, backendNodeId: number, fn: string): Promise<unknown> {
	const { object } = (await tab.send("DOM.resolveNode", { backendNodeId })) as { object: { objectId: string } };
	const { result } = (await tab.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: fn, returnByValue: true })) as { result: { value?: unknown } };
	return result.value;
}

const SELECT_ALL = `function () {
	this.focus();
	if (typeof this.select === "function") return this.select();
	const range = document.createRange();
	range.selectNodeContents(this);
	getSelection().removeAllRanges();
	getSelection().addRange(range);
}`;

/** Runs a dom step: a click at the control's centre (scrolled into view), or its text replaced as if typed. */
export async function runDomStep(tab: BrowserTab, action: Extract<StepAction, { kind: "dom.click" | "dom.fill" }>, signal: AbortSignal): Promise<void> {
	const node = await findControl(tab, action.role, action.name);
	if (action.kind === "dom.click") return runBrowserAct(tab, { kind: "click", target: { ax_ref: String(node) } }, signal);
	await onNode(tab, node, SELECT_ALL);
	if (signal.aborted) throw new Error("preempted by the user");
	await tab.send("Input.insertText", { text: action.text });
}

/**
 * The page's answer to whether a step worked: a filled field holds its text; a clicked toggle reads
 * aria-pressed; otherwise text that `until` quotes shows within `timeoutMs`; with nothing to check,
 * the act itself.
 */
export async function checkOnPage(tab: BrowserTab, action: StepAction, until: string, timeoutMs: number): Promise<boolean> {
	if (action.kind === "dom.fill") {
		const node = await findControl(tab, action.role, action.name);
		return (await onNode(tab, node, `function () { return "value" in this ? this.value : this.innerText; }`)) === action.text;
	}
	if (action.kind === "dom.click") {
		const node = await findControl(tab, action.role, action.name).catch(() => undefined);
		const pressed = node === undefined ? null : await onNode(tab, node, `function () { return this.getAttribute("aria-pressed"); }`);
		if (typeof pressed === "string") return pressed === "true";
	}
	const quoted = QUOTED.exec(until)?.[1];
	if (!quoted) return true;
	const expression = `document.body.innerText.toLowerCase().includes(${JSON.stringify(quoted.toLowerCase())})`;
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const { result } = (await tab.send("Runtime.evaluate", { expression, returnByValue: true })) as { result: { value?: unknown } };
		if (result.value === true) return true;
		if (Date.now() >= deadline) return false;
		await Bun.sleep(POLL_MS);
	}
}
