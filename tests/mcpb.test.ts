import { spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { listTools } from "../scripts/list-tools.mjs";

/**
 * Keeps the Claude Desktop extension (mcpb/manifest.json) in step with the server.
 * The tool-list test starts dist/, so run `npm run build` first.
 */
const read = (p: string) => readFileSync(p, "utf8");
const manifest = JSON.parse(read("mcpb/manifest.json")) as {
  tools: { name: string }[];
  server: { mcp_config: { env: Record<string, string> } };
  user_config: Record<string, unknown>;
};
const env = manifest.server.mcp_config.env;

/** Settings the server reads that the extension form deliberately leaves out. */
const NOT_IN_FORM = ["MD_BOOKS_LINKS_FILE"];

/** Every setting name declared in src, as `const SOMETHING_ENV = "NAME"`. */
const namesInSource = readdirSync("src", { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith(".ts"))
  .flatMap((f) => [...read(`src/${f}`).matchAll(/_ENV\s*=\s*"([A-Z0-9_]+)"/g)].map((m) => m[1]!));

describe("desktop extension manifest", () => {
  it("lists the same tools as the server (run `npm run build` if this fails)", async () => {
    const tools = await listTools(spawn, "dist/index.js");
    expect(manifest.tools.map((t) => t.name).sort()).toEqual(tools.sort());
  }, 20_000);

  it("passes every setting the server reads", () => {
    expect(namesInSource.length).toBeGreaterThan(5); // guards against the pattern matching nothing
    expect(Object.keys(env).sort()).toEqual([...new Set(namesInSource)].filter((n) => !NOT_IN_FORM.includes(n)).sort());
  });

  it("maps every form field to a setting, with no field missing", () => {
    const used = Object.values(env).map((v) => /^\$\{user_config\.(\w+)\}$/.exec(v)?.[1]);
    expect(used).not.toContain(undefined);
    expect([...new Set(used)].sort()).toEqual(Object.keys(manifest.user_config).sort());
  });

  it("documents every setting in .env.example", () => {
    for (const name of namesInSource) expect(read(".env.example"), name).toMatch(new RegExp(`^${name}=`, "m"));
  });
});
