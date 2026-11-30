import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { availableTools, catalogProfileFromEnv } from "./drivers/agents-catalog.ts";
import { createManagedWindows, isPilotDisplay, managedWindowConfig } from "./managed-window.ts";
import { installLayarStandIn } from "./testing/layar-stand-in.ts";

const url = "http://127.0.0.1:8989/dummy.html";
const env = {
  OMB_LAYAR_PILOT: "1",
  OMB_LAYAR_BOTS: JSON.stringify({ first: "Alpha", second: "BETA" }),
  OMB_LAYAR_FIXTURE_URL: url,
};
const alpha = { botId: "first", threadId: "a", generation: "1" };
const beta = { botId: "second", threadId: "b", generation: "2" };
const open = { action: "open", url };
const windowId = "abcdef01";
const success = (bot: string, extra = {}) => ({ ok: true, bot, fokus_tetap: true, ...extra });
const page = (bot: string, extra = {}) => success(bot, { url, text: "fixture", konteks: { window: windowId, pemilik: bot, url }, ...extra });
function deferred() {
  let resolve!: () => void;
  const wait = new Promise<void>((done) => { resolve = done; });
  return { wait, resolve };
}

function fixture(override?: (args: string[]) => Promise<unknown> | undefined) {
  const calls: string[][] = [];
  let front = "101", screen = true, allowed = true;
  const managed = createManagedWindows(managedWindowConfig(env, "darwin"), {
    available: () => true,
    front: async () => front,
    screen: async () => screen,
    run: async (args) => {
      calls.push(args);
      const [action, bot, ...tail] = args;
      return override?.(args) ?? (action === "open" ? success(bot, { window: windowId, mode: "background" })
        : action === "close" ? success(bot, { closed: true })
        : action === "show" ? success(bot, { mode: "tampil", slot: `${tail[0]}-Q1` })
        : action === "hide" ? success(bot, { mode: "background", tersembunyi: true }) : page(bot));
    },
  });
  return {
    ...managed, calls,
    run: (turn = alpha, args: unknown = open, signal = new AbortController().signal) => managed.call(turn, args, () => allowed, signal),
    focus: () => { front = "202"; }, badDisplay: () => { screen = false; }, revoke: () => { allowed = false; },
  };
}

