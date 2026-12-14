// Item 2760: a call starts in the caller's region (the media goes to and from the caller), not the
// region of the Orca host the bot runs on. The page picks it by which regional hub answers it first.
import { afterEach, describe, expect, it, vi } from "vitest";

import { nearestRegion, prewarmCall } from "../src/callHost";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** A fetch that holds each hub's answer until the test lets that hub answer. */
function hubs(): { answer: (host: string) => void; aborted: string[] } {
  const pending = new Map<string, () => void>();
  const aborted: string[] = [];
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const { promise, resolve, reject } = Promise.withResolvers<Response>();
    pending.set(new URL(url).host, () => resolve(new Response(null, { status: 200 })));
    init?.signal?.addEventListener("abort", () => {
      aborted.push(new URL(url).host);
      reject(new Error("aborted"));
    });
    return promise;
  });
  return { answer: (host) => pending.get(host)?.(), aborted };
}

describe("the caller's region", () => {
  it("is the region whose hub answers first; the other probe is dropped", async () => {
    const hub = hubs();
    const picked = nearestRegion();
    hub.answer("hub.east.prod.cloud.urun.sh");
    expect(await picked).toBe("east");
    expect(hub.aborted).toContain("hub.lax.prod.cloud.urun.sh");

    const again = hubs();
    const next = nearestRegion();
    again.answer("hub.lax.prod.cloud.urun.sh");
    expect(await next).toBe("lax");
  });

  it("is none when no hub answers in time, so the call dials as before", async () => {
    vi.useFakeTimers();
    hubs();
    const picked = nearestRegion(500);
    await vi.advanceTimersByTimeAsync(500);
    expect(await picked).toBeUndefined();
  });

  it("rides the prewarm to the host", async () => {
    let body: unknown;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ warmId: "w1" }), { status: 202 });
    });
    expect(await prewarmCall("https://host", "g", "bot-1", "lax")).toBe("w1");
    expect(body).toEqual({ botId: "bot-1", region: "lax" });
  });
});
