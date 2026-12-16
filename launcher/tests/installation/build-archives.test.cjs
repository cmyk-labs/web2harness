const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");

function fixture(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, "web2harness-archives-"));
  t.after(() => {
    assert.equal(fs.realpathSync(root), root);
    assert.equal(path.dirname(root), parent);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test("builder ASAR streams, directory packing and tar extraction preserve contents", async t => {
  const builder = createRequire(require.resolve("app-builder-lib/package.json"));
  const asar = builder("@electron/asar");
  const tar = builder("tar");
  const root = fixture(t);
  const source = path.join(root, "input files");
  const name = "package.json";
  const input = path.join(source, name);
  const bytes = Buffer.from('{"name":"archive-fixture"}');
  fs.mkdirSync(source);
  fs.writeFileSync(input, bytes);
  const app = path.join(root, "app.asar");
  const streamed = path.join(root, "streamed.asar");
  await asar.createPackage(source, app);
  await asar.createPackageFromStreams(streamed, [{
    type: "file", path: name, stat: fs.statSync(input), unpacked: false,
    streamGenerator: () => fs.createReadStream(input),
  }]);
  for (const archive of [app, streamed]) {
    assert.deepEqual(asar.extractFile(archive, name), bytes);
    asar.uncache(archive);
  }
  const file = path.join(root, "fixture.tgz");
  const cwd = path.join(root, "extracted");
  fs.mkdirSync(cwd);
  await tar.create({ cwd: root, file, gzip: true }, ["input files"]);
  await tar.extract({ cwd, file, strip: 1 });
  assert.deepEqual(fs.readFileSync(path.join(cwd, name)), bytes);
});

test("the packaging temp helper supports callback and synchronous glob cleanup", async t => {
  const installer = createRequire(require.resolve("electron-winstaller/package.json"));
  const temp = createRequire(installer.resolve("temp"));
  const rimraf = temp("rimraf");
  const root = fixture(t);
  const keep = path.join(root, "keep.txt");
  fs.writeFileSync(keep, "untouched");
  const file = path.join(root, "owned.tmp");
  const pattern = path.join(root, "*.tmp").replaceAll("\\", "/");
  fs.writeFileSync(file, "");
  await new Promise((resolve, reject) => rimraf(pattern, error => error ? reject(error) : resolve()));
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, "");
  rimraf.sync(pattern);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(keep, "utf8"), "untouched");
});
