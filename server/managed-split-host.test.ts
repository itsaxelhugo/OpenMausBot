import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createSplitHost } from "./managed-split-host.ts";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0ZkAAAAASUVORK5CYII=";

it.runIf(process.platform === "darwin")("reserves legacy slots, supplies private frames and deletes disposable thumbnail files", async () => {
  const parent = mkdtempSync(join(tmpdir(), "omb-split-host-"));
  const install = join(parent, "install"), slots = join(parent, "slots"), home = join(parent, "private");
  for (const dir of [install, slots, home]) mkdirSync(dir);
  writeFileSync(join(install, "milik.mjs"), "export async function withLock(_file, task) { return task(); }");
  const frame = { x: 1010, y: -1055, w: 960, h: 1055 };
  const run = async (args: string[]) => {
    expect(args.slice(0, 2)).toEqual(["shot", "Bot A"]);
    expect(args[3]).toBe("--tab=abcdef01");
    writeFileSync(args[2], Buffer.from(png, "base64"));
    return { ok: true, window: "abcdef01" };
  };
  const host = createSplitHost({ install, slots, privateHome: () => home, workArea: async () => frame, run });
  const held = join(slots, "lg-1.txt");
  try {
    writeFileSync(held, "Existing bot");
    expect(await host.reserve("lg")).toBe(false);
    expect(readdirSync(slots)).toEqual(["lg-1.txt"]);
    expect(readFileSync(held, "utf8")).toBe("Existing bot");
    rmSync(held);
    expect(await host.reserve("lg")).toBe(true);
    expect(host.owns("lg")).toBe(true);
    expect(await host.reserve("dell")).toBe(true);
    await host.frame("Bot A", "lg", 2, frame);
    const script = await host.slotScript();
    expect(execFileSync("/bin/bash", [script, "claim", "lg", "Bot A"], { env: { HOME: home }, encoding: "utf8" }).trim()).toBe("Q2 1010 -1055 960 1055");
    const jpg = await host.capture("Bot A", "abcdef01", (result) => expect(result).toEqual({ ok: true, window: "abcdef01" }));
    expect(jpg).toMatch(/^\/9j\//);
    expect(readdirSync(join(home, "split-capture"))).toEqual([]);
    await expect(host.capture("Bot A", "abcdef01", () => { throw new Error("Invalid ownership"); })).rejects.toThrow("Invalid ownership");
    expect(readdirSync(join(home, "split-capture"))).toEqual([]);
    await host.release("lg");
    expect(host.owns("lg")).toBe(false);
    expect(host.owns("dell")).toBe(true);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
