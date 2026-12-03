import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer, verificationServerArgs, verificationServerEnvironment, type VerificationServer } from "../scripts/control-omb.ts";
import { MANAGED_WINDOW_PATH } from "./managed-window-tool.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { installLayarStandIn } from "./testing/layar-stand-in.ts";
import { readRegistry, writeRegistry } from "./testing/registry.ts";

const fixtureUrl = "http://127.0.0.1:30301/dummy.html";
const ownerToken = "f".repeat(43);
const step = (args: Record<string, string>, expectError = false) => ({ tool: "managed_window", arguments: args, expectError });
let fixture: VerificationServer | undefined;
let child: ChildProcess | undefined;
let url: string;
type Bot = { id: string; threadId: string };
type Evidence = {
  planKey: string;
  permissionMode: string;
  evidence: Array<{
    step?: { arguments: Record<string, string> };
    result?: { tools: Array<{ name: string }> };
    response?: { result?: { isError?: boolean; content: Array<{ text: string }> } };
  }>;
};

async function api<T = unknown>(method: string, path: string, body?: unknown, status = 200, token?: string) {
  const response = await fetch(url + path, {
    method, signal: AbortSignal.timeout(10_000),
    headers: { "content-type": "application/json", origin: url, "x-openmausbot-desktop-owner": ownerToken,
      ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  expect(response.status, `${method} ${path} ${JSON.stringify(result).slice(0, 300)}`).toBe(status);
  return result as T;
}

afterEach(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  await fixture?.close();
  child = fixture = undefined;
});

it.runIf(process.platform === "darwin").each(["fixed", "adaptive"] as const)("uses two concurrent %s Layar lanes through real authenticated turns", async (layout) => {
  fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  const { info } = fixture;
  url = info.url;
  const a = (await api<{ bot: Bot }>("POST", "/api/bots", { name: "Alpha" }, 201)).bot;
  const b = (await api<{ bot: Bot }>("POST", "/api/bots", { name: "BETA" }, 201)).bot;
  await waitForExit(fixture.child, { signal: "SIGTERM" });
  const bots = readRegistry(info.dataDir).bots;
  for (const bot of bots) {
    if (bot.id !== a.id && bot.id !== b.id) continue;
    bot.computer = "local";
    bot.approvalMode = "full";
    bot.autoApprove = false;
    for (const task of bot.tasks ?? []) {
      task.approvalMode = "full";
      task.autoApprove = false;
    }
  }
  writeRegistry(info.dataDir, { bots });

  const install = installLayarStandIn(info.dataDir, fixtureUrl);
  const grant = join(info.dataDir, "cua.json");
  writeFileSync(grant, JSON.stringify({
    mode: "embedded", status: "ready", socketPath: join(info.dataDir, "unused.sock"),
    mcpCommand: "/fixture/cua-driver", mcpArgs: ["mcp"], mcpEnv: {},
  }));
  const plan = join(info.dataDir, "room-plan.json");
  const release = join(info.dataDir, "finish");
  const ready = (bot: Bot) => join(info.dataDir, `ready-${bot.id}`);
  const work = (bot: Bot, key: string) => ({ key, match: [key], reply: `Done ${key}`, readyFile: ready(bot), gateFile: release, timeoutMs: 30_000, steps: [
    step({ action: "open", url: fixtureUrl }),
    ...(layout === "fixed" ? [step({ action: "show", display: "lg" })] : []),
    step({ action: "read" }),
    step({ action: "click", selector: "#dummy" }),
    step({ action: "type", selector: "#dummy", value: key }),
  ] });
  const denied = { key: "remote-turn", match: ["remote-turn"], reply: "No local window", steps: [step({ action: "open", url: fixtureUrl }, true)] };
  writeFileSync(plan, JSON.stringify({
    [a.id]: { script: [work(a, "first-turn"), denied] },
    [b.id]: { script: [work(b, "second-turn")] },
  }));
  const env = verificationServerEnvironment({
    OMB_TEST_DESKTOP_OWNER_TOKEN: ownerToken, OMB_TEST_DESKTOP_CUA_CONNECTION: grant,
  }, info.dataDir, Number(new URL(url).port));
  Object.assign(env, {
    OMB_AGENTS_TOOL_BRIDGE: "0", OMB_LAYAR_PILOT: "1", OMB_LAYAR_FIXTURE_URL: fixtureUrl, OMB_LAYAR_INSTALL_DIR: install,
    ...(layout === "adaptive" ? { OMB_LAYAR_SPLIT: "1", OMB_LAYAR_BOTS: JSON.stringify({ [a.id]: { label: "Alpha", display: "lg" }, [b.id]: { label: "BETA", display: "lg" } }) }
      : { OMB_LAYAR_BOTS: JSON.stringify({ [a.id]: "Alpha", [b.id]: "BETA" }) }),
  });
  const log = openSync(info.logPath, "a", 0o600);
  child = spawn(process.execPath, verificationServerArgs(env), { env, stdio: ["ignore", log, log] });
  closeSync(log);
  await expect.poll(async () => {
    if (child?.exitCode !== null) throw new Error(`Pilot fixture server quit. See ${info.logPath}`);
    try { return (await fetch(url + "/api/health")).ok; } catch { return false; }
  }, { timeout: 15_000 }).toBe(true);

  const send = (bot: Bot, key: string, token?: string) => api("POST", `/api/bots/${bot.id}/messages`, {
    threadId: bot.threadId, sendId: crypto.randomUUID(), text: key,
  }, 202, token);
  await api("POST", MANAGED_WINDOW_PATH, { action: "open", url: fixtureUrl }, 401);
  await Promise.all([send(a, "first-turn"), send(b, "second-turn")]);
  await expect.poll(() => [a, b].map((bot) => existsSync(ready(bot))), { timeout: 38_000 }).toEqual([true, true]);
  const roots = readdirSync(join(info.dataDir, "tmp")).filter((name) => name.startsWith("omb-layar-"));
  expect(roots).toHaveLength(1);
  const root = join(info.dataDir, "tmp", roots[0], "pilot");
  expect([existsSync(join(root, "Alpha")), existsSync(join(root, "BETA"))]).toEqual([true, true]);
  const slots = join(info.dataDir, "MausBot-status", "slots");
  const cursors = join(info.dataDir, "MausBot-cursor", "state");
  expect(readdirSync(slots).sort()).toEqual(layout === "adaptive" ? ["lg-1.txt", "lg-2.txt", "lg-3.txt", "lg-4.txt"] : ["lg-1.txt", "lg-2.txt"]);
  if (layout === "adaptive") {
    const frames = join(root, "..", "split-frames", "lg");
    expect(["Alpha", "BETA"].map((label) => readFileSync(join(frames, label), "utf8").trim()).sort()).toEqual([
      "Q1 1010 -1055 960 1055", "Q2 1970 -1055 960 1055",
    ]);
  }
  expect(readdirSync(cursors).sort()).toEqual(["Alpha.cur", "BETA.cur"]);
  writeFileSync(release, "");

  const rows = () => existsSync(`${plan}.evidence.jsonl`)
    ? readFileSync(`${plan}.evidence.jsonl`, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Evidence) : [];
  await expect.poll(() => rows().length).toBe(2);
  await expect.poll(() => ["Alpha", "BETA"].map((name) => existsSync(join(root, name)))).toEqual([false, false]);
  await expect.poll(() => [readdirSync(slots), readdirSync(cursors)]).toEqual([[], []]);
  for (const [key, label] of [["first-turn", "Alpha"], ["second-turn", "BETA"]]) {
    const turn = rows().find((row) => row.planKey === key)!;
    expect(turn.permissionMode).toBe("bypassPermissions");
    expect(turn.evidence[0].result?.tools.some((tool) => tool.name === "managed_window")).toBe(true);
    const output = turn.evidence.find((row) => row.step?.arguments.action === "read")?.response?.result;
    expect(output?.content[0].text).toBe(`${label} dummy text`);
  }

  const pairing = await api<{ code: string }>("POST", "/api/auth/pairing", { label: "Fixture paired admin", scopes: ["admin", "client"] });
  const { token } = await api<{ token: string }>("POST", "/api/auth/pair", { code: pairing.code });
  await send(a, "remote-turn", token);
  await expect.poll(() => rows().length, { timeout: 15_000 }).toBe(3);
  expect(rows().find((row) => row.planKey === "remote-turn")?.evidence[0].result?.tools.some((tool) => tool.name === "managed_window")).toBe(false);
  const calls = readFileSync(join(root, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(calls.filter(([cmd]) => cmd === "open").map(([, label]) => label).sort()).toEqual(["Alpha", "BETA"]);
  expect(calls.filter(([cmd]) => cmd === "close").map(([, label]) => label).sort()).toEqual(["Alpha", "BETA"]);
}, 100_000);
