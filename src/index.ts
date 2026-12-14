import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerDynamicModelsExtension } from "./adapters/index.js";

export default function piDynamicModelsExtension(pi: ExtensionAPI): void {
  registerDynamicModelsExtension({
    registerProvider: (provider) => {
      pi.registerProvider(provider);
    },
    unregisterProvider: (providerName) => {
      pi.unregisterProvider(providerName);
    },
    registerCommand: (name, options) => {
      pi.registerCommand(name, options);
    },
    onShutdown: (handler) => {
      pi.on("session_shutdown", () => {
        handler();
      });
    },
    onLifecycleEvent: (event, handler) => {
      if (event === "session_start") {
        pi.on("session_start", (_ev, ctx) => {
          handler(ctx);
        });
      } else if (event === "model_select") {
        pi.on("model_select", (_ev, ctx) => {
          handler(ctx);
        });
      } else {
        pi.on("before_agent_start", (_ev, ctx) => {
          handler(ctx);
        });
      }
    },
  });
}