describe("managed windows", () => {
  it("defaults off and refuses invalid platform, origin and colliding Layar identities", () => {
    expect(managedWindowConfig({}, "darwin")).toBeNull();
    expect(managedWindowConfig(env, "linux")).toBeNull();
    for (const value of ["http://localhost:8989/dummy.html", "http://127.0.0.1:8989@elsewhere.test/dummy.html", "https://127.0.0.1:8989/dummy.html", "http://127.0.0.1:8989/dummy.html?next=https://elsewhere.test"]) {
      expect(managedWindowConfig({ ...env, OMB_LAYAR_FIXTURE_URL: value }, "darwin")).toBeNull();
    }
    for (const pair of [["Alpha", "alpha"], ["Alpha-Lead", "Alpha Lead"], ["Alpha", "Alpha · 1"], ["Alpha", "Alpha#1"], ["Alpha", "--foo"], ["Alpha", "../x"]]) {
      expect(managedWindowConfig({ ...env, OMB_LAYAR_BOTS: JSON.stringify({ first: pair[0], second: pair[1] }) }, "darwin")).toBeNull();
    }
    const catalog = (flags: NodeJS.ProcessEnv) => availableTools(catalogProfileFromEnv(flags)).map((tool) => tool.name);
    expect(catalog({})).not.toContain("managed_window");
    expect(catalog({ OMB_MANAGED_WINDOW: "1" })).toContain("managed_window");
  });

  it("runs two bot lanes concurrently with exact server labels and one in-flight action per bot", async () => {
    const first = deferred(), second = deferred();
    const f = fixture(([action, bot]) => action === "open"
      ? (bot === "Alpha" ? first : second).wait.then(() => success(bot, { window: windowId, mode: "background" })) : undefined);
    const a = f.run(alpha), b = f.run(beta);
    await expect.poll(() => f.calls.filter(([action]) => action === "open").map(([, bot]) => bot)).toEqual(["Alpha", "BETA"]);
    expect((await f.run({ ...alpha, threadId: "other", generation: "other" })).status).toBe(409);
    expect((await f.run(alpha)).status).toBe(409);
    second.resolve();
    expect((await b).status).toBe(200);
    first.resolve();
    expect((await a).status).toBe(200);
    for (const turn of [alpha, beta]) expect((await f.run(turn, { action: "show", display: "lg" })).status).toBe(200);
    await f.shutdown();
    expect(f.calls.filter(([action]) => action === "close")).toEqual([["close", "Alpha"], ["close", "BETA"]]);
  });

  it("refuses foreign ids, actor overrides, unsafe selectors and CLI flags before execution", async () => {
    const f = fixture();
    expect((await f.run({ ...alpha, botId: "FIRST" })).status).toBe(403);
    expect((await f.run(alpha, { ...open, url: "http://127.0.0.1:8989/elsewhere" })).status).toBe(403);
    for (const args of [
      { ...open, label: "BETA" }, { ...open, botId: "second" }, { ...open, generation: "2" }, { ...open, tab: windowId },
      { action: "show", display: "xiaomi" }, { action: "click", selector: "button:has(input)" },
      { action: "type", selector: "#dummy", value: "--tab=12345678" }, { action: "type", selector: "#dummy", value: "one\u0000two" },
      { action: "exec", path: "/bin/sh" },
    ]) expect((await f.run(alpha, args)).status).toBe(400);
    expect(f.has(alpha.botId, "Alpha")).toBe(true);
    expect(f.has(alpha.botId, "ALPHA")).toBe(false);
    expect(f.calls).toEqual([]);
    expect((await f.run()).status).toBe(200);
    expect((await f.run(alpha, { action: "type", selector: "#dummy", value: "literal $() and ;" })).status).toBe(200);
    expect(f.calls.at(-1)).toEqual(["type", "Alpha", "#dummy", "literal $() and ;"]);
    await f.shutdown();
  });

  it("rejects a physical Xiaomi in an allowed position and closes when display verification fails", async () => {
    const geometry = { x: 1010, y: -1080, w: 1920, h: 1080 };
    expect(isPilotDisplay([{ nama: "LG HDR", ...geometry }], "lg")).toBe(true);
    expect(isPilotDisplay([{ nama: "Xiaomi", ...geometry }], "lg")).toBe(false);
    expect(isPilotDisplay([{ nama: "LG HDR", ...geometry }, { nama: "Xiaomi", ...geometry }], "lg")).toBe(false);
    expect(isPilotDisplay([{ nama: "LG HDR", ...geometry, x: 0 }], "lg")).toBe(false);
    const f = fixture();
    await f.run();
    f.badDisplay();
    expect((await f.run(alpha, { action: "show", display: "lg" })).status).toBe(409);
    expect(f.calls.map(([action]) => action)).toEqual(["open", "read", "close"]);
  });

  it("keeps the owned window usable in the background when every display slot is occupied", async () => {
    const f = fixture(([action, bot]) => action === "show" ? Promise.resolve({ ok: false, bot, code: "slot_penuh" }) : undefined);
    expect((await f.run()).status).toBe(200);
    const show = await f.run(alpha, { action: "show", display: "lg" });
    expect(show.status).toBe(409);
    expect(show.body).toHaveProperty("error", "All slots on this display are occupied. The managed window remains usable in the background.");
    expect(f.calls.at(-1)).toEqual(["hide", "Alpha"]);
    expect((await f.run(alpha, { action: "type", selector: "#dummy", value: "still works" })).status).toBe(200);
    await f.shutdown();
  });

  it("stops only the affected lane on lost focus, refused authorization or unconfirmed ownership", async () => {
    const f = fixture(([action, bot]) => action === "click" && bot === "Alpha" ? Promise.resolve(page("BETA", { insiden: "internal native output" })) : undefined);
    await f.run();
    await f.run(beta);
    const click = await f.run(alpha, { action: "click", selector: "#button" });
    expect(click).toMatchObject({ status: 409 });
    expect(JSON.stringify(click)).not.toContain("internal native output");
    expect(f.calls.at(-1)).toEqual(["close", "Alpha"]);
    expect((await f.run(beta, { action: "read" })).status).toBe(200);
    f.focus();
    expect((await f.run(beta, { action: "read" })).status).toBe(409);
    expect(f.calls.at(-1)).toEqual(["close", "BETA"]);
    const revoked = fixture();
    await revoked.run();
    revoked.revoke();
    expect((await revoked.run(alpha, { action: "read" })).status).toBe(403);
    await revoked.shutdown();
    expect(revoked.calls.at(-1)).toEqual(["close", "Alpha"]);
  });

  it("runs cleanup after a disconnected action and fences late cleanup from the replacement turn", async () => {
    const clicked = deferred(), closing = deferred();
    let closes = 0;
    const f = fixture(([action, bot]) => action === "click" ? clicked.wait.then(() => page(bot))
      : action === "close" && ++closes === 1 ? closing.wait.then(() => success(bot, { closed: true })) : undefined);
    await f.run();
    const controller = new AbortController();
    const first = f.run(alpha, { action: "click", selector: "#button" }, controller.signal);
    await expect.poll(() => f.calls.at(-1)?.[0]).toBe("click");
    controller.abort();
    f.end(alpha);
    const next = { ...alpha, generation: "next" };
    expect((await f.run(next)).status).toBe(409);
    expect(closes).toBe(0);
    clicked.resolve();
    await expect.poll(() => closes).toBe(1);
    expect((await f.run(next)).status).toBe(409);
    closing.resolve();
    expect((await first).status).toBe(409);
    expect((await f.run(next)).status).toBe(200);
    f.end(alpha);
    expect((await f.run(next, { action: "read" })).status).toBe(200);
    expect(closes).toBe(1);
    await f.shutdown();
    expect(closes).toBe(2);
  });

  it("closes after ambiguous open and never returns native command output", async () => {
    const f = fixture(([action]) => action === "open" ? Promise.reject(new Error("secret native argv and stderr")) : undefined);
    const reply = await f.run();
    expect(reply.status).toBe(409);
    expect(JSON.stringify(reply)).not.toContain("secret");
    expect(f.calls).toEqual([["open", "Alpha", url, "OpenMausBot dummy fixture"], ["close", "Alpha"]]);
    expect((await f.run()).status).toBe(409);
  });

  it.runIf(process.platform === "darwin")("executes the fixed Layar commands in a separate home and state root", async () => {
    const parent = mkdtempSync(join(tmpdir(), "omb-layar-test-"));
    vi.stubEnv("TMPDIR", parent);
    const install = installLayarStandIn(parent, url);
    const f = createManagedWindows(managedWindowConfig({ ...env, OMB_LAYAR_INSTALL_DIR: install }));
    const run = (turn: typeof alpha, args: unknown) => f.call(turn, args, () => true, new AbortController().signal);
    try {
      expect((await Promise.all([run(alpha, open), run(beta, open)])).map((reply) => reply.status)).toEqual([200, 200]);
      expect((await Promise.all([alpha, beta].map((turn) => run(turn, { action: "show", display: "lg" })))).map((reply) => reply.status)).toEqual([200, 200]);
      expect((await run(beta, { action: "read" })).body).toEqual({ text: "BETA dummy text" });
      expect((await run(alpha, { action: "type", selector: "#dummy", value: "`$()` ; literal" })).status).toBe(200);
      expect((await run(alpha, { action: "hide" })).status).toBe(200);
      expect((await run(alpha, { action: "close" })).status).toBe(200);
      await f.shutdown();
      const home = readdirSync(parent).find((name) => name.startsWith("omb-layar-"))!;
      const pilot = join(parent, home, "pilot");
      expect([existsSync(join(pilot, "Alpha")), existsSync(join(pilot, "BETA"))]).toEqual([false, false]);
      expect(existsSync(join(install, "state"))).toBe(false);
      expect(readdirSync(join(parent, "MausBot-status", "slots"))).toEqual([]);
      expect(readdirSync(join(parent, "MausBot-cursor", "state"))).toEqual([]);
      const calls = readFileSync(join(pilot, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(calls).toContainEqual(["type", "Alpha", "#dummy", "`$()` ; literal"]);
    } finally {
      await f.shutdown();
      vi.unstubAllEnvs();
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
