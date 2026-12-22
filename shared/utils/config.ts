/**
 * Runtime configuration from environment variables, validated once.
 */
import path from "node:path";
import { z } from "zod";
import { ConfigError } from "../errors/index.ts";
import { formatZodIssues } from "./zod-format.ts";

const ConfigSchema = z.object({
  mode: z.enum(["live", "stub"]).default("live"),
  projectsDir: z.string().default("projects"),
  model: z.string().default("claude-opus-5-5"),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  ttsProvider: z.string().default("silent"),
  mediaProvider: z.string().default("local"),
  hammerspoon: z.object({
    host: z.literal("127.0.0.1").default("127.0.0.1"),
    port: z.coerce.number().int().min(1024).max(65535).default(8787),
    token: z.string().default(""),
    timeoutMs: z.coerce.number().int().positive().default(15_000),
  }),
});

export type AppConfig = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): AppConfig {
  const parsed = ConfigSchema.safeParse({
    mode: env.PHAMCA_MODE || undefined,
    projectsDir: env.PHAMCA_PROJECTS_DIR || undefined,
    model: env.PHAMCA_MODEL || undefined,
    effort: env.PHAMCA_EFFORT || undefined,
    ttsProvider: env.PHAMCA_TTS_PROVIDER || undefined,
    mediaProvider: env.PHAMCA_MEDIA_PROVIDER || undefined,
    hammerspoon: {
      port: env.PHAMCA_HS_PORT || undefined,
      token: env.PHAMCA_HS_TOKEN || undefined,
      timeoutMs: env.PHAMCA_HS_TIMEOUT_MS || undefined,
    },
  });
  if (!parsed.success) {
    throw new ConfigError(`Invalid configuration:\n  ${formatZodIssues(parsed.error).join("\n  ")}`);
  }
  return { ...parsed.data, projectsDir: path.resolve(cwd, parsed.data.projectsDir) };
}
