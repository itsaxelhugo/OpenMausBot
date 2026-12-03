import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { expect, it, vi } from "vitest";
import type { SendTurnInput } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import { gatedLocalComputer } from "../local-computer.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { LOCAL_COMPUTER_RELAY, OWN_MCP_HTTP_PATH } from "../routes/own-mcp-http-path.ts";
import { ownMcpHttpRoutes } from "../routes/own-mcp-http.ts";
import { acpComputerRelay, checkAcpComputerCapability, dropAcpComputerLeases, endAcpComputerTurn } from "./acp-local-computer.ts";
import { acpMcpServers, turnStdioMcpServers } from "./turn-mcp.ts";

const DRIVER = `
const labels = new Set();
let initializes = 0;
let initialized = 0;
let calls = 0;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  let result;
  if (method === "notifications/initialized") { initialized++; return; }
  if (method === "initialize") {
    initializes++;
    result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "label-fixture", version: "1" }, instructions: "Fixture instructions." };
  }
  if (method === "tools/list") {
    const cursor = params?.cursor;
    result = { tools: [{ name: cursor ? "use_label" : "create_label", inputSchema: { type: "object" } }],
      ...(cursor ? {} : { nextCursor: "next", _meta: { fixture: "first page", pid: process.pid, initializes, initialized } }) };
  }
  if (method === "tools/call") {
    calls++;
    const label = params.arguments.label;
    if (params.name === "create_label") labels.add(label);
    const found = labels.has(label);
    result = { isError: !found, content: [], structuredContent: { found, pid: process.pid, initializes, initialized, calls },
      _meta: params._meta };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`;

function stdio(server: ReturnType<typeof acpMcpServers>[number]) {
  if (!("command" in server)) throw new Error("expected ACP stdio");
  return server;
}

function privateAuthorization(relay: ReturnType<typeof stdio>): string {
  return JSON.parse(relay.env.find(({ name }) => name === "OMB_REMOTE_MCP_SERVER")!.value).headers.authorization;
}

