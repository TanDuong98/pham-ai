import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalInboxResearcherAgent } from "../agents/researcher/src/local-inbox-researcher.ts";
import { placeholderPng } from "../agents/researcher/src/stub-researcher.ts";
import { makeTestEnv, SONG, type TestEnv } from "./helpers/engine.ts";

let env: TestEnv;
afterEach(async () => env?.cleanup());

async function atAgent02(): Promise<string> {
  env = await makeTestEnv({ agents: { "agent-02": new LocalInboxResearcherAgent() }, services: { mediaSearch: () => null } });
  const { project } = await env.engine.createProject({ song: SONG });
  await env.engine.runCurrentStage(project.id);
  await env.engine.review(project.id, "approve", null);
  return project.id;
}

async function dropImage(id: string, scene: string, n: number, sidecar?: object): Promise<void> {
  const dir = path.join(env.paths(id).assetInboxDir, scene);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `img${n}.png`), placeholderPng(n));
  if (sidecar) await writeFile(path.join(dir, `img${n}.png.source.json`), JSON.stringify(sidecar));
}

describe("local inbox researcher (live Agent 02)", () => {
  it("fails with a search brief when the inbox is empty", async () => {
    const id = await atAgent02();
    const r = await env.engine.runCurrentStage(id);
    expect(r.status).toBe("failed");
    expect(r.errors[0]).toMatch(/No media found/);
    const brief = await readFile(path.join(env.paths(id).outputDir("agent-02", 1), "search-brief.md"), "utf8");
    expect(brief).toContain("scene_01");
  });

  it("blocks review while any scene lacks media, then passes once filled", async () => {
    const id = await atAgent02();
    for (let i = 1; i <= 5; i++) await dropImage(id, `scene_0${i}`, i);
    const partial = await env.engine.runCurrentStage(id);
    expect(partial.status).toBe("failed");
    expect(partial.errors.join()).toMatch(/scenes without media: scene_06/);

    await dropImage(id, "scene_06", 6, {
      provider: "pexels",
      sourceUrl: "https://example.com/x.png",
      pageUrl: "https://example.com/x",
      author: "Someone",
      license: { name: "Pexels License", url: "https://www.pexels.com/license/", attributionRequired: false, attribution: null },
    });
    const ok = await env.engine.runCurrentStage(id);
    expect(ok).toMatchObject({ status: "waiting_for_review", version: 2 });
    const manifest = JSON.parse(await readFile(path.join(env.paths(id).outputDir("agent-02", 2), "asset-manifest.json"), "utf8"));
    expect(manifest.assets).toHaveLength(6);
    expect(manifest.assets.find((a: { sceneId: string }) => a.sceneId === "scene_06")).toMatchObject({ provider: "pexels", author: "Someone" });
    expect(manifest.assets[0].localPath).toMatch(/^agent-02\/assets\/scene_01\/[a-f0-9]{16}\.png$/);
  });
});
