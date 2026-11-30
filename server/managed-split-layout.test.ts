import { describe, expect, it } from "vitest";
import { pilotScreen, pilotWorkArea, splitFrames } from "./managed-split-layout.ts";

describe("splitFrames", () => {
  const workArea = { x: -1101, y: -801, w: 1101, h: 801 };
  const left = { x: -1101, y: -801, w: 550, h: 801 };
  const right = { x: -551, y: -801, w: 551, h: 801 };
  const topRight = { x: -551, y: -801, w: 551, h: 400 };
  const bottomRight = { x: -551, y: -401, w: 551, h: 401 };

  it("returns no frames for zero windows and the full work area for one", () => {
    expect(splitFrames(workArea, 0)).toEqual([]);
    expect(splitFrames(workArea, 1)).toEqual([workArea]);
  });

  it("covers an odd-sized work area with two columns", () => {
    expect(splitFrames(workArea, 2)).toEqual([left, right]);
  });

  it("stacks two frames to the right of a full-height frame", () => {
    expect(splitFrames(workArea, 3)).toEqual([left, topRight, bottomRight]);
  });

  it("covers the work area with a row-major grid", () => {
    expect(splitFrames(workArea, 4)).toEqual([
      { x: -1101, y: -801, w: 550, h: 400 }, topRight,
      { x: -1101, y: -401, w: 550, h: 401 }, bottomRight,
    ]);
  });

  it("keeps the column cut stable as the count changes and across repeated splits", () => {
    const grid = splitFrames(workArea, 4);
    const three = splitFrames(workArea, 3);
    expect(three[0]).toEqual(splitFrames(workArea, 2)[0]);
    expect(three.slice(1)).toEqual([grid[1], grid[3]]);
    expect(splitFrames({ ...workArea }, 4)).toEqual(grid);
  });

  it("requires every frame to be at least 500 by 300", () => {
    for (const [count, w, h] of [[1, 500, 300], [2, 1000, 300], [3, 1000, 600], [4, 1000, 600]]) {
      expect(splitFrames({ x: 0, y: 0, w, h }, count)).toHaveLength(count);
      expect(splitFrames({ x: 0, y: 0, w: w - 1, h }, count)).toEqual([]);
      expect(splitFrames({ x: 0, y: 0, w, h: h - 1 }, count)).toEqual([]);
    }
  });

  it("rejects invalid counts and non-integer or unrepresentable geometry", () => {
    for (const count of [-1, 1.5, 5, NaN, Infinity]) expect(splitFrames(workArea, count)).toEqual([]);
    for (const invalid of [{ x: 0.5 }, { y: NaN }, { w: Infinity }, { h: -1 }, { x: Number.MAX_SAFE_INTEGER }]) {
      expect(splitFrames({ ...workArea, ...invalid }, 2)).toEqual([]);
    }
  });
});

describe("pilotWorkArea", () => {
  const lg = { nama: "LG HDR", x: 1010, y: -1080, w: 1920, h: 1080 };
  const dell = { nama: "Dell U2414H", x: 0, y: 0, w: 1920, h: 1080 };
  const lgVisible = { ...lg, vx: 1031, vy: -1057, vw: 1899, vh: 1033 };
  const dellVisible = { ...dell, vx: 0, vy: 0, vw: 1920, vh: 1080 };

  it("uses the visible bounds of either prototype, including display and work area offsets", () => {
    const screens = [dellVisible, lgVisible];
    expect(pilotWorkArea(screens, "lg")).toEqual({ x: 1031, y: -1057, w: 1899, h: 1033 });
    expect(pilotWorkArea(screens, "dell")).toEqual({ x: 0, y: 0, w: 1920, h: 1080 });
  });

  it("refuses a mirror or partial overlap in either order", () => {
    const mirror = { ...lg, nama: "Other Display" };
    const overlap = { ...dell, y: -1 };
    expect(pilotWorkArea([lgVisible, mirror], "lg")).toBeNull();
    expect(pilotWorkArea([overlap, lgVisible], "lg")).toBeNull();
    expect(pilotScreen([lg, mirror], "lg")).toBeNull();
  });

  it("refuses Xiaomi and requires exact prototype geometry and a brand boundary", () => {
    for (const invalid of [{ nama: "Xiaomi" }, { nama: "LG Xiaomi" }, { nama: "LGHDR" }, { x: 1009 }, { h: 1079 }]) {
      expect(pilotWorkArea([{ ...lgVisible, ...invalid }], "lg")).toBeNull();
    }
    expect(pilotWorkArea([lgVisible], "dell")).toBeNull();
  });

  it("accepts a legacy screen without a work area for identity checks", () => {
    expect(pilotScreen([lg, dell], "lg")).toEqual({
      frame: { x: 1010, y: -1080, w: 1920, h: 1080 }, workArea: null,
    });
    expect(pilotWorkArea([lg, dell], "lg")).toBeNull();
  });

  it("refuses missing, malformed, empty or out-of-bounds visible rectangles", () => {
    for (const invalid of [
      { vh: undefined }, { vw: "1899" }, { vx: 1031.5 }, { vw: NaN }, { vh: Infinity },
      { vw: 0 }, { vh: -1 }, { vx: 1009 }, { vy: -1081 }, { vw: 1900 }, { vh: 1058 },
    ]) {
      expect(pilotWorkArea([{ ...lgVisible, ...invalid }], "lg")).toBeNull();
    }
    expect(pilotWorkArea(lgVisible, "lg")).toBeNull();
    expect(pilotWorkArea([], "lg")).toBeNull();
  });
});
