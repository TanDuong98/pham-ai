import { z } from "zod";
import { PROJECT_ID_PATTERN, SCENE_ID_PATTERN, STAGE_IDS } from "../shared/constants/index.ts";

export const SCHEMA_VERSION = 1 as const;
export const SchemaVersion = z.literal(SCHEMA_VERSION);

export const IsoDateTime = z.iso.datetime();
export const ProjectId = z.string().regex(PROJECT_ID_PATTERN, "lowercase letters, digits, _ or -, 3-64 chars");
export const SceneId = z.string().regex(SCENE_ID_PATTERN, "expected scene_NN");
export const StageIdSchema = z.enum(STAGE_IDS);
export const StableId = z.string().regex(/^[a-z][a-z0-9_]*$/, "expected lowercase snake_case id");

/** Project-relative POSIX path. Absolute paths and `..` segments are rejected. */
export const RelativePath = z
  .string()
  .min(1)
  .refine((p) => !p.startsWith("/") && !/^[A-Za-z]:/.test(p), "must be relative to the project folder")
  .refine((p) => !p.split("/").includes(".."), "must not contain '..'")
  .refine((p) => !p.includes("\\"), "use forward slashes");

export const Seconds = z.number().finite().nonnegative();
export const PositiveSeconds = z.number().finite().positive();

export const TokenUsageSchema = z.object({
  requests: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadInputTokens: z.number().int().nonnegative(),
  cacheCreationInputTokens: z.number().int().nonnegative(),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const EMPTY_TOKEN_USAGE: TokenUsage = Object.freeze({
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
});

export function addTokenUsage(a: TokenUsage, b: TokenUsage | null | undefined): TokenUsage {
  if (!b) return { ...a };
  return {
    requests: a.requests + b.requests,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadInputTokens: a.cacheReadInputTokens + b.cacheReadInputTokens,
    cacheCreationInputTokens: a.cacheCreationInputTokens + b.cacheCreationInputTokens,
  };
}

/** Report duplicate values of `key` as Zod issues. */
export function checkUnique<T>(
  items: readonly T[],
  key: (item: T) => string,
  ctx: z.RefinementCtx,
  pathPrefix: (string | number)[],
  label: string,
): void {
  const seen = new Map<string, number>();
  items.forEach((item, index) => {
    const k = key(item);
    const first = seen.get(k);
    if (first !== undefined) {
      ctx.addIssue({ code: "custom", path: [...pathPrefix, index], message: `duplicate ${label} "${k}" (first at index ${first})` });
    } else {
      seen.set(k, index);
    }
  });
}
