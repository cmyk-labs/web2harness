import { copyFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const output = join(import.meta.dir, "dist");
mkdirSync(output, { recursive: true });
copyFileSync(join(root, "launcher", "src", "tokens.css"), join(import.meta.dir, "theme.css"));
for (const [entry, name, standalone] of [
  ["tools/license-issuer/cli.ts", "Web2Harness-LicenseIssuer-CLI", true],
  ["tools/license-issuer/core.ts", "issuer-core.mjs", false],
] as const) {
  const result = await Bun.build({ entrypoints: [join(root, entry)], minify: true,
    target: standalone ? "bun" : "node", format: "esm",
    ...(standalone ? { compile: { outfile: join(output, `${name}${process.platform === "win32" ? ".exe" : ""}`) } }
      : { outdir: output, naming: name }) });
  if (!result.success) throw new Error(`License tool build failed: ${result.logs.join("; ")}`);
}
process.stdout.write(`Private issuer built in ${output}. Never distribute it with the client.\n`);
