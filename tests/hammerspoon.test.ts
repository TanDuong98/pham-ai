import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { runPocSteps } from "../agents/editor/src/executor.ts";
import { CapCutExecutorAgent } from "../agents/editor/src/executor.ts";
import { HammerspoonClient, type AutomationClient } from "../services/automation/hammerspoon-client.ts";
import type { AutomationCommand } from "../schemas/execution-report.schema.ts";
import { makeTestEnv, SONG, type TestEnv } from "./helpers/engine.ts";

/** Minimal stand-in for the Lua bridge, speaking the same protocol. */
function fakeBridge(token: string): Promise<{ server: Server; port: number; seen: Array<{ command: string; token: string | undefined }> }> {
  const seen: Array<{ command: string; token: string | undefined }> = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body) as { id: string; command: string };
    const hdr = req.headers["x-phamca-token"] as string | undefined;
    seen.push({ command: msg.command, token: hdr });
    res.setHeader("content-type", "application/json");
    if (hdr !== token) {
      res.statusCode = 401;
      res.end(JSON.stringify({ ok: false, command: "", error: { code: "UNAUTHORIZED", message: "bad token" } }));
      return;
    }
    const data = msg.command === "ping" ? { pong: true } : msg.command === "get_status" ? { running: true, windows: [{}] } : {};
    res.end(JSON.stringify({ id: msg.id, ok: true, command: msg.command, data, error: null, durationMs: 1 }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as AddressInfo).port, seen })));
}

let server: Server | undefined;
let env: TestEnv | undefined;
afterEach(async () => {
  server?.close();
  server = undefined;
  await env?.cleanup();
  env = undefined;
});

describe("HammerspoonClient", () => {
  it("sends authenticated JSON commands over loopback", async () => {
    const bridge = await fakeBridge("s3cret");
    server = bridge.server;
    const client = new HammerspoonClient({ port: bridge.port, token: "s3cret", timeoutMs: 2000 });
    const res = await client.send("ping");
    expect(res).toMatchObject({ ok: true, command: "ping", data: { pong: true } });
    expect(bridge.seen[0]).toEqual({ command: "ping", token: "s3cret" });
  });

  it("reports a bad token clearly", async () => {
    const bridge = await fakeBridge("right");
    server = bridge.server;
    const client = new HammerspoonClient({ port: bridge.port, token: "wrong", timeoutMs: 2000 });
    await expect(client.send("ping")).rejects.toThrow(/token/);
  });

  it("reports an unreachable bridge with a hint", async () => {
    const client = new HammerspoonClient({ port: 1, token: "t", timeoutMs: 500 });
    await expect(client.send("ping")).rejects.toThrow(/unreachable/);
  });

  it("refuses non-loopback hosts and a missing token", () => {
    expect(() => new HammerspoonClient({ host: "192.168.1.10", port: 8787, token: "t", timeoutMs: 1 })).toThrow(/non-loopback/);
    expect(() => new HammerspoonClient({ port: 8787, token: "", timeoutMs: 1 })).toThrow(/PHAMCA_HS_TOKEN/);
  });
});

class ScriptedClient implements AutomationClient {
  sent: AutomationCommand[] = [];
  private readonly statusAfter: number;
  constructor(statusAfter = 2) {
    this.statusAfter = statusAfter;
  }
  async send(command: AutomationCommand) {
    this.sent.push(command);
    if (command === "get_status") {
      const ready = this.sent.filter((c) => c === "get_status").length >= this.statusAfter;
      return { ok: true, command, data: { running: ready, windows: ready ? [{}] : [] } };
    }
    return { ok: true, command, data: {} };
  }
}

describe("CapCut executor (POC steps)", () => {
  it("pings, opens CapCut, polls until ready, then takes ONE screenshot", async () => {
    const client = new ScriptedClient(3);
    const steps = await runPocSteps(client, "/tmp/x.png", "logs/screenshots/x.png", { launchTimeoutMs: 2000, pollIntervalMs: 1 });
    expect(steps.map((s) => [s.command, s.status])).toEqual([
      ["ping", "ok"],
      ["open_capcut", "ok"],
      ["get_status", "ok"],
      ["screenshot", "ok"],
    ]);
    expect(client.sent.filter((c) => c === "screenshot")).toHaveLength(1);
    expect(steps.at(-1)?.screenshot).toBe("logs/screenshots/x.png");
  });

  it("stops early when the bridge is down", async () => {
    const down: AutomationClient = { send: async () => Promise.reject(new Error("ECONNREFUSED")) };
    const steps = await runPocSteps(down, "/tmp/x.png", "x.png", { launchTimeoutMs: 10, pollIntervalMs: 1 });
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ command: "ping", status: "failed" });
  });

  it("live final stage fails honestly: video not produced, pending integrations listed", async () => {
    env = await makeTestEnv({
      agents: { final: new CapCutExecutorAgent({ launchTimeoutMs: 1000, pollIntervalMs: 1 }) },
      services: { automation: () => new ScriptedClient(1) },
    });
    const { project } = await env.engine.createProject({ song: SONG });
    for (let i = 0; i < 3; i++) {
      await env.engine.runCurrentStage(project.id);
      await env.engine.review(project.id, "approve", null);
    }
    const r = await env.engine.runCurrentStage(project.id);
    expect(r.stage).toBe("final");
    expect(r.status).toBe("failed");
    expect(r.errors.join()).toMatch(/final video was not produced \(status partial\).*export_video/);
  });
});
