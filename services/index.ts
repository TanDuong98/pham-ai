/**
 * Service container passed to agents. Each service is created lazily so a
 * stage only needs the credentials/permissions of what it actually uses.
 */
import type { AppConfig } from "../shared/utils/config.ts";
import type { AiClient } from "./ai/ai-client.ts";
import { ClaudeAiClient } from "./ai/claude-client.ts";
import { HammerspoonClient, type AutomationClient } from "./automation/hammerspoon-client.ts";
import { createSearchProvider, type MediaSearchProvider } from "./media/providers.ts";
import { createTtsProvider, type TtsProvider } from "./tts/tts-provider.ts";

export interface Services {
  ai(): AiClient;
  tts(): TtsProvider;
  /** Remote stock-media provider, or null when using the local inbox. */
  mediaSearch(): MediaSearchProvider | null;
  automation(): AutomationClient;
}

export function createServices(config: AppConfig, overrides: Partial<Services> = {}): Services {
  let ai: AiClient | undefined;
  let automation: AutomationClient | undefined;
  return {
    ai: overrides.ai ?? (() => (ai ??= new ClaudeAiClient({ model: config.model, effort: config.effort }))),
    tts: overrides.tts ?? (() => createTtsProvider(config.ttsProvider)),
    mediaSearch: overrides.mediaSearch ?? (() => createSearchProvider(config.mediaProvider)),
    automation:
      overrides.automation ??
      (() =>
        (automation ??= new HammerspoonClient({
          host: config.hammerspoon.host,
          port: config.hammerspoon.port,
          token: config.hammerspoon.token,
          timeoutMs: config.hammerspoon.timeoutMs,
        }))),
  };
}
