import { expect, test } from "bun:test";
import { uploadNames } from "../../../../src/adapters/chatgpt-web/browser/attachment-name";

test("converted image names respect MIME, extension, stem and ownership", () => {
  const png = { name: "item[1].png", mimeType: "image/png" };
  const jpeg = { name: "item[1].jpeg", mimeType: "image/jpeg" };
  const resolve = uploadNames([png, { name: "text.png", mimeType: "text/plain" }]);
  expect(resolve("item[1](20261201-111111).webp")).toBe(png.name);
  expect(resolve("item[1] (2).png")).toBe(png.name);
  expect(resolve("item[11].webp")).toBeUndefined();
  expect(resolve("text.webp")).toBeUndefined();
  expect(uploadNames([jpeg])("item[1].webp")).toBe(jpeg.name);
  expect(uploadNames([png, jpeg])("item[1].webp")).toBeUndefined();
  expect(uploadNames([png, jpeg])("item[1].jpeg")).toBe(jpeg.name);
});
