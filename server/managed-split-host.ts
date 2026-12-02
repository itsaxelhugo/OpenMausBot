import { execFile } from "node:child_process";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import type { SplitFrame } from "./managed-split-layout.ts";

export type SplitDisplay = "lg" | "dell";
export type PreviewTile = { label: string; image?: string };
export type PreviewUpdate = { display: SplitDisplay; tiles: PreviewTile[] };
export type SplitHost = {
  workArea(display: SplitDisplay): Promise<SplitFrame | null>;
  reserve(display: SplitDisplay): Promise<boolean>;
  owns(display: SplitDisplay): boolean;
  release(display: SplitDisplay): Promise<void>;
  frame(label: string, display: SplitDisplay, quadrant: number, frame: SplitFrame): Promise<void>;
  capture(label: string, window: string, validate: (result: unknown) => void): Promise<string | undefined>;
};

type HostOptions = {
  install: string;
  slots: string;
  workArea: SplitHost["workArea"];
  privateHome(): string;
  run(args: string[]): Promise<unknown>;
};

const quadrants = [1, 2, 3, 4];
const slotScript = `#!/bin/bash
case "$1" in
  claim) /bin/cat "$HOME/split-frames/$2/$3";;
  release) echo OK;;
  *) exit 1;;
esac
`;

export function createSplitHost(options: HostOptions): SplitHost & { slotScript(): Promise<string> } {
  const { install, slots, workArea, privateHome, run } = options;
  const owner = `OpenMausBot-Split-${process.pid}-${randomUUID()}`;
  const files = (display: SplitDisplay) => quadrants.map((n) => join(slots, `${display}-${n}.txt`));
  const owns = (display: SplitDisplay) => files(display).every((file) => {
    try { return readFileSync(file, "utf8") === owner; } catch { return false; }
  });
  // This is the same reservation lock used by the installed Layar v2 show command.
  const locked = async (action: () => Promise<boolean | void>) => {
    const { withLock } = await import(pathToFileURL(join(install, "milik.mjs")).href) as {
      withLock(file: string, action: () => Promise<boolean | void>): Promise<boolean | void>;
    };
    return withLock(join(install, "state", "slot-klaim"), action);
  };
  const clear = async (paths: string[]) => {
    for (const file of paths) {
      if (existsSync(file) && await readFile(file, "utf8") === owner) await rm(file);
    }
  };
  let script: Promise<string> | undefined;
  const refreshed = new Map<SplitDisplay, number>();

  return {
    workArea, owns,
    slotScript() {
      return script ??= (async () => {
        const file = join(privateHome(), "split-slots.sh");
        await writeFile(file, slotScript, { mode: 0o700, flag: "wx" });
        return file;
      })();
    },
    async reserve(display) {
      return (await locked(async () => {
        const paths = files(display);
        if (owns(display)) {
          const now = Date.now();
          if (now - (refreshed.get(display) ?? 0) > 60_000) {
            await Promise.all(paths.map((file) => utimes(file, now / 1000, now / 1000)));
            refreshed.set(display, now);
          }
          return true;
        }
        await clear(paths);
        if (paths.some(existsSync)) return false;
        try {
          for (const file of paths) await writeFile(file, owner, { flag: "wx", mode: 0o600 });
          refreshed.set(display, Date.now());
          return true;
        } catch (error) {
          await clear(paths);
          if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
          throw error;
        }
      })) === true;
    },
    async release(display) { await locked(() => clear(files(display))); },
    async frame(label, display, quadrant, { x, y, w, h }) {
      const dir = join(privateHome(), "split-frames", display);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(join(dir, label), `Q${quadrant} ${x} ${y} ${w} ${h}\n`, { mode: 0o600 });
    },
    async capture(label, window, validate) {
      const dir = join(privateHome(), "split-capture");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const png = join(dir, `${label}.png`);
      const jpg = join(dir, `${label}.jpg`);
      try {
        validate(await run(["shot", label, png, `--tab=${window}`]));
        if ((await stat(png)).size > 8_000_000) return;
        await new Promise<void>((resolve, reject) => {
          execFile("/usr/bin/sips", ["-Z", "320", "-s", "format", "jpeg", "-s", "formatOptions", "60", png, "--out", jpg], { timeout: 3_000, windowsHide: true }, (error) => error ? reject(error) : resolve());
        });
        const data = await readFile(jpg);
        if (data.length <= 64_000 && data[0] === 0xff && data[1] === 0xd8) return data.toString("base64");
      } finally {
        await Promise.all([rm(png, { force: true }), rm(jpg, { force: true })]);
      }
    },
  };
}
