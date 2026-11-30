import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { redactSecretsInText } from "./redact.ts";

const unpadded = (text: string) => text === text.trim();
const label = z.string().regex(/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/).max(40).refine(unpadded);
const labels = z.record(z.string().regex(/^[A-Za-z0-9_-]{1,120}$/).refine(unpadded), label);
const selector = z.string().regex(/^#[A-Za-z][A-Za-z0-9_-]{0,79}$/).refine(unpadded);
const display = z.enum(["lg", "dell"]);
const value = z.string().min(1).max(512).refine((s) => !s.startsWith("--") && !/[\p{Cc}\p{Cf}]/u.test(s));
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("open"), url: z.string().max(512) }),
  z.strictObject({ action: z.literal("show"), display }),
  z.strictObject({ action: z.literal("read"), selector: selector.optional() }),
  z.strictObject({ action: z.literal("click"), selector }),
  z.strictObject({ action: z.literal("type"), selector, value }),
  z.strictObject({ action: z.literal("hide") }),
  z.strictObject({ action: z.literal("close") }),
]);
type Display = z.infer<typeof display>;
type Turn = { botId: string; threadId: string; generation: string };
type Reply = { status: number; body: { text: string } | { error: string } };
type Layar = {
  available(): boolean;
  run(args: string[]): Promise<unknown>;
  front(): Promise<string>;
  screen(display: Display): Promise<boolean>;
  canOpen?(label: string): boolean;
  visible?(label: string, slot: string): boolean;
};

type Lane = {
  turn: Turn;
  label: string;
  stopped: boolean;
  ended: boolean;
  needsClose: boolean;
  window?: string;
  front?: string;
  display?: Display;
  slot?: string;
  running?: Promise<Reply>;
  cleanup?: Promise<void>;
};

const ok = (text: string): Reply => ({ status: 200, body: { text } });
const refusal = (status: number, error: string): Reply => ({ status, body: { error } });
const stopped = () => refusal(409, "Managed window lane stopped. Check the pilot before sending a new turn.");
const record = (raw: unknown): Record<string, unknown> =>
  typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : {};

export function managedWindowConfig(env: NodeJS.ProcessEnv, platform = process.platform) {
  if (platform !== "darwin" || env.OMB_LAYAR_PILOT !== "1") return null;
  try {
    const byBot = labels.parse(JSON.parse(env.OMB_LAYAR_BOTS ?? ""));
    const names = Object.values(byBot);
    if (names.length !== 2 || new Set(names.map((name) => name.toLowerCase())).size !== names.length) return null;
    const raw = env.OMB_LAYAR_FIXTURE_URL ?? "";
    if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/[A-Za-z0-9/_-]+(?:\.[A-Za-z0-9_-]+)?$/.test(raw) || raw.length > 512) return null;
    const fixture = new URL(raw);
    if (fixture.href !== raw || fixture.port === "") return null;
    const install = env.OMB_LAYAR_INSTALL_DIR ?? join(homedir(), "MausBot-layar");
    return isAbsolute(install) ? { fixture: fixture.href, labels: new Map(Object.entries(byBot)), install } : null;
  } catch {
    return null;
  }
}

export function isPilotDisplay(raw: unknown, display: Display): boolean {
  const expected = display === "lg" ? { name: /^LG\b/i, x: 1010, y: -1080 } : { name: /^DELL\b/i, x: 0, y: 0 };
  if (!Array.isArray(raw)) return false;
  const overlapping = raw.map(record).filter(({ x, y, w, h }) =>
    typeof x === "number" && typeof y === "number" && typeof w === "number" && typeof h === "number" &&
    x < expected.x + 1920 && x + w > expected.x && y < expected.y + 1080 && y + h > expected.y);
  const screen = overlapping[0];
  return overlapping.length === 1 && typeof screen.nama === "string" && expected.name.test(screen.nama) &&
    !/xiaomi/i.test(screen.nama) && screen.x === expected.x && screen.y === expected.y && screen.w === 1920 && screen.h === 1080;
}

