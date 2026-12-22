/**
 * AI integration boundary. Agents depend on the `AiClient` interface only, so
 * tests can inject a fake and no agent ever touches the SDK directly.
 */
import type { z } from "zod/v4";
import type { TokenUsage } from "../../schemas/common.schema.ts";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface StructuredRequest<S extends z.ZodType> {
  /** Stable system prompt (cached). Put volatile content in `user`, never here. */
  system: string;
  user: string;
  schema: S;
  maxTokens?: number;
  effort?: Effort;
}

export interface StructuredResponse<T> {
  data: T;
  usage: TokenUsage;
  model: string;
  stopReason: string | null;
}

export interface AiClient {
  generateStructured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>>;
}
