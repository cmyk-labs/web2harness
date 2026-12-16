import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

const root = resolve(import.meta.dir, "../..");
const output = join(import.meta.dir, "dist");
mkdirSync(output, { recursive: true });
copyFileSync(join(root, "launcher", "src", "tokens.css"), join(import.meta.dir, "theme.css"));
const build = await Bun.build({ entrypoints: [join(root, "tools", "license-issuer", "core.ts")], outdir: output,
  naming: "issuer-core.mjs", target: "node", format: "esm", minify: true });
if (!build.success) throw new Error("Unable to build the independent issuer");
const electronRoot = join(root, "launcher", "node_modules", "electron", "dist");
const executable = process.platform === "win32" ? join(electronRoot, "electron.exe")
  : process.platform === "darwin" ? join(electronRoot, "Electron.app", "Contents", "MacOS", "Electron") : join(electronRoot, "electron");
if (!existsSync(executable)) throw new Error("Install the launcher development dependencies first");
const env: NodeJS.ProcessEnv = { ...process.env, WEB2HARNESS_ISSUER_CORE: join(output, "issuer-core.mjs"), WEB2HARNESS_ISSUER_DATA: join(output, "ui-data") };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(executable, [join(root, "tools", "license-issuer", "main.cjs")], { env, stdio: "inherit", windowsHide: true });
child.on("error", () => { process.stderr.write("Unable to open the issuer\n"); process.exitCode = 1; });
process.exitCode = await new Promise<number>(resolve => child.once("exit", code => resolve(code ?? 1)));
