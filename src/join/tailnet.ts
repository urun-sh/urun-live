/**
 * A meeting on a tailnet host (`*.ts.net`, such as a self-hosted Jitsi) is reached from the browser's sandbox,
 * which is off the tailnet and has no TUN: userspace tailscaled joins with the key in
 * URUN_LIVE_TAILNET_AUTHKEY_FILE (JSON `{authkey}` or the bare key), and Chromium goes through its HTTP proxy.
 * WebRTC then sends no UDP of its own; media rides the meeting's TURN over TCP through the same proxy.
 */
import * as fs from "node:fs";

const TAILSCALE_VERSION = "1.106.6";
const PROXY = "127.0.0.1:1056";
const SOCKET = "/tmp/urun-join-ts/sock";
export const TAILNET_KEY_PATH = "/tmp/urun-join-ts/key";
export const TAILNET_CHROME_FLAGS = [`--proxy-server=http://${PROXY}`, "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"];

/** The tailnet auth key a meeting at `url` needs: undefined off the tailnet; throws when it needs one and none is set. */
export function tailnetKey(url: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	const host = new URL(url).hostname.toLowerCase();
	if (!host.endsWith(".ts.net")) return undefined;
	const file = env.URUN_LIVE_TAILNET_AUTHKEY_FILE?.trim();
	if (!file) throw new Error(`${host} is on a tailnet and URUN_LIVE_TAILNET_AUTHKEY_FILE is not set`);
	const text = fs.readFileSync(file, "utf8").trim();
	const json: unknown = text.startsWith("{") ? JSON.parse(text) : undefined;
	const key = json && typeof json === "object" && "authkey" in json ? json.authkey : text;
	if (typeof key !== "string" || !key.startsWith("tskey-")) throw new Error(`${file} holds no tailnet auth key`);
	return key;
}

/** Root shell that installs tailscale (checked against its published sha256) and joins the tailnet in
 *  userspace as `hostname`, reading the key from TAILNET_KEY_PATH and deleting it once up. */
export function tailnetUp(hostname: string): string {
	const pkg = `tailscale_${TAILSCALE_VERSION}_$A`;
	return [
		"set -e",
		`chmod 600 ${TAILNET_KEY_PATH}`,
		'A=$(uname -m | sed "s/x86_64/amd64/;s/aarch64/arm64/")',
		"if ! command -v tailscaled >/dev/null; then",
		`  cd /tmp && curl -fsSLo ts.tgz https://pkgs.tailscale.com/stable/${pkg}.tgz`,
		`  echo "$(curl -fsSL https://pkgs.tailscale.com/stable/${pkg}.tgz.sha256)  ts.tgz" | sha256sum -c - >/dev/null`,
		`  tar xzf ts.tgz && cp ${pkg}/tailscale ${pkg}/tailscaled /usr/local/bin/ && rm -rf ts.tgz ${pkg}`,
		"fi",
		`setsid tailscaled --tun=userspace-networking --state=mem: --socket=${SOCKET} --outbound-http-proxy-listen=${PROXY} </dev/null >/tmp/urun-join-ts/tailscaled.log 2>&1 &`,
		`for i in $(seq 40); do [ -S ${SOCKET} ] && break; sleep 0.25; done`,
		`tailscale --socket=${SOCKET} up --auth-key=file:${TAILNET_KEY_PATH} --hostname=${hostname} --accept-dns=false --timeout=60s`,
		`rm -f ${TAILNET_KEY_PATH}`,
	].join("\n");
}
