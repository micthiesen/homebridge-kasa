import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, "..", "src");

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

// Matches `import { X } from "tplink-smarthome-api"` and `import D, { X } from ...`
// but not `import type { X } from ...`, which is erased at compile time.
const namedValueImport =
  /^import\s+(?!type\b)(?:[\w$]+\s*,\s*)?\{[^}]*\}\s*from\s*["']tplink-smarthome-api["']/m;

describe("tplink-smarthome-api imports", () => {
  it("is a CommonJS package (Node cannot see its named exports)", () => {
    const require = createRequire(import.meta.url);
    const pkg = require("tplink-smarthome-api/package.json") as { type?: string };
    expect(pkg.type ?? "commonjs").toBe("commonjs");
  });

  it.each(sourceFiles(srcDir).map((file) => [path.relative(srcDir, file), file]))(
    "%s uses a default import instead of named value imports",
    (_name, file) => {
      const source = fs.readFileSync(file, "utf-8");
      expect(source).not.toMatch(namedValueImport);
    },
  );
});
