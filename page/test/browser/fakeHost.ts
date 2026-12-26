// The call host for the headless overlay test: the real module, but a call that never dials. The test
// hands notices to the room through `window.notice`, as the bot's frames would, and reads what the room
// asked of the call (its sendInput clicks among them) from `window.hostCalls`.
import type { CallHostOptions, HostCall } from "../../src/callHost";

export * from "../../src/callHost";

export async function prewarmCall(): Promise<null> {
  return null;
}

export function startCall(options: CallHostOptions): HostCall {
  const page = window as unknown as { notice: CallHostOptions["onNotice"]; hostCalls: [string, unknown[]][] };
  page.notice = options.onNotice;
  page.hostCalls = [];
  const call = new Proxy(
    {},
    {
      // Not a thenable: every other key is a method that records its call.
      get: (_target, key) =>
        key === "then"
          ? undefined
          : (...args: unknown[]) => {
              page.hostCalls.push([String(key), args]);
              return key === "setCamera" ? Promise.resolve(null) : key === "resumeAudio" ? Promise.resolve() : undefined;
            },
    },
  );
  return call as HostCall;
}