function startRelay(mount: ReturnType<typeof stdio>) {
  const child = spawn(mount.command, mount.args, {
    env: { ...process.env, ...Object.fromEntries(mount.env.map(({ name, value }) => [name, value])) },
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  return {
    async request(method: string, params?: unknown) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
      const line = await lines.next();
      if (line.done) throw new Error(`relay exited: ${stderr}`);
      const reply = JSON.parse(line.value);
      expect(reply.id).toBe(id);
      return reply;
    },
    async close() {
      child.stdin.end();
      const [code] = await closed;
      expect(code).toBe(0);
    },
    stop() { child.kill(); },
  };
}

it("authenticates the private route before discovery and initializes its child once across mounts", async () => {
  const origin = "http://127.0.0.1:8799";
  const url = new URL(`${origin}${OWN_MCP_HTTP_PATH}${LOCAL_COMPUTER_RELAY}`);
  const gate = `${origin}/api/internal/computer-control`;
  const stub = `globalThis.fetch = async (url, { headers }) =>
    url === "${gate}" && headers.authorization === "Bearer fixture-control-capability"
      ? Response.json({ held: false, helpOpen: false })
      : new Response(null, { status: 401 });`;
  const computer = gatedLocalComputer({
    command: process.execPath, args: ["-e", DRIVER], platform: "linux", scope: "local-computer",
    env: { NODE_OPTIONS: `--import=data:text/javascript;base64,${Buffer.from(stub).toString("base64")}` },
  }, { url: gate, token: "fixture-control-capability" });
  const turn: SendTurnInput = { botId: "bot", threadId: "thread", text: "fixture", integrations: { localComputer: computer } } as SendTurnInput;
  const mount = () => stdio(acpMcpServers(turn)[0]!);
  const post = async (method: string, token?: string, params?: unknown, beforeBody?: () => void) => {
    const req = new IncomingMessage(new Socket());
    if (token) req.headers.authorization = token;
    let reply: { status: number; body: unknown } | undefined;
    await ownMcpHttpRoutes({ req, res: new ServerResponse(req), url, path: url.pathname,
      method: "POST", auth: { kind: "loopback", scopes: [] },
      json: (_res, status, body) => { reply = { status, body }; },
      readBody: async () => { beforeBody?.(); return { jsonrpc: "2.0", id: 1, method, params }; },
    });
    return reply;
  };
  let turnActive = true;
  checkAcpComputerCapability(({ threadId }, token) => turnActive && threadId === turn.threadId && token === "fixture-control-capability");
  try {
    const a = mount();
    const token = privateAuthorization(a);
    expect((await post("initialize"))?.status).toBe(401);
    expect((await post("tools/list", "Bearer fixture-control-capability"))?.status).toBe(401);
    expect(await post("initialize", token)).toMatchObject({ status: 200, body: { result: { serverInfo: { name: "label-fixture" } } } });
    const first = await post("tools/list", token);
    expect(first).toMatchObject({ status: 200, body: { result: { nextCursor: "next", _meta: { initializes: 1, initialized: 1 } } } });
    const label = { label: "in-memory-fixture" };
    expect(await post("tools/call", token, { name: "create_label", arguments: label })).toMatchObject({
      body: { result: { structuredContent: { found: true } } },
    });
    turnActive = false;
    endAcpComputerTurn(turn.threadId);
    expect(await post("tools/call", token, { name: "use_label", arguments: label })).toMatchObject({
      body: { result: { isError: true, content: [{ text: "This turn no longer has this computer." }] } },
    });
    turnActive = true;
    expect(mount()).toEqual(a);
    expect(await post("tools/call", token, { name: "use_label", arguments: label }, () => endAcpComputerTurn(turn.threadId)))
      .toMatchObject({ body: { result: { isError: true } } });
    expect((await post("initialize", token))?.status).toBe(200);
    expect(await post("tools/list", token)).toEqual(first);
    expect(await post("tools/call", token, { name: "use_label", arguments: label })).toMatchObject({
      body: { result: { structuredContent: { found: true, calls: 2 } } },
    });
    const other = privateAuthorization(stdio(acpMcpServers({ ...turn, botId: "another-bot" })[0]!));
    expect(await post("tools/call", other, { name: "use_label", arguments: label })).toMatchObject({
      body: { result: { structuredContent: { found: false, calls: 1 } } },
    });
    const scoped = acpMcpServers({ ...turn, toolScope: { allow: ["mcp:computer:create_label"] } }, { engine: "kimiAgent", toolBudget: 1, textOnlyTools: true });
    expect(stdio(scoped[0]!).args).toEqual([SPAWNED_PROXIES.mcpGate]);
    acpMcpServers({ ...turn, integrations: { localComputer: { ...computer, env: { ...computer.env, FIXTURE_DRIVER_SETTING: "changed" } } } });
    expect((await post("initialize", token))?.status).toBe(401);
  } finally {
    dropAcpComputerLeases();
    checkAcpComputerCapability(() => false);
  }
});

it("expires an idle lease while keeping the same ACP mount when the capability is refreshed", () => {
  vi.useFakeTimers();
  try {
    const computer = gatedLocalComputer({
      command: process.execPath, args: ["-e", DRIVER], env: {}, platform: "linux", scope: "local-computer",
    }, { url: "http://127.0.0.1:8799/api/internal/computer-control", token: "fixture-control-capability" });
    const turn = { botId: "bot", threadId: "thread", text: "fixture", integrations: { localComputer: computer } } as SendTurnInput;
    const first = stdio(acpMcpServers(turn)[0]!);
    const token = privateAuthorization(first).slice("Bearer ".length);
    expect(acpComputerRelay(token)).toBeDefined();
    vi.advanceTimersByTime(10 * 60_000);
    expect(acpComputerRelay(token)).toBeUndefined();
    expect(acpMcpServers(turn)[0]).toEqual(first);
    expect(acpComputerRelay(token)).toBeDefined();
    const cloud = { command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, "computer"],
      env: { OMB_HARNESS_URL: "http://127.0.0.1:8799", OMB_MCP_TOKEN_COMPUTER: "cloud-capability" } };
    const cloudTurn = { ...turn, integrations: { localComputer: cloud } };
    expect(acpMcpServers(cloudTurn, { http: true })[0]).toMatchObject({
      type: "http", url: `http://127.0.0.1:8799${OWN_MCP_HTTP_PATH}computer`,
    });
    expect(acpComputerRelay(token)).toBeUndefined();
  } finally {
    dropAcpComputerLeases();
    vi.useRealTimers();
  }
});

