// Generates the typed clients in src/generated from the programs' Anchor IDLs.
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { rootNodeFromAnchor } from "@codama/nodes-from-anchor";
import { renderVisitor } from "@codama/renderers-js";
import { createFromRoot } from "codama";

const here = dirname(fileURLToPath(import.meta.url));
const idls = join(here, "../../../programs/idl");
for (const [name, file] of [["tredio", "tredio.json"], ["faucet", "tredio_faucet.json"]]) {
  const idl = JSON.parse(readFileSync(join(idls, file), "utf8"));
  const codama = createFromRoot(rootNodeFromAnchor(idl));
  // The renderer writes a package scaffold; only its generated sources are kept.
  const tmp = mkdtempSync(join(tmpdir(), "codama-"));
  await codama.accept(renderVisitor(tmp, { formatCode: false }));
  const out = join(here, "../src/generated", name);
  rmSync(out, { recursive: true, force: true });
  cpSync(join(tmp, "src/generated"), out, { recursive: true });
  rmSync(tmp, { recursive: true, force: true });
  console.log(`generated ${name}`);
}
