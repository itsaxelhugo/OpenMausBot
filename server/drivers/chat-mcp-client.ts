import { stripControlPlaneEnv } from "../config.ts";
import { augmentedPath } from "../env-path.ts";
import { mcpCommandEnvironment } from "../mcp-environment.ts";
import { killCliTree, spawnCli } from "../procs.ts";
import { redactSecretsInText } from "../redact.ts";
import { modelVisible, withUiExtension, type AppObserver } from "../mcp-app-observer.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";

export const STARTUP_MS = 8_000;
const STARTUP_TIMED_OUT = "MCP startup timed out";
const REQUEST_TIMED_OUT = "MCP request timed out; execution outcome may be uncertain";
const STDERR_TAIL_CHARS = 4_000, STDERR_LINE_CHARS = 300;
const FRAME_BYTES = 2 * 1024 * 1024;
/** Past the limit a server is searched, not listed, so this only bounds what one server may offer. */
const SERVER_TOOLS_MAX = 2_000;
const MAX_PAGES = 100;
const MAX_FRAMES = 10_000;

type Server = { command: string; args: string[]; env: Record<string, string> };

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function aborted(): Error { return new Error("MCP operation cancelled"); }

export class McpRequestRefused extends Error {}

/** The refusal text keeps the request's method and the server's error code — never its message, which is
 * the server's own text and may hold anything. */
function mcpRefusalText(method: string | undefined, error: unknown): string {
  const code = object(error) && typeof error.code === "number" && Number.isFinite(error.code) ? error.code : "?";
  return `MCP request failed; inspect the configured integration (method ${method ?? "?"}, JSON-RPC code ${code})`;
}

/** A chat-runtime bot's tools never get the operator's control-plane secrets; the entry's own env is applied last. */
export function chatMcpEnvironment(serverEnv: Record<string, string>, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source, PATH: augmentedPath() };
  stripControlPlaneEnv(env);
  return mcpCommandEnvironment(env, serverEnv);
}

export class ChatMcpClient {
  private readonly frameBytes: number;
  private child: ReturnType<typeof spawnCli>;
  /** A client kept across turns (see persistComputerClient): the transport is shared, so this turn's close detaches
   * instead of killing the child, and the next turn reuses the same connection. */
  private persistent = false;
  private initialization?: Promise<Record<string, unknown>>;
  private readonly localGate: boolean;

  /** Marks the client as the bot's shared computer transport (see persistentComputerClient). */
  markPersistent(): void { this.persistent = true; }
  /** True while the client is a shared transport not yet retired. */
  get isPersistent(): boolean { return this.persistent && !this.closed; }
  private buffer = "";
  private nextId = 1;
  private frames = 0;
  private closed = false;
  private closing?: Promise<void>;
  private failure?: string;
  private cleanup?: { elapsed: number; stopped: boolean };
  private stderrTail = "";
  private readonly configured: string[];
  /** Where a failed start stopped, for the log line that reports it. */
  startupPhase?: string;
  private pending = new Map<number, { method: string; cancel(): void; resolve(value: unknown): void; reject(error: Error, matched?: boolean): void }>();