it("keeps an ACP local computer's labels across relay exits and isolates the same mount by bot and descriptor", async () => {
  const controlToken = "fixture-control-capability";
  const gateRequests: Array<string | undefined> = [];
  let held = false;
  const fixture = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    if (url.pathname === "/api/internal/computer-control") {
      gateRequests.push(req.headers.authorization);
      if (req.headers.authorization !== `Bearer ${controlToken}`) return json(res, 401, { error: "unauthorized" });
      return json(res, 200, { held, helpOpen: false, blockedReason: "Fixture person has control." });
    }
    await ownMcpHttpRoutes({ req, res, url, path: url.pathname, method: req.method!, auth: { kind: "loopback", scopes: [] }, json, readBody });
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const origin = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
  const computer = gatedLocalComputer({
    command: process.execPath, args: ["-e", DRIVER], env: {}, platform: "linux", scope: "local-computer", generation: "one",
  }, { url: `${origin}/api/internal/computer-control`, token: controlToken });
  const turn = (botId: string, localComputer = computer): SendTurnInput => ({
    botId, threadId: "same-thread", text: "fixture", integrations: { localComputer },
  } as SendTurnInput);
  const mount = (botId: string, descriptor = computer) => stdio(acpMcpServers(turn(botId, descriptor), { http: true })[0]!);
  const relayUrl = `${origin}${OWN_MCP_HTTP_PATH}${LOCAL_COMPUTER_RELAY}`;
  const init = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" } };
  const relays: ReturnType<typeof startRelay>[] = [];
  const open = (descriptor: ReturnType<typeof stdio>) => {
    const relay = startRelay(descriptor);
    relays.push(relay);
    return relay;
  };
  const args = { arguments: { label: "my-session" }, _meta: { fixture: true } };
  checkAcpComputerCapability(({ threadId }, token) => threadId === "same-thread" && token === controlToken);
  try {
    for (const [method, headers] of [["initialize", {}], ["tools/list", { authorization: `Bearer ${controlToken}` }]] as const) {
      const refused = await fetch(relayUrl, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: init }) });
      expect(refused.status).toBe(401);
      await refused.body?.cancel();
    }
    const a = mount("bot-a");
    expect(a.args).toEqual([SPAWNED_PROXIES.mcpRemote]);
    expect(JSON.stringify(a)).not.toContain(controlToken);
    expect(turnStdioMcpServers(turn("bot-a"))[0]).toEqual({ name: "computer", command: computer.command, args: computer.args, env: computer.env });
    expect(acpMcpServers(turn("", computer))[0]).toMatchObject({ args: computer.args });

    const first = open(a);
    expect((await first.request("initialize", init)).result).toMatchObject({ serverInfo: { name: "label-fixture" }, instructions: "Fixture instructions." });
    expect((await first.request("tools/list")).result).toMatchObject({ tools: [{ name: "create_label" }], nextCursor: "next", _meta: { fixture: "first page" } });
    expect((await first.request("tools/list", { cursor: "next" })).result).toMatchObject({ tools: [{ name: "use_label" }] });
    expect(gateRequests).toEqual([]);
    const created = (await first.request("tools/call", { name: "create_label", ...args })).result;
    expect(created).toMatchObject({ isError: false, _meta: { fixture: true }, structuredContent: { found: true, initializes: 1, initialized: 1, calls: 1 } });
    await first.close();
    endAcpComputerTurn("same-thread");

    const same = mount("bot-a", { ...computer, env: Object.fromEntries(Object.entries(computer.env).reverse()) });
    expect(same).toEqual(a);
    const second = open(same);
    await second.request("initialize", init);
    held = true;
    const denied = (await second.request("tools/call", { name: "use_label", ...args })).result;
    expect(denied).toMatchObject({ isError: true, content: [{ text: "Fixture person has control." }] });
    held = false;
    const reused = (await second.request("tools/call", { name: "use_label", ...args })).result;
    expect(reused.structuredContent).toEqual({ ...created.structuredContent, calls: 2 });
    expect((await second.request("resources/list")).error).toMatchObject({ code: -32601 });
    await second.close();

    const b = mount("bot-b");
    expect(b.env).not.toEqual(a.env);
    const other = open(b);
    await other.request("initialize", init);
    const isolated = (await other.request("tools/call", { name: "use_label", ...args })).result;
    expect(isolated.structuredContent).toMatchObject({ found: false, initializes: 1, initialized: 1 });
    expect(isolated.structuredContent.pid).not.toBe(created.structuredContent.pid);
    await other.close();

    const changed = mount("bot-a", { ...computer, generation: "two" });
    expect(changed.env).not.toEqual(a.env);
    const old = open(a);
    expect((await old.request("initialize", init)).error.message).toContain("HTTP 401");
    await old.close();
    const replacement = open(changed);
    await replacement.request("initialize", init);
    const replaced = (await replacement.request("tools/call", { name: "use_label", ...args })).result;
    expect(replaced.structuredContent.found).toBe(false);
    expect(replaced.structuredContent.pid).not.toBe(created.structuredContent.pid);
    await replacement.close();
    expect(gateRequests).toEqual(Array(5).fill(`Bearer ${controlToken}`));
  } finally {
    for (const relay of relays) relay.stop();
    dropAcpComputerLeases();
    checkAcpComputerCapability(() => false);
    fixture.closeAllConnections();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
  }
}, 30_000);
