/**
 * Text-to-speech boundary.
 *
 * Implemented:  "silent" – deterministic placeholder WAV whose length is the
 *               estimated narration duration. Lets the editing plan and CapCut
 *               timeline be built before a real voice exists.
 * PENDING:      real voice providers (e.g. ElevenLabs, Azure, Google, a
 *               local model). A provider is not chosen yet; adding one means
 *               implementing `TtsProvider` and registering it below.
 */
import { writeFileAtomic } from "../../shared/utils/fs-json.ts";
import { PendingIntegrationError } from "../../shared/errors/index.ts";
import { silentWav } from "./wav.ts";

export interface TtsResult {
  durationSec: number;
  provider: string;
  placeholder: boolean;
}

export interface TtsProvider {
  readonly name: string;
  synthesize(text: string, outFile: string, opts: { language: string }): Promise<TtsResult>;
}

/** Spoken words per second used for duration estimates (Vietnamese narration, calm pace). */
export const WORDS_PER_SECOND = 2.6;

export function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

export function estimateNarrationSec(text: string, wordsPerSecond = WORDS_PER_SECOND): number {
  return Math.round((countWords(text) / wordsPerSecond) * 100) / 100;
}

export class SilentTtsProvider implements TtsProvider {
  readonly name = "silent";
  async synthesize(text: string, outFile: string): Promise<TtsResult> {
    const durationSec = Math.max(1, estimateNarrationSec(text));
    await writeFileAtomic(outFile, silentWav(durationSec));
    return { durationSec, provider: this.name, placeholder: true };
  }
}

export function createTtsProvider(name: string): TtsProvider {
  switch (name) {
    case "silent":
      return new SilentTtsProvider();
    default:
      return {
        name,
        synthesize() {
          throw new PendingIntegrationError(
            `TTS provider "${name}"`,
            "no real TTS provider is implemented yet. Use PHAMCA_TTS_PROVIDER=silent, or implement TtsProvider in services/tts/.",
          );
        },
      };
  }
}
