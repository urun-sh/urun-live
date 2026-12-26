/**
 * ⚡ Fast mode's DOM steps on the shared browser (executor.ts), over the shown tab's CDP session: a
 * control found by its accessible role and name is clicked, filled, or has text in it restyled, and
 * the page itself answers whether the step worked, in milliseconds, where Sense would take a still
 * and a model call.
 *
 * A name matches exactly first, else as a case-insensitive substring (Playwright's getByRole).
 */
import { type BrowserTab, runBrowserAct } from "./act";
import type { StepAction } from "./program";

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
	// Names compare with their whitespace folded: pages put a no-break space in "98&nbsp;comments".
	const fold = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();
	const want = fold(name);
	const named = nodes.filter(node => !node.ignored && node.backendDOMNodeId !== undefined).map(node => ({ id: node.backendDOMNodeId as number, name: fold(String(node.name?.value ?? "")) }));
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

/**
 * Restyles every case-insensitive occurrence of `text` in a rich-text field through the editor's
 * own commands (execCommand), so the page's undo and model see it as typed formatting; text that
 * spans formatting (a whole paragraph with a styled word in it) matches the element holding exactly
 * it. A style field left unset stays as it is. Returns how many occurrences it restyled.
 */
function formatFn(text: string, style: object): string {
	return `function () {
	const st = ${JSON.stringify(style)}, needle = ${JSON.stringify(text.toLowerCase())};
	this.focus();
	document.execCommand("styleWithCSS", false, true);
	const ranges = [];
	const walk = document.createTreeWalker(this, NodeFilter.SHOW_TEXT);
	for (let node = walk.nextNode(); node; node = walk.nextNode()) {
		const hay = node.textContent.toLowerCase();
		for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) {
			const range = document.createRange();
			range.setStart(node, i);
			range.setEnd(node, i + needle.length);
			ranges.push(range);
		}
	}
	if (!ranges.length) {
		const whole = [...this.querySelectorAll("*")].filter(el => el.innerText.trim().toLowerCase() === needle.trim());
		const el = whole.find(el => !whole.some(other => other !== el && el.contains(other)));
		if (el) {
			const range = document.createRange();
			range.selectNodeContents(el);
			ranges.push(range);
		}
	}
	const sel = getSelection();
	for (const range of ranges.reverse()) {
		sel.removeAllRanges();
		sel.addRange(range);
		for (const cmd of ["underline", "bold", "italic"]) if (cmd in st && document.queryCommandState(cmd) !== st[cmd]) document.execCommand(cmd);
		if (st.color) document.execCommand("foreColor", false, st.color);
		if (st.font) document.execCommand("fontName", false, st.font);
		if (st.size) {
			const span = document.createElement("span");
			span.style.fontSize = st.size + "px";
			const picked = sel.getRangeAt(0);
			span.appendChild(picked.extractContents());
			picked.insertNode(span);
		}
	}
	sel.removeAllRanges();
	return ranges.length;
}`;
}

/** Runs a dom step: a click at the control's centre (scrolled into view), its text replaced as if typed, or text in it restyled. */
export async function runDomStep(tab: BrowserTab, action: Extract<StepAction, { kind: "dom.click" | "dom.fill" | "dom.format" }>, signal: AbortSignal): Promise<void> {
	const node = await findControl(tab, action.role, action.name);
	if (action.kind === "dom.click") return runBrowserAct(tab, { kind: "click", target: { ax_ref: String(node) } }, signal);
	if (action.kind === "dom.format") {
		if ((await onNode(tab, node, formatFn(action.text, action.style))) === 0) throw new Error(`"${action.text}" is not in ${action.role} "${action.name}"`);
		return;
	}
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
