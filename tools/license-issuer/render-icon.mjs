import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const tool = dirname(fileURLToPath(import.meta.url));
const root = resolve(tool, "../..");
const output = resolve(tool, "dist", "icon-preview");
await mkdir(output, { recursive: true });
const original = await readFile(resolve(root, "assets/brand/app-icon.svg"), "utf8");
const mark = JSON.parse(await readFile(resolve(root, "assets/brand/brand-mark.json"), "utf8"));
assert(original.includes(mark.path));
// Preserve the approved mark and plate; distinguish the publisher with a small key badge.
const svg = original.replace('aria-label="Web2Harness app icon"', 'aria-label="Web2Harness 授权签发工具"').replace("</svg>", `
  <g aria-label="签发钥匙">
    <circle cx="1025" cy="1025" r="224" fill="#111418"/>
    <circle cx="1025" cy="1025" r="194" fill="#e8b968"/>
    <g fill="none" stroke="#1b1f24" stroke-width="43" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="966" cy="974" r="53"/>
      <path d="M1004 1012L1120 1128M1080 1088L1119 1049M1112 1120L1151 1081"/>
    </g>
  </g>
</svg>`);
assert(svg.includes(mark.path));
await writeFile(resolve(tool, "issuer-icon.svg"), svg);
const sizes = [16, 24, 32, 48, 64, 128, 256], frames = new Map();
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }) });
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  await page.route("**/*", route => route.abort());
  for (const size of [512, ...sizes]) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block;width:100vw;height:100vh}</style>${svg}`);
    const png = await page.screenshot({ omitBackground: true });
    assert.equal(png.readUInt32BE(16), size); assert.equal(png.readUInt32BE(20), size); assert.equal(png[25], 6);
    frames.set(size, png);
    await writeFile(resolve(output, `issuer-${size}.png`), png);
  }
} finally { await browser.close(); }
const directory = Buffer.alloc(6 + sizes.length * 16);
directory.writeUInt16LE(1, 2); directory.writeUInt16LE(sizes.length, 4);
let offset = directory.length;
for (const [index, size] of sizes.entries()) {
  const entry = 6 + index * 16, png = frames.get(size);
  directory.writeUInt8(size === 256 ? 0 : size, entry); directory.writeUInt8(size === 256 ? 0 : size, entry + 1);
  directory.writeUInt16LE(1, entry + 4); directory.writeUInt16LE(32, entry + 6);
  directory.writeUInt32LE(png.length, entry + 8); directory.writeUInt32LE(offset, entry + 12); offset += png.length;
}
const ico = Buffer.concat([directory, ...sizes.map(size => frames.get(size))]);
assert.equal(ico.length, offset);
await writeFile(resolve(tool, "icon.ico"), ico);
await writeFile(resolve(tool, "icon.png"), frames.get(512));
await writeFile(resolve(output, "validation.json"), JSON.stringify({ originalMarkPreserved: true, badge: "key", rgba: true, sizes }, null, 2));
console.log("签发工具图标已生成，原始标志保留，ICO 含 16–256 像素尺寸。");
