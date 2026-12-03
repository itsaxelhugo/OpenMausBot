export const MANAGED_WINDOW_TOOL = "managed_window";
export const MANAGED_WINDOW_PATH = "/api/internal/managed-window";

export const MANAGED_WINDOW_DEFINITION = {
  name: MANAGED_WINDOW_TOOL,
  description: "Operate your own disposable Layar Chrome window for the owner's local dummy fixture only. Open the owner's exact fixture URL. Show on lg or dell only when the owner asked to see it. Read the page or one element. Click or type dummy text into a simple #id selector. Hide when done showing and close when finished. Never use real accounts, credentials or transfers. If the pilot stops, report it and do not switch to desktop input.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["open", "show", "read", "click", "type", "hide", "close"] },
      url: { type: "string", maxLength: 512 },
      display: { type: "string", enum: ["lg", "dell"] },
      selector: { type: "string", maxLength: 81 },
      value: { type: "string", maxLength: 512 },
    },
    required: ["action"],
  },
};
