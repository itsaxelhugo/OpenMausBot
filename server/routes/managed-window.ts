import type { ServerResponse } from "node:http";
import { MANAGED_WINDOW_PATH } from "../managed-window-tool.ts";
import type { createManagedWindows } from "../managed-window.ts";
import { PASS, type RouteContext } from "./pass.ts";

type WindowCall = ReturnType<typeof createManagedWindows>["call"];
type ManagedWindowCapability = Parameters<WindowCall>[0] & {
  managedWindow?: true;
  depth: number;
  roomHandoffId?: string;
};

type ManagedWindowRouteDeps<Capability extends ManagedWindowCapability> = {
  call: WindowCall;
  allowed(turn: Capability): boolean;
  active(turn: Capability): boolean;
  turnCallSignals: { signal(turn: Capability, res: ServerResponse): AbortSignal };
};

type ManagedWindowContext<Capability> = Pick<RouteContext, "method" | "path" | "res" | "json"> & {
  turn: Capability;
  readBody(): Promise<unknown>;
};

export function createManagedWindowRoutes<Capability extends ManagedWindowCapability>(deps: ManagedWindowRouteDeps<Capability>) {
  return async (ctx: ManagedWindowContext<Capability>): Promise<typeof PASS | void> => {
    if (ctx.method !== "POST" || ctx.path !== MANAGED_WINDOW_PATH) return PASS;
    const { turn, res } = ctx;
    const allowed = () => turn.managedWindow === true && turn.depth === 0 && !turn.roomHandoffId &&
      deps.active(turn) && deps.allowed(turn);
    const body = await ctx.readBody();
    const result = await deps.call(turn, body, allowed, deps.turnCallSignals.signal(turn, res));
    return ctx.json(res, result.status, result.body);
  };
}
