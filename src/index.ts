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
    on: (event, handler) => {
      pi.on(event, handler);
    },
  });
}
