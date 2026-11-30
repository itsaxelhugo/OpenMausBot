export type SplitFrame = { x: number; y: number; w: number; h: number };

type Display = "lg" | "dell";
type PilotScreen = { frame: SplitFrame; workArea: SplitFrame | null };

const pilotDisplays = {
  lg: { name: /^LG\b/i, x: 1010, y: -1080 },
  dell: { name: /^DELL\b/i, x: 0, y: 0 },
};

function isSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

function isFrame(raw: unknown): raw is SplitFrame {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const { x, y, w, h } = raw as Record<string, unknown>;
  return isSafeInteger(x) && isSafeInteger(y) && isSafeInteger(w) && isSafeInteger(h) &&
    w > 0 && h > 0 && isSafeInteger(x + w) && isSafeInteger(y + h);
}

export function splitFrames(workArea: SplitFrame, count: number): SplitFrame[] {
  if (!Number.isInteger(count) || count < 1 || count > 4 || !isFrame(workArea)) return [];

  const { x, y, w, h } = workArea;
  const leftWidth = count === 1 ? w : Math.floor(w / 2);
  const topHeight = count < 3 ? h : Math.floor(h / 2);
  if (leftWidth < 500 || topHeight < 300) return [];
  if (count === 1) return [{ x, y, w, h }];

  const left = { x, y, w: leftWidth, h };
  const right = { x: x + leftWidth, y, w: w - leftWidth, h };
  if (count === 2) return [left, right];

  const bottomY = y + topHeight;
  const bottomHeight = h - topHeight;
  const topRight = { ...right, h: topHeight };
  const bottomRight = { ...right, y: bottomY, h: bottomHeight };
  if (count === 3) return [left, topRight, bottomRight];
  return [{ ...left, h: topHeight }, topRight, { ...left, y: bottomY, h: bottomHeight }, bottomRight];
}

function overlaps(a: SplitFrame, b: SplitFrame): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function contains(outer: SplitFrame, inner: SplitFrame): boolean {
  return outer.x <= inner.x && outer.y <= inner.y &&
    inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
}

export function pilotScreen(raw: unknown, display: Display): PilotScreen | null {
  if (!Array.isArray(raw) || (display !== "lg" && display !== "dell")) return null;
  const { name, x, y } = pilotDisplays[display];
  const frame = { x, y, w: 1920, h: 1080 };
  let screen: PilotScreen | null = null;

  for (const entry of raw) {
    if (!isFrame(entry)) return null;
    if (!overlaps(frame, entry)) continue;

    const { nama, vx, vy, vw, vh } = entry as SplitFrame & Record<string, unknown>;
    if (screen || typeof nama !== "string" || !name.test(nama) || /xiaomi/i.test(nama) ||
        entry.x !== x || entry.y !== y || entry.w !== frame.w || entry.h !== frame.h) return null;

    const visible = { x: vx, y: vy, w: vw, h: vh };
    screen = { frame, workArea: isFrame(visible) && contains(frame, visible) ? visible : null };
  }

  return screen;
}

export function pilotWorkArea(raw: unknown, display: Display): SplitFrame | null {
  return pilotScreen(raw, display)?.workArea ?? null;
}
