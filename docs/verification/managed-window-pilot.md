# Managed Chrome windows on one Mac

The opt-in macOS pilot gives bots separate disposable Chrome windows on LG or Dell. It uses Layar v2's per-window browser commands. Native This Computer input still uses the shared `computer:host` lock.

## Activate in a disposable development fixture

1. Use a disposable desktop-owned OpenMausBot workspace with two fake-engine bots and its own data and app profile. Set each bot or conversation to **This Computer** and **Full Access**. Keep the browser tool group enabled. The desktop must supply its usual private ownership and This Computer grants.
2. Serve a static dummy page at an exact HTTP URL on `127.0.0.1` with an explicit port. Use simple element IDs such as `#dummy`. The page must stay on that URL, with no redirects, popups, forms that submit data, external resources, accounts, or credentials. Keep Xiaomi out of mirrored displays and use an otherwise clear test display.
3. Supply the following variables to the disposable desktop process before it starts its server. Replace the two keys with the actual canonical bot IDs. The values are their exact, case-sensitive bot names in OpenMausBot and become their Layar labels. They must be distinct even when compared without case. Labels may use ASCII letters and digits separated by single hyphens.

   ```sh
   export OMB_LAYAR_PILOT=1
   export OMB_LAYAR_BOTS='{"first-bot-id":"Pilot-Alpha","second-bot-id":"Pilot-Beta"}'
   export OMB_LAYAR_FIXTURE_URL='http://127.0.0.1:30301/dummy.html'
   export OMB_LAYAR_INSTALL_DIR="$HOME/MausBot-layar"
   ```

   The install directory defaults to `~/MausBot-layar`. It must have the existing Layar v2 `layar.mjs` and `bin/layarwin`, with the sibling `MausBot-status` and running `MausBot-cursor` installations. The pilot uses separate Chrome profiles and window records under its temporary directory. It shares the existing slot reservations and labeled cursor overlay. Use test bot names that currently have no Layar window, cursor, or reservation.

4. From the local desktop window, send a fresh request to each bot to open the configured fixture, show it on the same display, and click or type a different dummy value. Verify both windows are visible at once, each shows its own value, and the foreground app stays where it was. Verify the windows close when the turns end or when the person takes control. Ask each bot to use `managed_window` explicitly.

The pilot is off by default because it depends on a separately installed native helper and the Mac's known display layout. It accepts LG and Dell at Layar's expected non-mirrored positions. If the chosen display is full, the bot can continue in the background. A focus loss reported during a call, or detected on the next call, stops the affected lane and requests cleanup. A whole-desktop claim stops all pilot lanes. An unconfirmed close quarantines that bot's pilot lane for the rest of the server run. If that happens, inspect the disposable environment before running the pilot again. Removing `OMB_LAYAR_PILOT` disables it on the next server start. Layar's existing `OFF` marker blocks further pilot actions on the current run.

## Adaptive split screen

In the disposable desktop fixture, add `OMB_LAYAR_SPLIT=1`. Register up to 24 test bots in `OMB_LAYAR_BOTS`, using records such as `{"first-bot-id":{"label":"Pilot Alpha","display":"lg"},"second-bot-id":{"label":"Pilot Beta","display":"dell"}}`. An assigned bot appears when it opens the configured page. A bare label leaves monitor selection to `show`. `hide`, `close`, and the end of a turn remove the bot from the view.

- Each monitor uses its own available work area. One window fills it, two split into columns, three use one tall window and two stacked windows, and four use a 2 × 2 grid.
- Five or more active windows on one monitor switch to a passive grid of refreshed thumbnails. Bots continue acting in their own background windows. The preview uses only the exact disposable fixture pages and removes temporary image files after conversion.
- The split view reserves an entire empty monitor through Layar v2's shared slot reservation. If a slot is already occupied or the display is unplugged, bots keep working in the background. With the test display connected again and free, the view returns. Xiaomi does not receive Chrome windows or preview panels.
- On the Mac, test 1 → 2 → 4 → 5 → 4 active bots on LG while one bot remains on Dell. Check that thumbnail images change when each background bot types, no window overlaps or covers Xiaomi, the same windows stay open during layout changes, and the frontmost app and pointer stay in place. Disconnect LG, check that its bots can still type, and reconnect it. End the turns and confirm both displays release their slots and the previews close.

## Automated verification

```sh
pnpm exec vitest run server/managed-split-{layout,watch,host}.test.ts server/managed-window.test.ts server/managed-window.e2e.test.ts server/host-lazy-claim.e2e.test.ts server/turn-resources.test.ts
node --test electron/managed-split-preview.node-test.mjs
```

The macOS fixture uses the standard verification launcher, a scripted engine, and a Layar stand-in. Its two open calls wait for each other and each window stays open until the test releases both turns. It exercises the real authenticated tool route without opening Chrome or accessing a desktop. Physical visibility and focus on the Mac require the separate disposable check above.
