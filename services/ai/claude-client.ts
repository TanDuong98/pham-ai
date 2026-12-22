/**
 * Claude implementation of AiClient.
 *
 * - One structured-output call per generation (`beta.messages.parse` +
 *   `betaZodOutputFormat`): the SDK validates the reply against the Zod schema,
 *   so we never hand-parse JSON.
 * - System prompt carries `cache_control` so repeated runs (regenerate/revise)
 *   reuse the cached prefix.
 * - Server-side refusal fallback is enabled ("default" routing).
 * - Thinking is adaptive by default on Claude Opus 5.5; `effort` is the cost
 *   lever (default "medium", configurable via PHAMCA_EFFORT).
 * - Credentials: the zero-arg client reads ANTHROPIC_API_KEY or an
 *   `ant auth login` profile.
 */
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod/v4";
import { AgentError } from "../../shared/errors/index.ts";
import type { TokenUsage } from "../../schemas/common.schema.ts";
import type { AiClient, Effort, StructuredRequest, StructuredResponse } from "./ai-client.ts";

export interface ClaudeClientOptions {
  model: string;
  effort: Effort;
  /** Inject a preconfigured SDK client (tests, custom base URL). */
  client?: Anthropic;
}

export class ClaudeAiClient implements AiClient {
  private readonly model: string;
  private readonly effort: Effort;
  private client: Anthropic | undefined;

  constructor(options: ClaudeClientOptions) {
    this.model = options.model;
    this.effort = options.effort;
    this.client = options.client;
  }

  /** Created lazily so stages that never call Claude need no credentials. */
  private sdk(): Anthropic {
    this.client ??= new Anthropic();
    return this.client;
  }

  async generateStructured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
    let response;
    try {
      response = await this.sdk().beta.messages.parse({
        model: this.model,
        max_tokens: req.maxTokens ?? 16_000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: req.user }],
        output_config: { effort: req.effort ?? this.effort, format: betaZodOutputFormat(req.schema) },
      });
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError) {
        throw new AgentError("Claude authentication failed. Run `ant auth login` or set ANTHROPIC_API_KEY.", undefined, { cause: err });
      }
      if (err instanceof Anthropic.RateLimitError) {
        throw new AgentError("Claude rate limit reached after SDK retries. Try again later.", undefined, { cause: err });
      }
      if (err instanceof Anthropic.APIError) {
        throw new AgentError(`Claude API error (${err.status ?? "network"}): ${err.message}`, undefined, { cause: err });
      }
      throw err;
    }

    const usage: TokenUsage = {
      requests: 1,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      cacheReadInputTokens: response.usage.cache_read_input_tokens ?? 0,
      cacheCreationInputTokens: response.usage.cache_creation_input_tokens ?? 0,
    };

    if (response.stop_reason === "refusal") {
      throw new AgentError("Claude declined this request (refusal). Adjust the song notes or feedback and retry.", {
        usage,
        stopDetails: response.stop_details ?? null,
      });
    }
    if (response.stop_reason === "max_tokens") {
      throw new AgentError("Claude output was truncated (max_tokens). Increase maxTokens for this stage.", { usage });
    }
    if (response.parsed_output == null) {
      throw new AgentError("Claude returned no parseable structured output.", { usage });
    }
    return { data: response.parsed_output, usage, model: response.model, stopReason: response.stop_reason };
  }
}
