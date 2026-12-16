/**
 * ⚡ Fast mode's DOM actions on the shared browser (module-runner.ts), over the shown tab's CDP session: a
 * control found by its accessible role and name is clicked or filled.
 *
 * A name matches exactly first, else as a case-insensitive substring (Playwright's getByRole).
 */
import { type BrowserTab, runBrowserAct } from "./act";

/** A DOM action a module's code takes: click a control, or replace a field's text. */
export type DomAction = { kind: "dom.click"; role: string; name: string } | { kind: "dom.fill"; role: string; name: string; text: string };

interface AXNode {
	ignored?: boolean;
	name?: { value?: unknown };
	backendDOMNodeId?: number;
}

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
export async function runDomStep(tab: BrowserTab, action: DomAction, signal: AbortSignal): Promise<void> {
	const node = await findControl(tab, action.role, action.name);
	if (action.kind === "dom.click") return runBrowserAct(tab, { kind: "click", target: { ax_ref: String(node) } }, signal);
	await onNode(tab, node, SELECT_ALL);
	if (signal.aborted) throw new Error("preempted by the user");
	await tab.send("Input.insertText", { text: action.text });
}
