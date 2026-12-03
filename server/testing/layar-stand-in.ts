import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function installLayarStandIn(parent: string, fixtureUrl: string): string {
  const install = join(parent, "MausBot-layar");
  mkdirSync(join(install, "bin"), { recursive: true });
  mkdirSync(join(parent, "MausBot-status", "slots"), { recursive: true });
  mkdirSync(join(parent, "MausBot-cursor", "state"), { recursive: true });
  writeFileSync(join(install, "milik.mjs"), "export async function withLock(_file, task) { return task(); }");
  writeFileSync(join(parent, "MausBot-status", "slot.sh"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  writeFileSync(join(parent, "MausBot-cursor", "cursor.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(join(install, "bin", "layarwin"), `#!/bin/sh
case "$1" in
  front) echo 111;;
  screens) echo '[{"nama":"LG HDR","x":1010,"y":-1080,"w":1920,"h":1080,"vx":1010,"vy":-1055,"vw":1920,"vh":1055}]';;
  *) exit 1;;
esac
`, { mode: 0o700 });
  writeFileSync(join(install, "layar.mjs"), `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
const [action, bot, arg, value] = process.argv.slice(2);
const root = process.env.LAYAR_ROOT;
if (root !== join(process.env.HOME, "pilot") || !["Alpha", "BETA"].includes(bot) ||
    !existsSync(join(process.env.HOME, "MausBot-status", "slots")) ||
    !existsSync(join(process.env.HOME, "MausBot-cursor", "cursor.sh")) ||
    !existsSync(join(process.env.HOME, "MausBot-cursor", "state"))) process.exit(1);
mkdirSync(root, { recursive: true });
appendFileSync(join(root, "calls.jsonl"), JSON.stringify([action, bot, arg, value]) + "\\n");
const own = join(root, bot);
const quadrant = bot === "Alpha" ? 1 : 2;
const slotFile = join(process.env.HOME, "MausBot-status", "slots", "lg-" + quadrant + ".txt");
const cursorFile = join(process.env.HOME, "MausBot-cursor", "state", bot + ".cur");
const window = bot === "Alpha" ? "abcdef01" : "abcdef02";
const split = process.env.LAYAR_UJI_SLOT;
const url = ${JSON.stringify(fixtureUrl)};
const context = { pemilik: bot, window, url };
const out = (extra) => console.log(JSON.stringify({ ok: true, bot, fokus_tetap: true, ...extra }));
if (action === "open") {
  if (arg !== url || existsSync(own)) process.exit(1);
  writeFileSync(own, "");
  const deadline = Date.now() + 15000;
  while (!["Alpha", "BETA"].every((label) => existsSync(join(root, label)))) {
    if (Date.now() >= deadline) process.exit(1);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  out({ mode: "background", window });
} else if (!existsSync(own)) process.exit(1);
else if (action === "read") out({ url, text: bot + " dummy text", konteks: context, arahan: "never return native metadata" });
else if (action === "show") {
  let slot = "Q" + quadrant, frame;
  if (split) {
    const [which, ...values] = execFileSync("/bin/bash", [split, "claim", arg, bot], { encoding: "utf8" }).trim().split(" ");
    const [x, y, w, h] = values.map(Number);
    slot = which;
    frame = { x, y, w, h };
  } else writeFileSync(slotFile, bot, { flag: "wx" });
  writeFileSync(cursorFile, bot + "\\t1\\t1490\\t-810\\t0\\t0\\n");
  out({ mode: "tampil", slot: "lg-" + slot, frame, konteks: context });
}
else if (action === "click" || action === "type") out({ konteks: context });
else if (action === "hide") {
  if (split) rmSync(cursorFile, { force: true });
  out({ mode: "background", tersembunyi: true });
}
else if (action === "close") {
  rmSync(own);
  if (!split) rmSync(slotFile, { force: true });
  rmSync(cursorFile, { force: true });
  out({ closed: true });
}
else process.exit(1);
`, { mode: 0o700 });
  return install;
}
