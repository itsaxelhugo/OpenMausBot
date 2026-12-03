import { createHash, createHmac, randomBytes } from "node:crypto";
import type { SendTurnInput } from "../contracts.ts";
import { failure, type RpcId } from "../harness-mcp-request.ts";
import { mcpStdioServer } from "../mcp-gate-config.ts";
import { AGENTS_NODE_FLAG } from "../proxy-paths.ts";
import { LOCAL_COMPUTER_RELAY, OWN_MCP_HTTP_PATH } from "../routes/own-mcp-http-path.ts";
import { ChatMcpClient } from "./chat-mcp-client.ts";
import { hostComputerStartupMs } from "./chat-host-computer.ts";
import { closeComputerTransport, computerTransportKey, idleComputerClient, localComputerControlOrigin, persistentComputerClient } from "./computer-transport.ts";

type Computer = NonNullable<NonNullable<SendTurnInput["integrations"]>["localComputer"]>;
type Owner = { botId: string; threadId: string };
interface Lease extends Owner {
  key: string;
  credentialHash: string;
  computer: Computer;
  pending: number;
  client?: ChatMcpClient;
  turn: AbortController;
  expiry?: ReturnType<typeof setTimeout>;
}

const LEASE_IDLE_MS = 10 * 60_000;
const CALL_MS = 10 * 60_000;
const secret = randomBytes(32);
const leases = new Map<string, Lease>();
const owners = new Map<string, Lease>();
const ownerKey = ({ botId, threadId }: Owner) => JSON.stringify([botId, threadId]);
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

let capabilityActive: ((owner: Owner, token: string) => boolean) | undefined;

export function checkAcpComputerCapability(check: NonNullable<typeof capabilityActive>): void {
  capabilityActive = check;
}

function drop(lease: Lease): void {
  clearTimeout(lease.expiry);
  leases.delete(lease.credentialHash);
  owners.delete(ownerKey(lease));
  lease.turn.abort();
  closeComputerTransport(lease.key);
}

export function dropAcpComputerLeases(threadId?: string): void {
  for (const lease of owners.values()) if (threadId === undefined || lease.threadId === threadId) drop(lease);
}

export function endAcpComputerTurn(threadId: string): void {
  for (const lease of owners.values()) {
    if (lease.threadId !== threadId) continue;
    lease.turn.abort();
    lease.turn = new AbortController();
    armExpiry(lease);
  }
}

function active(lease: Lease): boolean {
  return capabilityActive?.(lease, lease.computer.env.OMB_CONTROL_TOKEN!) ?? false;
}

function armExpiry(lease: Lease): void {
  clearTimeout(lease.expiry);
  lease.expiry = setTimeout(() => {
    if (active(lease)) armExpiry(lease);
    else drop(lease);
  }, LEASE_IDLE_MS);
  lease.expiry.unref();
}

export function acpComputerMount(turn: SendTurnInput, computer: Computer | undefined) {
  const { botId, threadId } = turn;
  if (!botId?.trim() || !threadId?.trim()) return computer;
  const owner = { botId, threadId };
  const previous = owners.get(ownerKey(owner));
  const origin = localComputerControlOrigin(computer);
  if (!computer || !origin) {
    if (previous) drop(previous);
    return computer;
  }
  const key = computerTransportKey({ botId, conversation: threadId, descriptor: computer })!;
  if (previous && previous.key !== key) drop(previous);
  // Security invariant: a lease can be reconstructed after idle without changing a warm ACP session's mount.
  const token = createHmac("sha256", secret).update(key).digest("hex");
  const lease = previous?.key === key ? previous : {
    ...owner, key, credentialHash: hash(token), computer: { ...computer, args: [...computer.args], env: { ...computer.env } },
    pending: 0, turn: new AbortController(),
  };
  leases.set(lease.credentialHash, lease);
  owners.set(ownerKey(owner), lease);
  armExpiry(lease);
  const relay = mcpStdioServer({ type: "http", url: `${origin}${OWN_MCP_HTTP_PATH}${LOCAL_COMPUTER_RELAY}`,
    headers: { authorization: `Bearer ${token}` } }, { nodeEnv: AGENTS_NODE_FLAG })!;
  return { command: relay.command, args: relay.args ?? [], env: relay.env ?? {} };
}

type RelayFrame = { jsonrpc?: unknown; id?: RpcId; method?: unknown; params?: unknown };

export function acpComputerRelay(token: string) {
  const lease = leases.get(hash(token));
  if (!lease) return undefined;
  const turn = lease.turn;
  const callAllowed = active(lease);
  const answer = async (frame: RelayFrame | null, signal: AbortSignal): Promise<unknown> => {
    if (!frame || frame.jsonrpc !== "2.0" || typeof frame.method !== "string"
      || (frame.id != null && typeof frame.id !== "number" && typeof frame.id !== "string")) {
      return failure(null, null, "Invalid request.", -32600);
    }
    if (!Object.hasOwn(frame, "id")) return undefined;
    const { method, params, id = null } = frame;
    if (method !== "initialize" && method !== "ping" && method !== "tools/list" && method !== "tools/call") {
      return failure(id, method, "Method not found.", -32601);
    }
    if (signal.aborted || leases.get(lease.credentialHash) !== lease ||
        (method === "tools/call" && (!callAllowed || turn.signal.aborted || !active(lease)))) {
      return failure(id, method, "This turn no longer has this computer.");
    }
    const callSignal = method === "tools/call" ? AbortSignal.any([signal, turn.signal]) : signal;
    lease.pending += 1;
    let client: ChatMcpClient | undefined;
    try {
      client = lease.client ??= persistentComputerClient(lease.key, () => new ChatMcpClient(lease.computer, true));
      const startupMs = hostComputerStartupMs();
      const initialization = await client.initialize(callSignal, startupMs);
      callSignal.throwIfAborted();
      const result = method === "initialize" ? { ...initialization, capabilities: { tools: {} } }
        : await client.call(method, params, callSignal, method === "tools/call" ? CALL_MS : startupMs, true);
      return { jsonrpc: "2.0", id, result };
    } finally {
      lease.pending -= 1;
      if (!lease.pending) {
        lease.client = undefined;
        if (client && !client.isPersistent) closeComputerTransport(lease.key, client);
        if (leases.get(lease.credentialHash) === lease) idleComputerClient(lease.key);
      }
    }
  };
  return { key: lease.key, answer };
}
