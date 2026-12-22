/**
 * Stock media search providers.
 *
 * PENDING INTEGRATIONS: Pexels and Pixabay. Both need an API key
 * (PEXELS_API_KEY / PIXABAY_API_KEY) and their license terms must be recorded
 * per asset. The interface below is the contract an implementation must meet;
 * until then the researcher uses the local inbox provider.
 */
import { PendingIntegrationError } from "../../shared/errors/index.ts";

export interface MediaCandidate {
  provider: "pexels" | "pixabay";
  kind: "video" | "image";
  sourceUrl: string;
  pageUrl: string;
  author: string | null;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  license: { name: string; url: string | null; attributionRequired: boolean; attribution: string | null };
}

export interface MediaSearchProvider {
  readonly name: string;
  search(query: { keywords: string[]; kind: "video" | "image" | "any"; orientation: "portrait"; limit: number }): Promise<MediaCandidate[]>;
  download(candidate: MediaCandidate, destFile: string): Promise<void>;
}

function pending(name: "pexels" | "pixabay"): MediaSearchProvider {
  const envKey = name === "pexels" ? "PEXELS_API_KEY" : "PIXABAY_API_KEY";
  const fail = (): never => {
    throw new PendingIntegrationError(
      `${name} media search`,
      `not implemented yet; requires ${envKey}. Use PHAMCA_MEDIA_PROVIDER=local and drop files into agent-02/inbox/<sceneId>/.`,
    );
  };
  return { name, search: async () => fail(), download: async () => fail() };
}

export function createSearchProvider(name: string): MediaSearchProvider | null {
  if (name === "local") return null;
  if (name === "pexels" || name === "pixabay") return pending(name);
  throw new PendingIntegrationError(`media provider "${name}"`, "unknown provider; use local, pexels or pixabay");
}
