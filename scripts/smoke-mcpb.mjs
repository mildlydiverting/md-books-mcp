// Unpack a built .mcpb, start the server inside it and check its tools match the manifest.
// Usage: node scripts/smoke-mcpb.mjs md-books-mcp-x.y.z.mcpb   (needs `unzip`)
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listTools } from "./list-tools.mjs";

const file = process.argv[2];
if (!file) throw new Error("give the .mcpb file to check");
const dir = mkdtempSync(join(tmpdir(), "mcpb-"));
try {
  execFileSync("unzip", ["-q", file, "-d", dir]);
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  const expected = manifest.tools.map((t) => t.name).sort().join(", ");
  const actual = (await listTools(spawn, join(dir, manifest.server.entry_point))).sort().join(", ");
  if (actual !== expected) throw new Error(`tools differ.\n manifest: ${expected}\n server:   ${actual}`);
  console.log(`OK: ${file} starts and lists ${manifest.tools.length} tools.`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