  /** `configured`: a server the person set up, whose own environment passes the bot box as theirs. */
  constructor(server: Server, computerUse = false, configured = false) {
    this.localGate = server.args.includes(SPAWNED_PROXIES.localComputer);
    this.frameBytes = computerUse ? 32 * 1024 * 1024 : FRAME_BYTES;
    this.configured = Object.values(server.env).filter((value) => value.length >= 6);
    try {
      // The desktop shell inherits Finder's bare PATH, where `npx`-style servers cannot find `node`.
      this.child = spawnCli(server.command, server.args, {
        stdio: ["pipe", "pipe", "pipe"], env: chatMcpEnvironment(server.env),
        ...(configured ? { box: { allowEnv: Object.keys(server.env), configured: true } } : {}),
      }, "bot");
    } catch { throw new Error("MCP server could not start; check its command and installation"); }
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onData(chunk));
    this.child.stderr.on("data", (chunk: Buffer | string) => { this.stderrTail = `${this.stderrTail}${chunk}`.slice(-STDERR_TAIL_CHARS); });
    this.child.on("error", () => this.fail(new Error("MCP server could not start; check its command and installation")));
    // "close" follows the last of its output, so what it said on the way out is read first; a helper still holding stderr doesn't hold this up.
    this.child.on("exit", () => {
      const stop = () => this.fail(new Error(`MCP server exited before the session closed.${this.lastWords()}`));
      this.child.once("close", stop);
      setTimeout(stop, 200).unref();
    });
    this.child.stdin.on("error", () => this.fail(new Error("MCP server input closed")));
  }

  /** The last line the server wrote to stderr, for saying why it stopped. Stderr can hold credentials, so its configured
   * values and anything shaped like a secret are masked first, and a line cut off by the tail is never shown. */
  private lastWords(): string {
    const whole = this.stderrTail.length >= STDERR_TAIL_CHARS ? this.stderrTail.slice(this.stderrTail.indexOf("\n") + 1 || this.stderrTail.length) : this.stderrTail;
    const masked = this.configured.reduce((text, value) => text.split(value).join("[redacted]"), whole);
    const line = redactSecretsInText(masked).split("\n").map((entry) => entry.trim()).filter(Boolean).at(-1);
    return line ? ` It last said: ${line.slice(0, STDERR_LINE_CHARS)}` : "";
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.failure = error.message;
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
    void this.close().catch(() => {});
  }

  /** A shared client (see persistentComputerClient): the turn releases its own calls but the transport and the child stay
   * alive for the next turn. Returns true when the client was only detached, false when the child was (or is being) killed. */
  private release(): boolean {
    if (!this.persistent || this.closed) return false;
    for (const entry of this.pending.values()) {
      entry.cancel();
      entry.reject(new Error("MCP session closed"));
    }
    this.pending.clear();
    this.buffer = "";
    // The transport and its child survive: only this turn's in-flight calls are dropped. A later turn's call reuses it.
    return true;
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    if (this.release()) return Promise.resolve();
    return this.terminate();
  }

  /** Ends the transport for good, even a shared one whose owner is still live: used when the transport itself failed, so
   * a broken child is never reused by the next turn. */
  retire(): Promise<void> {
    this.persistent = false;
    return this.close();
  }

  private terminate(): Promise<void> {
    if (this.closing) return this.closing;
    const started = performance.now();
    const inFlight = [...this.pending.values()].some((entry) => entry.method === "tools/call");
    for (const entry of this.pending.values()) {
      entry.cancel();
      entry.reject(new Error("MCP session closed"));
    }
    this.closed = true;
    this.pending.clear();
    this.buffer = "";
    // Windows reaps the tree via taskkill /T, which can exceed shorter budgets on a loaded machine;
    // elsewhere the budget is the TERM grace before KILL, not a verdict race, so it stays short.
    this.closing = killCliTree(this.child, process.platform === "win32" ? 15_000 : 5_000).catch(() => false).then((stopped) => {
      this.cleanup = { elapsed: Math.round(performance.now() - started), stopped };
      if (stopped) return;
      if (!inFlight) {
        console.warn("chat-mcp: shutdown could not be confirmed within its budget; no call was in flight, so the turn outcome is unaffected");
        return;
      }
      throw new Error("MCP server shutdown could not be confirmed; execution outcome may be uncertain");
    });
    return this.closing;
  }

  private write(frame: unknown, callback?: (error?: Error | null) => void): void {
    if (this.closed || !this.child.stdin.writable || this.child.stdin.destroyed) throw new Error("MCP session closed");
    const encoded = JSON.stringify(frame) + "\n";
    if (Buffer.byteLength(encoded) > this.frameBytes) throw new Error("MCP request exceeds the frame limit");
    this.child.stdin.write(encoded, callback);
  }

  private onData(chunk: string): void {
    if (this.closed) return;
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (++this.frames > MAX_FRAMES) return this.fail(new Error("MCP session exceeded the response frame count limit"));
      if (Buffer.byteLength(line) > this.frameBytes) return this.fail(new Error("MCP response exceeds the frame limit"));
      if (!line.trim()) continue;
      let message: unknown;
      try { message = JSON.parse(line); }
      catch { return this.fail(new Error("MCP server returned invalid JSON")); }
      if (!object(message) || message.jsonrpc !== "2.0") return this.fail(new Error("MCP server returned an invalid RPC envelope"));
      if (typeof message.method === "string") {
        if (typeof message.id === "number" || typeof message.id === "string") {
          try { this.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Client method not supported" } }); }
          catch { return this.fail(new Error("MCP server input closed")); }
        }
        continue;
      }
      if (typeof message.id !== "number") return this.fail(new Error("MCP server returned an invalid response ID"));
      const entry = this.pending.get(message.id);
      if (!entry) continue;
      this.pending.delete(message.id);
      if ("error" in message) entry.reject(new McpRequestRefused(mcpRefusalText(entry.method, message.error)), true);
      else if (!("result" in message)) entry.reject(new Error("MCP response has no result"), true);
      else entry.resolve(message.result);
    }
    if (Buffer.byteLength(this.buffer) > this.frameBytes) this.fail(new Error("MCP response exceeds the frame limit"));
  }

  async call(method: string, params: unknown, signal: AbortSignal, timeout: number, keepOnRefusal = false, startupMs?: number): Promise<unknown> {
    const id = this.nextId++;
    const started = performance.now();
    const timedOut = startupMs === undefined ? REQUEST_TIMED_OUT : STARTUP_TIMED_OUT;
    let writeState = "not attempted";
    let matched = false;
    try {
      if (signal.aborted) throw aborted();
      if (this.closed) throw new Error(this.failure ?? "MCP session closed");
      if (timeout <= 0) throw new Error(timedOut);
      return await new Promise((resolve, reject) => {
        const finish = (error?: Error, value?: unknown) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          this.pending.delete(id);
          if (error) reject(error); else resolve(value);
        };
        const cancel = () => {
          // MCP cancellation excludes initialize, including when its wait times out or the transport closes.
          if (method === "initialize" || writeState === "failed" || writeState === "not attempted") return;
          try { this.write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "Cancelled" } }); }
          catch {}
        };
        const onAbort = () => { cancel(); finish(aborted()); };
        const timer = setTimeout(() => { cancel(); finish(new Error(timedOut)); }, timeout);
        timer.unref();
        signal.addEventListener("abort", onAbort, { once: true });
        this.pending.set(id, { method, cancel, resolve: (value) => finish(undefined, value), reject: (error, received = false) => {
          matched = received;
          finish(error);
        } });
        try {
          writeState = "pending";
          this.write({ jsonrpc: "2.0", id, method, params }, (error) => { writeState = error ? "failed" : "completed"; });
        } catch {
          writeState = "failed";
          finish(new Error("MCP request could not be sent"));
        }
      });
    } catch (error) {
      if (keepOnRefusal && error instanceof McpRequestRefused) throw error;
      const elapsed = Math.round(performance.now() - started);
      const atFailure = writeState;
      await this.retire().catch(() => {});
      if (startupMs === undefined || !(error instanceof Error)) throw error;
      // Where startup stopped is for the server log; the person and the model keep the short reason.
      const { elapsed: cleanupMs, stopped } = this.cleanup!;
      this.startupPhase = `${method} request ${id}, startup budget ${startupMs}ms, request budget ${timeout}ms, pipe write ${atFailure}, ` +
        `matching response ${matched ? "received" : "absent"}, request elapsed ${elapsed}ms, cleanup ${stopped ? "confirmed" : "unconfirmed"} in ${cleanupMs}ms`;
      throw error;
    }
  }

  initialize(signal: AbortSignal, startupMs: number, observer?: AppObserver): Promise<Record<string, unknown>> {
    if (!this.isPersistent || !this.localGate) return this.handshake(signal, startupMs, observer);
    return this.initialization ??= this.handshake(AbortSignal.timeout(startupMs), startupMs).catch(async (error: unknown) => {
      await this.retire().catch(() => {});
      throw error;
    });
  }

  private async handshake(signal: AbortSignal, startupMs: number, observer?: AppObserver): Promise<Record<string, unknown>> {
    const deadline = performance.now() + startupMs;
    const remaining = () => Math.max(0, Math.ceil(deadline - performance.now()));
    const handshake = { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "openmausbot-chat", version: "1" } };
    let initialized: unknown;
    if (observer?.mount.extension) {
      try { initialized = await this.call("initialize", withUiExtension(handshake), signal, remaining(), true, startupMs); }
      catch (error) {
        if (!(error instanceof McpRequestRefused)) throw error;
        initialized = await this.call("initialize", handshake, signal, remaining(), false, startupMs);
      }
    } else {
      initialized = await this.call("initialize", handshake, signal, remaining(), false, startupMs);
    }
    if (!object(initialized)) throw new Error("MCP initialization returned an invalid result");
    observer?.initialized(initialized);
    if (signal.aborted) throw aborted();
    this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
    return initialized;
  }

  async tools(signal: AbortSignal, include: (tool: unknown) => boolean = () => true, startupMs = STARTUP_MS, observer?: AppObserver): Promise<unknown[]> {
    const deadline = performance.now() + startupMs;
    const remaining = () => Math.max(0, Math.ceil(deadline - performance.now()));
    await this.initialize(signal, startupMs, observer);
    const tools: unknown[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await this.call("tools/list", cursor ? { cursor } : {}, signal, remaining(), false, startupMs);
      if (!object(result) || !Array.isArray(result.tools)) throw new Error("MCP tools/list returned an invalid result");
      observer?.listed(result);
      tools.push(...result.tools.filter((tool) => modelVisible(tool) && include(tool)));
      if (tools.length > SERVER_TOOLS_MAX) throw new Error(`MCP server offers more than ${SERVER_TOOLS_MAX} tools`);
      if (result.nextCursor === undefined) return tools;
      if (typeof result.nextCursor !== "string" || !result.nextCursor || cursors.has(result.nextCursor)) throw new Error("MCP tools/list returned an invalid pagination cursor");
      cursors.add(result.nextCursor);
      cursor = result.nextCursor;
    }
    throw new Error("MCP tools/list exceeded the pagination limit");
  }
}
