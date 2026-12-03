import assert from "node:assert/strict";
import test from "node:test";
import { createManagedSplitPreview } from "./managed-split-preview.mjs";

const lg = { label: "LG HDR", bounds: { x: 1010, y: -1080, width: 1920, height: 1080 }, workArea: { x: 1010, y: -1055, width: 1920, height: 1055 } };
const dell = { label: "DELL", bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1020 } };
const tiles = Array.from({ length: 5 }, (_, i) => ({ label: `Bot ${i}`, image: "/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==" }));
const publish = (display, current = tiles) => ({ type: "openmausbot:split-preview", display, tiles: current });

test("opens non-focusable previews on validated monitors and closes them on removal or owner exit", async () => {
  let displays = [lg, dell];
  const windows = [];
  const preview = createManagedSplitPreview({
    screen: { getAllDisplays: () => displays },
    createWindow(options) {
      const win = {
        options, dead: false, shown: false, ignore: false, paints: [],
        webContents: { on() {}, setWindowOpenHandler() {}, executeJavaScript: async (code) => win.paints.push(code) },
        destroy: () => { win.dead = true; }, isDestroyed: () => win.dead, isVisible: () => win.shown,
        setBounds: (bounds) => { win.bounds = bounds; }, loadURL: async (source) => { win.source = source; },
        setIgnoreMouseEvents: (ignore) => { win.ignore = ignore; }, showInactive: () => { win.shown = true; },
      };
      windows.push(win);
      return win;
    },
  });
  const owner = {};
  assert.equal(preview.receive(owner, { type: "unrelated" }), false);
  assert.equal(preview.receive(owner, publish("xiaomi")), true);
  assert.equal(windows.length, 0);
  preview.receive(owner, publish("lg"));
  preview.receive(owner, publish("dell"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(windows.length, 2);
  assert.ok(windows.every((w) => w.shown && w.ignore && !w.options.focusable && w.paints.length === 1));
  assert.deepEqual(windows[0].bounds, lg.workArea);
  assert.match(decodeURIComponent(windows[0].source), /default-src 'none'/);
  assert.ok(windows[0].paints[0].includes("Bot 4"));

  displays = [{ ...lg, label: "Xiaomi" }, dell];
  preview.displaysChanged();
  assert.equal(windows[0].dead, true);
  assert.equal(windows[1].dead, false);
  preview.receive(owner, publish("dell", tiles.slice(1)));
  assert.equal(windows[1].dead, true);
  preview.receive(owner, publish("dell"));
  preview.detach(owner);
  assert.ok(windows.every((w) => w.dead));
});
