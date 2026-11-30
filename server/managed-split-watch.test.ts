import { afterEach, expect, it, vi } from "vitest";
import { createManagedWindows, managedWindowConfig } from "./managed-window.ts";
import type { PreviewUpdate, SplitDisplay } from "./managed-split-host.ts";
import type { SplitFrame } from "./managed-split-layout.ts";

const fixtureUrl = "http://127.0.0.1:8989/dummy.html";
const lg = { x: 1010, y: -1055, w: 1920, h: 1055 };
const dell = { x: 0, y: 25, w: 1920, h: 996 };
const turns = Array.from({ length: 7 }, (_, i) => ({ botId: `bot-${i}`, threadId: `thread-${i}`, generation: "1" }));
const name = (i: number) => `Bot-${i}`;
const opened = { action: "open", url: fixtureUrl };
const windowId = (label: string) => `abcdef0${label.slice(-1)}`;
const jpeg = "/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==";

function fixture() {
  const config = managedWindowConfig({ OMB_LAYAR_PILOT: "1", OMB_LAYAR_SPLIT: "1", OMB_LAYAR_FIXTURE_URL: fixtureUrl,
    OMB_LAYAR_BOTS: JSON.stringify(Object.fromEntries(turns.map(({ botId }, i) => [botId, { label: name(i), display: i === 6 ? "dell" : "lg" }]))),
  }, "darwin");
  const leases = new Set<SplitDisplay>();
  const plugged = new Set<SplitDisplay>(["lg", "dell"]);
  const occupied = new Set<SplitDisplay>();
  const frames = new Map<string, { display: SplitDisplay; quadrant: number; frame: SplitFrame }>();
  const visible = new Map<string, { display: SplitDisplay; frame: SplitFrame }>();
  const previews: PreviewUpdate[] = [];
  const working = new Set<string>();
  const context = (label: string) => ({ ok: true, fokus_tetap: true, bot: label, konteks: { window: windowId(label), pemilik: label, url: fixtureUrl } });
  const managed = createManagedWindows(config, {
    available: () => true, front: async () => "100", screen: async (d) => plugged.has(d),
    run: async ([action, label, value]) => {
      if (action === "open") {
        working.add(label);
        return { ...context(label), window: windowId(label), mode: "background" };
      }
      if (action === "show") {
        const next = frames.get(label)!;
        expect(leases.has(next.display)).toBe(true);
        for (const [other, view] of visible) {
          if (other === label || view.display !== next.display) continue;
          const a = view.frame, b = next.frame;
          expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).toBe(false);
        }
        visible.set(label, next);
        return { ...context(label), mode: "tampil", slot: `${value}-Q${next.quadrant}`, frame: next.frame };
      }
      if (action === "hide") {
        visible.delete(label);
        return { ...context(label), mode: "background", tersembunyi: true };
      }
      if (action === "close") {
        visible.delete(label);
        working.delete(label);
        return { ...context(label), closed: true };
      }
      return { ...context(label), text: `${label} fixture text` };
    },
    split: {
      async workArea(display) { return plugged.has(display) ? display === "lg" ? lg : dell : null; },
      async reserve(display) { if (occupied.has(display)) return false; leases.add(display); return true; },
      owns: (d) => leases.has(d),
      async release(display) { leases.delete(display); },
      async frame(label, display, quadrant, frame) { frames.set(label, { display, quadrant, frame }); },
      async capture(label, window, validate) {
        expect(visible.has(label)).toBe(false);
        expect(window).toBe(windowId(label));
        validate(context(label));
        return jpeg;
      },
    },
  }, (update) => previews.push(update));
  return { managed, leases, plugged, occupied, visible, previews, working,
    call: (i: number, args: unknown = opened) => managed.call(turns[i], args, () => true, new AbortController().signal) };
}

afterEach(() => vi.useRealTimers());

it("auto-tiles assigned bots, uses live previews at five, and restores windows as bots finish", async () => {
  const f = fixture();
  try {
    expect((await f.call(0)).status).toBe(200);
    expect(f.visible.get(name(0))?.frame).toEqual(lg);
    expect((await f.call(0, { action: "show", display: "dell" })).status).toBe(403);
    expect((await f.call(6)).status).toBe(200);
    const otherMonitor = f.visible.get(name(6));
    expect(otherMonitor?.frame).toEqual(dell);
    expect((await Promise.all([f.call(1), f.call(2), f.call(3)])).map((reply) => reply.status)).toEqual([200, 200, 200]);
    expect(f.visible.size).toBe(5);
    expect(f.visible.get(name(0))?.frame).toEqual({ ...lg, w: 960, h: 527 });
    expect(f.visible.get(name(6))).toBe(otherMonitor);

    expect((await f.call(4)).status).toBe(200);
    expect(f.previews.at(-1)).toEqual({ display: "lg", tiles: Array.from({ length: 5 }, (_, i) => ({ label: name(i), image: jpeg })) });
    expect(f.visible.size).toBe(1);
    expect(f.working.size).toBe(6);
    expect((await f.call(5)).status).toBe(200);
    expect(f.previews.at(-1)?.tiles).toHaveLength(6);
    expect((await f.call(4, { action: "click", selector: "#dummy" })).status).toBe(200);

    await f.call(4, { action: "hide" });
    expect(f.previews.at(-1)?.tiles.map(({ label }) => label)).not.toContain(name(4));
    f.managed.end(turns[5]);
    await expect.poll(() => f.visible.size).toBe(5);
    expect(f.previews.at(-1)?.tiles).toEqual([]);
    expect(f.visible.get(name(6))).toBe(otherMonitor);
    expect(f.working.has(name(4))).toBe(true);
  } finally {
    await f.managed.shutdown();
  }
  expect(f.leases.size).toBe(0);
  expect(f.working.size).toBe(0);
});

it("keeps bots running with a busy or disconnected monitor and restores visibility when it returns", async () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    f.occupied.add("lg");
    expect((await f.call(0)).body).toEqual({ text: "Managed window working in the background. The LG view is unavailable." });
    expect(f.visible.size).toBe(0);
    expect((await f.call(6)).status).toBe(200);
    f.occupied.delete("lg");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(f.visible.size).toBe(2);
    f.plugged.delete("lg");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(f.visible.has(name(0))).toBe(false);
    expect(f.visible.has(name(6))).toBe(true);
    expect((await f.call(0, { action: "type", selector: "#dummy", value: "still working" })).status).toBe(200);
    expect(f.working.size).toBe(2);
    f.plugged.add("lg");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(f.visible.size).toBe(2);
    f.managed.disconnect();
  } finally {
    await f.managed.shutdown();
  }
  expect(f.visible.size).toBe(0);
  expect(f.leases.size).toBe(0);
});
