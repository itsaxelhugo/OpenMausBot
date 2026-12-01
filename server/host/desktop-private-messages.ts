import type { WireBot } from "../../shared/wire.ts";
import type { BrowserCleanupWireRequest } from "../browser-lifecycle-cleanup.ts";
import type { LoginHandoffResult } from "../login-handoff.ts";
import type { DesktopParent } from "../parent-port.ts";

export type DesktopPrivateMessage = BrowserCleanupWireRequest | LoginHandoffResult | {
  type: "openmausbot:browser-control";
  botId: string;
  held: true;
} | {
  type: "openmausbot:phone-secret-save";
  requestId: string;
  target: string;
  value: string;
} | {
  type: "approval-trusted-mode-result" | "approval-trusted-mode-commit-result";
  requestId: string;
  ok: boolean;
  bot?: WireBot;
  error?: string;
} | {
  type: "approval-trusted-mode-confirm-result";
  requestId: string;
  ok: boolean;
  error?: string;
} | {
  type: "approval-trusted-mode-activate-result" | "approval-trusted-mode-finalize-result";
  requestId: string;
  ok: boolean;
  error?: string;
};

export function createDesktopPrivateMessageSender(utilityParentPort: Pick<DesktopParent, "postMessage"> | undefined) {
  return function postDesktopPrivateMessage(message: DesktopPrivateMessage): boolean {
    if (!utilityParentPort) return false;
    try {
      utilityParentPort.postMessage(message);
      return true;
    } catch (error) {
      console.error(`[desktop-sync] could not send private parent message: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };
}
