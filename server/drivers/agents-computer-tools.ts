import { MANAGED_WINDOW_PATH } from "../managed-window-tool.ts";
import type { ToolCallResult } from "./agents-call.ts";
import type { HarnessClient, Json } from "./agents-client.ts";

export async function callVmExecTool(args: Json, apiResponse: HarnessClient["apiResponse"]): Promise<ToolCallResult> {
  const { ok, body } = await apiResponse("/api/internal/vm-exec", {
    method: "POST",
    body: JSON.stringify({ command: args.command, ...(typeof args.timeout_seconds === "number" ? { timeout_seconds: args.timeout_seconds } : {}) }),
  });
  if (!ok) return { text: String(body.error ?? "Could not run that command."), isError: true };
  const exitCode = Number(body.exitCode ?? 0);
  const stdout = String(body.stdout ?? "");
  const stderr = String(body.stderr ?? "");
  const lines = [body.timedOut ? "The command was stopped: it ran past its time limit." : `exit code ${exitCode}`];
  if (stdout) lines.push("--- stdout ---", stdout.replace(/\s+$/, ""));
  if (stderr) lines.push("--- stderr ---", stderr.replace(/\s+$/, ""));
  if (!stdout && !stderr && !body.timedOut) lines.push("(no output)");
  if (typeof body.note === "string" && body.note) lines.push("--- note ---", body.note);
  return { text: lines.join("\n"), ...(exitCode !== 0 || body.timedOut ? { isError: true } : {}) };
}

export async function callManagedWindowTool(args: Json, apiResponse: HarnessClient["apiResponse"]): Promise<ToolCallResult> {
  const supplied = { ...args };
  for (const key of ["url", "display", "selector", "value"]) {
    if (supplied[key] === null) delete supplied[key];
  }
  const r = await apiResponse(MANAGED_WINDOW_PATH, { method: "POST", body: JSON.stringify(supplied) });
  if (!r.ok) return { text: String(r.body.error ?? "Managed window request failed."), isError: true };
  return { text: String(r.body.text ?? "") };
}
