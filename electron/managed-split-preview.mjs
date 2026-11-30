const html = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>OpenMausBot · Active bots</title>
<style>
:root{font:14px system-ui;color-scheme:light dark;color:light-dark(#1c211e,#eaf0ec);background:light-dark(#edf1ee,#18201b)}
*{box-sizing:border-box}body{margin:0;height:100vh;padding:12px;display:grid;grid-template-rows:auto 1fr;gap:9px;overflow:hidden}
h1{font-size:15px;font-weight:620;margin:0}main{display:grid;gap:8px;min-height:0;grid-auto-rows:minmax(0,1fr);grid-template-columns:repeat(var(--columns,3),minmax(0,1fr))}
article{display:flex;min-width:0;min-height:0;flex-direction:column;border:1px solid light-dark(#d0d9d1,#405046);background:light-dark(#fff,#27342b);border-radius:8px;overflow:hidden}
strong{padding:5px 8px;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}img{display:block;width:100%;min-height:0;flex:1;object-fit:contain;background:#161c17}
p{margin:auto;padding:4px 8px;color:light-dark(#45574b,#c3d1c8);font-size:12px}
</style><body><h1 id="title">Active bots</h1><main id="tiles" aria-label="Live previews"></main></body></html>`;

function paint(display, tiles) {
  document.getElementById("title").textContent = `${display.toUpperCase()} · ${tiles.length} active bots`;
  const grid = document.getElementById("tiles");
  grid.style.setProperty("--columns", String(Math.ceil(Math.sqrt(tiles.length * 1.35))));
  grid.replaceChildren(...tiles.map(({ label, image }) => {
    const card = document.createElement("article");
    const title = document.createElement("strong");
    title.textContent = label;
    if (image) {
      const preview = document.createElement("img");
      preview.alt = `Live preview of ${label}`;
      preview.src = `data:image/jpeg;base64,${image}`;
      card.append(title, preview);
    } else {
      const state = document.createElement("p");
      state.textContent = "Working · preview unavailable";
      card.append(title, state);
    }
    return card;
  }));
}

function workArea(screen, display) {
  const target = display === "lg" ? { label: /^LG\b/i, x: 1010, y: -1080 } : { label: /^DELL\b/i, x: 0, y: 0 };
  const overlaps = screen.getAllDisplays().filter(({ bounds: b }) =>
    b.x < target.x + 1920 && b.x + b.width > target.x && b.y < target.y + 1080 && b.y + b.height > target.y);
  const match = overlaps[0];
  if (overlaps.length !== 1 || !target.label.test(match.label) || /xiaomi/i.test(match.label) ||
      match.bounds.x !== target.x || match.bounds.y !== target.y || match.bounds.width !== 1920 || match.bounds.height !== 1080) return null;
  const { x, y, width, height } = match.workArea;
  return x >= target.x && y >= target.y && width > 0 && height > 0 &&
    x + width <= target.x + 1920 && y + height <= target.y + 1080 ? match.workArea : null;
}

export function createManagedSplitPreview({ createWindow, screen, app }) {
  const panels = new Map();
  const close = (display) => {
    const entry = panels.get(display);
    if (!entry) return;
    panels.delete(display);
    if (!entry.win.isDestroyed()) entry.win.destroy();
  };
  const displaysChanged = () => {
    for (const [display, { win }] of panels) {
      const bounds = workArea(screen, display);
      if (!bounds || win.isDestroyed()) close(display);
      else win.setBounds(bounds);
    }
  };
  if (app) void app.whenReady().then(() => { screen.on("display-removed", displaysChanged); screen.on("display-metrics-changed", displaysChanged); });

  return {
    receive(owner, message) {
      if (message?.type !== "openmausbot:split-preview") return false;
      const { display, tiles } = message;
      if (display !== "lg" && display !== "dell") return true;
      const bounds = workArea(screen, display);
      if (!bounds || !Array.isArray(tiles) || tiles.length < 5 || tiles.length > 24 || tiles.some((tile) =>
        !tile || typeof tile.label !== "string" || !/^[A-Za-z0-9]+(?:[ -][A-Za-z0-9]+)*$/.test(tile.label) || tile.label.length > 40 ||
        (tile.image !== undefined && (typeof tile.image !== "string" || tile.image.length > 86_000 || !/^\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(tile.image))))) {
        close(display);
        return true;
      }
      let entry = panels.get(display);
      if (entry && (entry.owner !== owner || entry.win.isDestroyed())) { close(display); entry = undefined; }
      if (!entry) {
        const win = createWindow({ ...bounds, frame: false, show: false, focusable: false, skipTaskbar: true, movable: false, resizable: false,
          fullscreenable: false, webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, devTools: false } });
        win.setIgnoreMouseEvents(true);
        win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
        win.webContents.on("will-navigate", (event) => event.preventDefault());
        const ready = win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
        entry = { owner, win, ready, revision: 0 };
        panels.set(display, entry);
      }
      const { win, ready } = entry;
      const revision = ++entry.revision;
      const current = () => panels.get(display) === entry && !win.isDestroyed();
      win.setBounds(bounds);
      void ready.then(async () => {
        if (!current() || revision !== entry.revision) return;
        await win.webContents.executeJavaScript(`(${paint})(${JSON.stringify(display)},${JSON.stringify(tiles)})`);
        if (current() && !win.isVisible()) win.showInactive();
      }).catch(() => { if (current()) close(display); });
      return true;
    },
    displaysChanged,
    detach(owner) { for (const [display, entry] of panels) if (entry.owner === owner) close(display); },
  };
}
