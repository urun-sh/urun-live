/**
 * The fingerprint fixes Vexa's meeting browser adds on every document (core/meetings/modules/remote-browser/src/browser.ts,
 * Apache-2.0): what a GPU-less sandbox Chromium still shows that Meet's anti-abuse scores as a bot.
 * Runs before the page's own scripts, beside page-media.ts.
 */
export const STEALTH_SCRIPT = `(() => {
	const g = globalThis;
	// No GPU: WebGL is SwiftShader, a "server" tell. Report an Intel/Mesa GPU, consistent with a Linux UA.
	const spoof = { 37445: "Google Inc. (Intel)", 37446: "ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL 4.6)" };
	const patchGL = proto => {
		if (!proto || !proto.getParameter) return;
		const original = proto.getParameter;
		const wrapped = function (param) {
			return param in spoof ? spoof[param] : original.call(this, param);
		};
		try {
			wrapped.toString = original.toString.bind(original);
		} catch {}
		proto.getParameter = wrapped;
	};
	patchGL(g.WebGLRenderingContext && g.WebGLRenderingContext.prototype);
	patchGL(g.WebGL2RenderingContext && g.WebGL2RenderingContext.prototype);
	try {
		if (g.navigator && g.navigator.deviceMemory === undefined) Object.defineProperty(g.navigator, "deviceMemory", { get: () => 8, configurable: true });
	} catch {}
	try {
		if (g.chrome && !g.chrome.runtime) g.chrome.runtime = { id: undefined, connect: () => {}, sendMessage: () => {} };
	} catch {}
})();`;