function localLayar(install: string): Layar {
  const executable = join(install, "layar.mjs");
  const windowHelper = join(install, "bin", "layarwin");
  const statusDir = join(dirname(install), "MausBot-status");
  const slots = join(statusDir, "slot.sh");
  const cursorDir = join(dirname(install), "MausBot-cursor");
  const cursor = join(cursorDir, "cursor.sh");
  const cursorState = (dir: string, name: string) => join(dir, "state", `${name}.cur`);
  const slotOwner = (dir: string, slot: string) => {
    const [screen, quadrant] = slot.split("-Q");
    try { return readFileSync(join(dir, "slots", `${screen}-${quadrant}.txt`), "utf8").trim(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  };
  let environment: NodeJS.ProcessEnv | undefined;
  const available = () => {
    try {
      accessSync(executable, constants.X_OK);
      accessSync(windowHelper, constants.X_OK);
      accessSync(slots, constants.R_OK);
      accessSync(cursor, constants.X_OK);
      accessSync(join(statusDir, "slots"), constants.R_OK);
      accessSync(join(cursorDir, "state"), constants.R_OK);
      return !existsSync(join(install, "OFF")) && !existsSync(join(cursorDir, "OFF"));
    } catch {
      return false;
    }
  };
  const pilotEnv = () => {
    if (environment) return environment;
    const parent = realpathSync(tmpdir());
    // Layar v2 interpolates its profile path in an internal pgrep command.
    if (!unpadded(parent) || !/^\/[A-Za-z0-9_/-]+$/.test(parent)) throw new Error("Unsafe Layar state parent");
    const home = mkdtempSync(join(parent, "omb-layar-"));
    mkdirSync(join(home, "MausBot-layar"));
    mkdirSync(join(home, "MausBot-status"));
    mkdirSync(join(home, "MausBot-cursor"));
    symlinkSync(dirname(windowHelper), join(home, "MausBot-layar", "bin"));
    symlinkSync(slots, join(home, "MausBot-status", "slot.sh"));
    symlinkSync(cursor, join(home, "MausBot-cursor", "cursor.sh"));
    symlinkSync(join(statusDir, "slots"), join(home, "MausBot-status", "slots"), "dir");
    symlinkSync(join(cursorDir, "state"), join(home, "MausBot-cursor", "state"), "dir");
    environment = {
      HOME: home, TMPDIR: home, LAYAR_ROOT: join(home, "pilot"), LAYAR_NO_BOARD: "1",
      PATH: [dirname(process.execPath), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    };
    return environment;
  };
  const run = (file: string, args: string[], timeout: number) => new Promise<string>((resolve, reject) => {
    execFile(file, args, { env: pilotEnv(), timeout, killSignal: "SIGKILL", maxBuffer: 32_768 }, (error, stdout) => {
      if (error && (error.code !== 1 || file !== executable)) reject(new Error("Layar command failed"));
      else resolve(stdout);
    });
  });
  return {
    available,
    canOpen: (name) => {
      try {
        if (existsSync(join(install, "state", `${name.toLowerCase()}.json`)) || existsSync(cursorState(cursorDir, name))) return false;
        return ["lg", "dell"].every((screen) => [1, 2, 3, 4].every((n) => slotOwner(statusDir, `${screen}-Q${n}`) !== name));
      } catch { return false; }
    },
    visible: (name, slot) => {
      try {
        const home = pilotEnv().HOME!;
        const [owner, shown] = readFileSync(cursorState(join(home, "MausBot-cursor"), name), "utf8").split("\t");
        return owner === name && shown === "1" && slotOwner(join(home, "MausBot-status"), slot) === name;
      } catch { return false; }
    },
    run: async (args) => JSON.parse(await run(executable, args, 35_000)),
    front: async () => {
      const pid = (await run(windowHelper, ["front"], 2_000)).trim();
      if (!/^[1-9]\d*$/.test(pid)) throw new Error("Frontmost application unavailable");
      return pid;
    },
    screen: async (target) => isPilotDisplay(JSON.parse(await run(windowHelper, ["screens"], 2_000)), target),
  };
}

export function createManagedWindows(config: ReturnType<typeof managedWindowConfig>, driver = config && localLayar(config.install)) {
  const lanes = new Map<string, Lane>();
  let placing: Promise<unknown> = Promise.resolve();
  const has = (botId: string, botName?: string) => {
    const name = config?.labels.get(botId);
    return Boolean(name && (botName === undefined || botName === name) && driver?.available());
  };
  const same = (lane: Lane, turn: Pick<Turn, "threadId" | "generation">) =>
    lane.turn.threadId === turn.threadId && lane.turn.generation === turn.generation;

  async function close(lane: Lane) {
    if (!lane.needsClose || !driver) return;
    const result = record(await driver.run(["close", lane.label]));
    if (result.ok !== true || result.bot !== lane.label || result.closed !== true) throw new Error("Layar close unconfirmed");
    lane.needsClose = false;
    lane.window = lane.front = lane.display = lane.slot = undefined;
  }

  function stop(lane: Lane, ended = false): Promise<void> {
    lane.stopped = true;
    lane.ended ||= ended;
    lane.cleanup ??= (async () => {
      await lane.running;
      try { await close(lane); } catch {
        console.warn("Managed window cleanup unconfirmed. The pilot lane is quarantined.");
      }
    })();
    return lane.cleanup.then(() => {
      if (lane.ended && !lane.needsClose && lanes.get(lane.turn.botId) === lane) lanes.delete(lane.turn.botId);
    });
  }

  async function call(turn: Turn, raw: unknown, allowed: () => boolean, signal: AbortSignal): Promise<Reply> {
    if (!config || !driver || !has(turn.botId) || !allowed() || signal.aborted) {
      const lane = lanes.get(turn.botId);
      if (lane && same(lane, turn)) void stop(lane);
      return refusal(403, "Managed windows require an opted-in Full Access turn from the local owner's app window on This Computer.");
    }
    const parsed = command.safeParse(raw);
    if (!parsed.success) return refusal(400, "Invalid managed window action or arguments.");
    const args = parsed.data;
    if (args.action === "open" && args.url !== config.fixture) return refusal(403, "Only the configured local fixture page can be opened.");
    let lane = lanes.get(turn.botId);
    if (lane && !same(lane, turn)) return refusal(409, "This bot already has a managed window turn or pending cleanup.");
    if (lane?.stopped) return stopped();
    if (lane?.running) return refusal(409, "This bot has a managed window action running.");
    if (!lane) {
      if (args.action !== "open") return refusal(409, "Open a managed window first.");
      lane = { turn, label: config.labels.get(turn.botId)!, stopped: false, ended: false, needsClose: false };
      lanes.set(turn.botId, lane);
    }
    const own = lane;
    if ((args.action === "open") === Boolean(own.window)) return refusal(409, own.window ? "A managed window is already open." : "Open a managed window first.");
    const interrupted = () => { void stop(own); };
    signal.addEventListener("abort", interrupted, { once: true });
    const active = () => !own.stopped && !signal.aborted && allowed() && driver.available();
    const requireActive = () => { if (!active()) throw new Error("Pilot authorization ended"); };
    const invoke = async (action: string, ...tail: string[]) => {
      requireActive();
      const result = record(await driver.run([action, own.label, ...tail]));
      requireActive();
      const full = action === "show" && result.ok === false && result.code === "slot_penuh";
      if ((!full && (result.ok !== true || result.fokus_tetap !== true)) || result.bot !== own.label || "insiden" in result ||
          "jendela_baru" in result || "window_baru" in result || "popup_ditahan" in result) throw new Error("Layar action unconfirmed");
      if (await driver.front() !== own.front) throw new Error("Layar focus changed");
      requireActive();
      return result;
    };
    const hide = async () => {
      const result = await invoke("hide");
      if (result.tersembunyi !== true || result.mode !== "background") throw new Error("Layar hide unconfirmed");
      own.display = own.slot = undefined;
    };
    const checkPage = (result: Record<string, unknown>) => {
      const context = record(result.konteks);
      if (context.pemilik !== own.label || context.window !== own.window || context.url !== config.fixture ||
          ("url" in result && result.url !== config.fixture)) throw new Error("Layar window or fixture changed");
    };
    own.running = (async (): Promise<Reply> => {
      try {
        if (args.action === "close") {
          await close(own);
          return active() ? ok("Managed window closed.") : stopped();
        }
        const front = await driver.front();
        requireActive();
        if (args.action === "open") {
          if (driver.canOpen?.(own.label) === false) return refusal(409, "This bot already has an active Layar name or slot.");
          own.front = front;
          own.needsClose = true;
          const result = await invoke("open", config.fixture, "OpenMausBot dummy fixture");
          if (result.mode !== "background" || typeof result.window !== "string" || result.window.length !== 8 || !/^[a-f0-9]{8}$/i.test(result.window)) throw new Error("Layar open unconfirmed");
          own.window = result.window;
          checkPage(await invoke("read"));
          return ok("Managed fixture window opened in the background.");
        }
        if (front !== own.front) throw new Error("Layar focus changed");
        const target = args.action === "show" ? args.display : own.display;
        if (target && args.action !== "hide" && !await driver.screen(target)) throw new Error("Layar display unavailable");
        if (own.slot && args.action !== "hide" && driver.visible?.(own.label, own.slot) === false) throw new Error("Layar slot changed");
        if (args.action === "hide") {
          await hide();
          return ok("Managed window hidden.");
        }
        if (args.action === "read") {
          const result = await invoke("read", ...(args.selector ? [args.selector] : []));
          checkPage(result);
          if (result.text === null) return ok("Fixture element not found.");
          if (typeof result.text !== "string") throw new Error("Layar read unconfirmed");
          const text = stripVTControlCharacters(result.text).replace(/[\p{Cc}\p{Cf}]/gu, (char) => char === "\n" || char === "\t" ? char : "");
          return ok(redactSecretsInText(text).slice(0, 2_000) || "Fixture text is empty.");
        }
        checkPage(await invoke("read"));
        if (args.action === "show") {
          // Layar's slot script lists files before writing its reservation. Place one window at a time.
          const place = placing.then(() => invoke("show", args.display));
          placing = place.catch(() => {});
          const result = await place;
          if (result.ok === false) {
            await hide();
            return refusal(409, "All slots on this display are occupied. The managed window remains usable in the background.");
          }
          if (result.mode !== "tampil" || typeof result.slot !== "string" || !new RegExp(`^${args.display}-Q[1-4]$`).test(result.slot) ||
              "peringatan" in result || !await driver.screen(args.display) || driver.visible?.(own.label, result.slot) === false) throw new Error("Layar visibility unconfirmed");
          if ("konteks" in result) checkPage(result);
          own.display = args.display;
          own.slot = result.slot;
          return ok(`Managed window visible on ${args.display.toUpperCase()}.`);
        }
        checkPage(await invoke(args.action, args.selector, ...(args.action === "type" ? [args.value] : [])));
        return ok(args.action === "click" ? "Fixture element clicked." : "Dummy text entered.");
      } catch {
        own.stopped = true;
        return stopped();
      }
    })();
    const reply = await own.running;
    delete own.running;
    signal.removeEventListener("abort", interrupted);
    if (own.stopped || !active()) { await stop(own); return stopped(); }
    return reply;
  }

  return {
    has, call,
    end(turn: Pick<Turn, "threadId" | "generation">) {
      for (const lane of lanes.values()) if (same(lane, turn)) void stop(lane, true);
    },
    hold(botId: string, turn?: Turn) {
      const lane = lanes.get(botId);
      if (lane && (!turn || same(lane, turn))) void stop(lane);
    },
    disconnect() { for (const lane of lanes.values()) void stop(lane); },
    async shutdown() { await Promise.all([...lanes.values()].map((lane) => stop(lane, true))); },
  };
}
