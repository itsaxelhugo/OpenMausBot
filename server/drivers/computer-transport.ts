// One bot's "computer" MCP shared across its turns, so a session LABEL the bot created survives to its next turn.
//
// Every `cua-driver mcp` proxy mints a fresh random transport id (proxy.rs: `mcp-<uuid>`), and a session label is a lease
// OWNED by the transport that created it: turn N+1's transport can never use a label turn N created, and it is refused
// with "session is not available to this transport". Keeping ONE transport per bot+conversation alive across turns fixes
// that app-side, without a driver change. Isolation is the key: it names one bot's one conversation, so a label stays
// scoped to its owner and no two bots share a transport.
import { createHash } from "node:crypto";
import type { SendTurnInput } from "../contracts.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { hostComputerKey } from "./chat-host-computer.ts";

/** The transport contract this module needs from a chat MCP client (satisfied by ChatMcpClient). */
export interface PersistentTransportClient {
  markPersistent(): void;
  /** True while the client is a shared transport not yet retired. */
  readonly isPersistent: boolean;
  close(): Promise<void>;
  /** Ends the transport for good, even a shared one whose owner is still live. */
  retire(): Promise<void>;
}

/** How long a shared computer transport is kept after its last turn before it is closed, so an idle bot does not hold a
 * cua-driver child (and its daemon connection) open forever. A later turn before this rebuilds the transport. */
const COMPUTER_TRANSPORT_IDLE_MS = 10 * 60_000;

/** One shared computer transport, keyed by the bot and conversation it belongs to. */
interface PersistentComputerTransport { client: PersistentTransportClient; idle?: ReturnType<typeof setTimeout>; }
/** Process-level: the embedded cua-driver daemon outlives every turn, and a transport must too, so a session label the
 * bot created in one turn can be used in the next. Isolation is the key: it names one bot's one conversation. */
const computerTransports = new Map<string, PersistentComputerTransport>();

/** Closes every shared computer transport. Called on app quit, so no cua-driver child is left behind. */
export function closeAllComputerTransports(): void {
  // closeComputerTransport deletes from the map, so drain by taking a key at a time rather than iterating live.
  for (let key = computerTransports.keys().next().value; key !== undefined; key = computerTransports.keys().next().value) {
    closeComputerTransport(key);
  }
}

/** Closes one shared computer transport for good (bot/conversation teardown, or app quit through closeAllComputerTransports). */
export function closeComputerTransport(key: string, client?: PersistentTransportClient): void {
  const held = computerTransports.get(key);
  if (!held || (client && held.client !== client)) return;
  computerTransports.delete(key);
  if (held.idle) clearTimeout(held.idle);
  // retire() forces the real kill even though the client is marked persistent, so teardown never just detaches.
  void held.client.retire().catch(() => {});
}

/** The shared transport for `key`, created once by `create` and reused. The turn that mounts it reuses the same
 * cua-driver child, so the transport identity is stable and its session labels stay usable; the child is closed only on
 * teardown or after COMPUTER_TRANSPORT_IDLE_MS without a turn, never between two turns of the same bot. */
export function persistentComputerClient<T extends PersistentTransportClient>(key: string, create: () => T): T {
  const existing = computerTransports.get(key);
  if (existing?.client.isPersistent) {
    if (existing.idle) { clearTimeout(existing.idle); existing.idle = undefined; }
    return existing.client as T;
  }
  if (existing) closeComputerTransport(key);
  const client = create();
  client.markPersistent();
  computerTransports.set(key, { client });
  return client;
}

/** Marks the shared transport at `key` idle, so a bot with no further turns does not hold its cua-driver child open. */
export function idleComputerClient(key: string): void {
  const held = computerTransports.get(key);
  if (!held) return;
  if (held.idle) clearTimeout(held.idle);
  held.idle = setTimeout(() => closeComputerTransport(key), COMPUTER_TRANSPORT_IDLE_MS);
  held.idle.unref?.();
}

/** The identity a computer transport is keyed by: the bot, the conversation, and the host-computer descriptor (a rebuilt
 * generation is a different computer, so a stale child is never reused for it). */
type Computer = NonNullable<NonNullable<SendTurnInput["integrations"]>["localComputer"]>;
export interface ComputerTransportIdentity { botId?: string; conversation?: string; descriptor?: Computer }

export function localComputerControlOrigin(computer?: Computer): string | undefined {
  if (computer?.scope !== "local-computer" || computer.command !== process.execPath
      || computer.args.length !== 2 || computer.args[0] !== "--experimental-strip-types" || computer.args[1] !== SPAWNED_PROXIES.localComputer
      || !computer.env.OMB_CUA_COMMAND || !computer.env.OMB_CONTROL_TOKEN) return undefined;
  try {
    const url = new URL(computer.env.OMB_CONTROL_URL ?? "");
    if (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
        && url.pathname === "/api/internal/computer-control" && !url.username && !url.password && !url.hash) return url.origin;
  } catch {}
  return undefined;
}

/** The key naming one bot's one conversation's shared computer transport, or undefined when there is none (no
 * botId/conversation), in which case the computer mounts per turn as before. */
export function computerTransportKey({ botId, conversation, descriptor }: ComputerTransportIdentity): string | undefined {
  if (!botId || !conversation) return undefined;
  const identity = descriptor && localComputerControlOrigin(descriptor)
    ? [descriptor.command, descriptor.args, Object.entries(descriptor.env).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
      descriptor.platform, descriptor.generation, descriptor.scope]
    : descriptor && hostComputerKey(descriptor);
  const fingerprint = createHash("sha256").update(JSON.stringify(identity ?? null)).digest("hex");
  return JSON.stringify([botId, conversation, fingerprint]);
}
