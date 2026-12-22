/**
 * Node side of the Hammerspoon bridge.
 *
 * Transport: HTTP on the loopback interface only (Hammerspoon's hs.httpserver
 * bound to "localhost"). Every request carries a shared-secret header. The
 * client refuses any non-loopback host so the bridge cannot be pointed at a
 * network address by configuration mistake.
 *
 * Protocol: POST /command  {"id","command","args"}  →  HsResponse (JSON).
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AutomationError } from "../../shared/errors/index.ts";
import { AutomationCommandSchema, type AutomationCommand } from "../../schemas/execution-report.schema.ts";

export const HsResponseSchema = z.object({
  id: z.string().optional(),
  ok: z.boolean(),
  command: z.string(),
  data: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string() }).nullable().optional(),
  durationMs: z.number().optional(),
});
export type HsResponse = z.infer<typeof HsResponseSchema>;

export interface HammerspoonClientOptions {
  host?: string;
  port: number;
  token: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

export interface AutomationClient {
  send(command: AutomationCommand, args?: Record<string, unknown>): Promise<HsResponse>;
}

export class HammerspoonClient implements AutomationClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: HammerspoonClientOptions) {
    const host = opts.host ?? "127.0.0.1";
    if (!LOOPBACK.has(host)) throw new AutomationError(`Refusing non-loopback Hammerspoon host: ${host}`);
    if (!opts.token) {
      throw new AutomationError("PHAMCA_HS_TOKEN is not set. It must match ~/.hammerspoon/phamca-token (see automation/README.md).");
    }
    this.baseUrl = `http://${host.includes(":") ? `[${host}]` : host}:${opts.port}`;
    this.token = opts.token;
    this.timeoutMs = opts.timeoutMs;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async send(command: AutomationCommand, args: Record<string, unknown> = {}): Promise<HsResponse> {
    AutomationCommandSchema.parse(command);
    const id = randomUUID();
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/command`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-phamca-token": this.token },
        body: JSON.stringify({ id, command, args }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new AutomationError(
        `Hammerspoon is unreachable at ${this.baseUrl} (${(err as Error).message}). Is Hammerspoon running with the phamca module loaded?`,
        { command },
        { cause: err },
      );
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new AutomationError(`Hammerspoon returned non-JSON (HTTP ${res.status}) for ${command}`);
    }
    const parsed = HsResponseSchema.safeParse(body);
    if (!parsed.success) throw new AutomationError(`Malformed Hammerspoon response for ${command}`, body);
    if (res.status === 401) throw new AutomationError("Hammerspoon rejected the token (HTTP 401). Check PHAMCA_HS_TOKEN.");
    return parsed.data;
  }
}
