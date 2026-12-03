import { afterEach, describe, expect, it, vi } from "vitest";
import { closeAllComputerTransports, closeComputerTransport, computerTransportKey, idleComputerClient, persistentComputerClient, type PersistentTransportClient } from "./computer-transport.ts";

function fakeClient() {
  const calls = { marked: 0, closed: 0, retired: 0 };
  let persistent = true;
  const client = {
    markPersistent: () => { calls.marked += 1; },
    get isPersistent() { return persistent; },
    close: async () => { if (persistent) return; calls.closed += 1; },
    retire: async () => { persistent = false; calls.retired += 1; },
  } satisfies PersistentTransportClient;
  return { client, calls };
}

afterEach(() => closeAllComputerTransports());

describe("computer transport registry", () => {
  it("keys one transport per bot, conversation and host computer", () => {
    const base = computerTransportKey({ botId: "b", conversation: "t" });
    expect(base).toBe(computerTransportKey({ botId: "b", conversation: "t" }));
    expect(base).not.toBe(computerTransportKey({ botId: "b", conversation: "t2" }));
    expect(base).not.toBe(computerTransportKey({ botId: "b2", conversation: "t" }));
    expect(base).not.toBe(computerTransportKey({ botId: "b", conversation: "t", descriptor: { command: "c", args: ["mcp"], env: {} } }));
    expect(computerTransportKey({ conversation: "t" })).toBeUndefined();
    expect(computerTransportKey({ botId: "b" })).toBeUndefined();
  });

  it("creates once per key and reuses it, marking it persistent", () => {
    let created = 0;
    const first = persistentComputerClient("k", () => { created += 1; return fakeClient().client; });
    const second = persistentComputerClient("k", () => { created += 1; return fakeClient().client; });
    expect(created).toBe(1);
    expect(first).toBe(second);
  });

  it("retires the child on teardown so it is never just detached", () => {
    const { client, calls } = fakeClient();
    persistentComputerClient("k", () => client);
    closeComputerTransport("k");
    expect(calls.retired).toBe(1);
    expect(calls.closed).toBe(0);
  });

  it("retires the child after the idle window, and a reuse clears it", () => {
    vi.useFakeTimers();
    try {
      const { client, calls } = fakeClient();
      persistentComputerClient("k", () => client);
      idleComputerClient("k");
      vi.advanceTimersByTime(9 * 60_000);
      expect(calls.retired).toBe(0);
      // A turn before the window builds on the same transport and clears the idle timer.
      expect(persistentComputerClient("k", () => fakeClient().client)).toBe(client);
      vi.advanceTimersByTime(30 * 60_000);
      expect(calls.retired).toBe(0);
      idleComputerClient("k");
      vi.advanceTimersByTime(10 * 60_000);
      expect(calls.retired).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it("ignores an idle request for a transport that is not there", () => {
    expect(() => idleComputerClient("missing")).not.toThrow();
  });
});
