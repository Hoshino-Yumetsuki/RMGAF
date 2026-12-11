import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { test, vi, type TestContext } from "vitest"
import { DATABASES, FileIndex, inspectGame, applyChanges, isBlocked } from "../src/core.js"
import { decodeTrustedGame } from "../src/runtime.js"
import { extractLoaders } from "../src/loader.js"

// These integration tests start real CLI and VM processes, sometimes repeatedly.
vi.setConfig({ testTimeout: 30_000 })

function fixture(t: TestContext, code: string, encoded: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rmgaf-vm-"))
  t.onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const folder of ["data", "js/plugins", "img/characters"])
    fs.mkdirSync(path.join(root, folder), { recursive: true })
  fs.writeFileSync(
    path.join(root, "index.html"),
    '<script src="js/rpg_core.js"></script><script src="js/plugins.js"></script>'
  )
  fs.writeFileSync(path.join(root, "js/rpg_core.js"), "")
  fs.writeFileSync(
    path.join(root, "js/plugins.js"),
    'var $plugins = [{"name":"Decoder","status":true,"parameters":{}}];'
  )
  fs.writeFileSync(path.join(root, "js/plugins/Decoder.js"), code)
  for (const name of DATABASES)
    fs.writeFileSync(
      path.join(root, `data/${name}.json`),
      JSON.stringify(name === "System" ? {} : [])
    )
  fs.writeFileSync(path.join(root, "data/Actors.json"), encoded)
  fs.writeFileSync(path.join(root, "img/characters/hero.PNG"), "original image")
  return fs.realpathSync(root)
}

function snapshot(root: string): Record<string, string> {
  const files: Record<string, string> = {}
  for (const [name, directory] of new FileIndex(root).entries)
    if (!directory) files[name] = fs.readFileSync(path.join(root, name), "base64")
  return files
}

function encryptedLoader(): { code: string; encoded: string } {
  const secret = randomBytes(6).toString("hex")
  const bytes = Buffer.from(JSON.stringify([null, { characterName: "Hero" }]))
  const encoded = Buffer.from(
    bytes.map((byte, i) => byte ^ secret.charCodeAt(i % secret.length))
  ).toString("base64")
  const code = `
    (() => {
      const key = ${JSON.stringify(secret)};
      const previous = DataManager.loadDataFile;
      function decode(text) {
        const bytes = atob(text);
        let result = "";
        for (let i = 0; i < bytes.length; i++) result += String.fromCharCode(bytes.charCodeAt(i) ^ key.charCodeAt(i % key.length));
        return JSON.parse(decodeURIComponent(escape(result)));
      }
      DataManager['loadDataFile'] = function(name, file) {
        if (file !== 'Actors.json') return previous.call(this, name, file);
        const xhr = new XMLHttpRequest();
        xhr.open('GET', 'data/' + file);
        xhr.overrideMimeType('text/plain');
        xhr.onload = function() { window[name] = decode(xhr.responseText); DataManager.onLoad(window[name]); };
        xhr.send();
      };
      throw new Error('unrelated gameplay initialization must not run');
    })();`
  return { code, encoded }
}

test("trusted VM runs real closure and helper with a per-fixture key, preserving encrypted files", async (t) => {
  const { code, encoded } = encryptedLoader()
  const root = fixture(t, code, encoded)
  const before = snapshot(root)
  const report = await inspectGame(root, { decode: decodeTrustedGame })
  assert.equal(report.decoded, 1)
  assert.deepEqual(report.issues, [])
  assert.deepEqual(
    report.changes.map(({ old, new: target }) => [old, target]),
    [["img/characters/hero.PNG", "img/characters/Hero.png"]]
  )
  assert.deepEqual(snapshot(root), before)
  applyChanges(report)
  assert.equal(fs.readFileSync(path.join(root, "data/Actors.json"), "utf8"), encoded)
  assert.equal(
    fs.readFileSync(path.join(root, "img/characters/Hero.png"), "utf8"),
    "original image"
  )
  assert.deepEqual((await inspectGame(root, { decode: decodeTrustedGame })).changes, [])
})

test("game loader takes precedence over auxiliary compression and falls back per file", async (t) => {
  const encoded = Buffer.from('[{"characterName":"Auxiliary"}]').toString("base64")
  const library = `(function(root) {
    root.LZString = { compressToBase64: btoa };
    root.LZString.decompressFromBase64 = atob;
  })(this);`
  const root = fixture(
    t,
    `${library}
    DataManager.loadDataFile = function(name, src) {
      if (src === "Actors.json") DataManager.onLoad([{characterName: "Game"}]);
      else if (src !== "Items.json") throw new Error("unsupported database");
    };`,
    encoded
  )
  for (const name of ["Stamp", "Items"])
    fs.writeFileSync(path.join(root, `data/${name}.json`), encoded)
  fs.writeFileSync(path.join(root, "data/Invalid.json"), encoded + "\n")
  const targets = ["Actors", "Stamp", "Items", "Invalid"].map((name) => `data/${name}.json`)
  const result = await decodeTrustedGame(root, targets)
  assert.deepEqual(result.data.get("data/Actors.json"), [{ characterName: "Game" }])
  assert.deepEqual(result.data.get("data/Stamp.json"), [{ characterName: "Auxiliary" }])
  assert.deepEqual(result.data.get("data/Items.json"), [{ characterName: "Auxiliary" }])
  assert.match(result.errors.get("data/Invalid.json") ?? "", /unsupported database/)
  fs.writeFileSync(path.join(root, "js/plugins/Decoder.js"), library)
  const withoutLoader = await decodeTrustedGame(root, ["data/Actors.json"])
  assert.deepEqual(withoutLoader.data.get("data/Actors.json"), [{ characterName: "Auxiliary" }])
})

test("trusted decoding uses engine-requested database spelling before repairing disk casing", async (t) => {
  const { code, encoded } = encryptedLoader()
  const root = fixture(t, code, encoded)
  fs.renameSync(path.join(root, "data/Actors.json"), path.join(root, "data/aCTORS.JSON"))
  fs.renameSync(path.join(root, "data"), path.join(root, "DATA"))
  const before = snapshot(root)
  const report = await inspectGame(root, { decode: decodeTrustedGame })
  assert.deepEqual(report.issues, [])
  assert.equal(report.decoded, 1)
  assert.deepEqual(snapshot(root), before)
  applyChanges(report)
  assert.equal(snapshot(root)["data/Actors.json"], Buffer.from(encoded).toString("base64"))
  assert.equal(
    snapshot(root)["img/characters/Hero.png"],
    Buffer.from("original image").toString("base64")
  )
  const clean = await inspectGame(root, { decode: decodeTrustedGame })
  assert.deepEqual(clean.issues, [])
  assert.deepEqual(clean.changes, [])
})

test("implicit arguments remain local through helpers and nested arrows", async (t) => {
  const code = `
    function restore() { return (() => JSON.parse(atob(arguments[0])))(); }
    DataManager.loadDataFile = function(name, src) {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', 'data/' + arguments[1]);
      xhr.onload = function() { DataManager.onLoad(restore(xhr.responseText)); };
      xhr.send();
    };`
  const encoded = Buffer.from(JSON.stringify([null, { characterName: "Hero" }])).toString("base64")
  const root = fixture(t, code, encoded)
  const report = await inspectGame(root, { decode: decodeTrustedGame })
  assert.deepEqual(report.issues, [])
  assert.deepEqual(report.warnings, [])
  applyChanges(report)
  assert.equal(
    snapshot(root)["img/characters/Hero.png"],
    Buffer.from("original image").toString("base64")
  )
  assert.equal(fs.readFileSync(path.join(root, "data/Actors.json"), "utf8"), encoded)
})

test("static filename initialization survives extraction without unrelated plugin setup", async (t) => {
  const code = `
    function Resources() { this.initialize.apply(this, arguments); }
    Resources.prototype.initialize = function() { throw new Error('gameplay constructor'); };
    Resources.rendering = unavailableRenderer;
    DataManager._databaseFiles.push({ name: '$extra', src: Resources.PATH });
    (function() {
      const previous = DataManager.loadDataFile;
      DataManager.loadDataFile = function(name, src) {
        if (src === 'Actors.json') src = Resources.PATH;
        previous.call(this, name, src);
      };
    })();
    Resources['PATH'] = 'Actual.json';`
  const root = fixture(t, code, "redirected database")
  fs.writeFileSync(
    path.join(root, "data/Actual.json"),
    JSON.stringify([null, { characterName: "Hero" }])
  )
  const before = snapshot(root)
  const report = await inspectGame(root, { decode: decodeTrustedGame })
  assert.deepEqual(report.issues, [])
  assert.deepEqual(report.warnings, [])
  assert.equal(report.decoded, 1)
  assert.deepEqual(snapshot(root), before)
  applyChanges(report)
  assert.equal(
    snapshot(root)["img/characters/Hero.png"],
    Buffer.from("original image").toString("base64")
  )
  assert.equal(fs.readFileSync(path.join(root, "data/Actors.json"), "utf8"), "redirected database")
})

test("ambiguous static state and outer arguments cannot silently change decoded resources", async (t) => {
  const loader = `DataManager.loadDataFile = function() { DataManager.onLoad([{characterName: Resources.PATH}]); };`
  for (const setup of [
    `Resources.PATH = 'Hero'; Resources.PATH = 'Wrong';`,
    `if (true) Resources.PATH = 'Hero';`,
    `Resources.PATH = 'Hero'; Resources[key] = 'Wrong';`,
    `Resources.PATH = 'Hero'; delete Resources.PATH;`,
    `Resources.PATH = 'Hero'; Resources.PATH += 'Wrong';`,
    `Resources.PATH = 'Hero'; const alias = Resources; alias.PATH = 'Wrong';`,
    `Resources.PATH = 'Hero'; Object.defineProperty(Resources, 'PATH', {value:'Wrong'});`,
    `Resources.PATH = 'Hero'; Resources.configure();`,
    `Resources.PATH = {name:'Hero'};`,
    `function configure() { Resources.PATH = 'Hero'; } configure();`
  ]) {
    const root = fixture(t, `function Resources(){} ${setup} ${loader}`, "encoded")
    const before = snapshot(root)
    const report = await inspectGame(root, { decode: decodeTrustedGame })
    assert.equal(report.decoded, 0, setup)
    assert.equal(isBlocked(report), true, setup)
    assert.equal(applyChanges(report), 0)
    assert.deepEqual(snapshot(root), before)
  }
  for (const code of [
    `DataManager.loadDataFile = () => DataManager.onLoad(arguments[0]);`,
    `(function(){ DataManager.loadDataFile = () => DataManager.onLoad(arguments[0]); })();`
  ]) {
    const root = fixture(t, code, "encoded")
    const report = await inspectGame(root, { decode: decodeTrustedGame })
    assert.equal(report.decoded, 0)
    assert.equal(isBlocked(report), true)
  }
})

test("CLI does not execute loaders without explicit trusted-code authorization", (t) => {
  const { code, encoded } = encryptedLoader()
  const root = fixture(t, code, encoded)
  const command = ["--import", "tsx", "src/cli.ts", root, "--check", "--no-color"]
  const before = snapshot(root)
  const ordinary = spawnSync(process.execPath, command, { encoding: "utf8" })
  assert.equal(ordinary.status, 1, ordinary.stderr)
  assert.ok(!ordinary.stdout.includes("hero.PNG →"))
  const trusted = spawnSync(process.execPath, [...command, "--trust"], {
    encoding: "utf8"
  })
  assert.equal(trusted.status, 1, trusted.stderr)
  assert.match(trusted.stdout, /hero\.PNG.*Hero\.png/)
  assert.ok(!trusted.stdout.includes("\x1b"))
  assert.deepEqual(snapshot(root), before)
  const repaired = spawnSync(
    process.execPath,
    command.filter((arg) => arg !== "--check").concat("--trust"),
    { encoding: "utf8" }
  )
  assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr)
  const clean = spawnSync(process.execPath, [...command, "--trust"], {
    encoding: "utf8"
  })
  assert.equal(clean.status, 0, clean.stdout + clean.stderr)
})

test("missing resources do not make the CLI fail", (t) => {
  const root = fixture(t, "", JSON.stringify([null, { characterName: "Hero", faceName: "Absent" }]))
  const command = ["--import", "tsx", "src/cli.ts", root, "--check", "--no-color"]
  const checked = spawnSync(process.execPath, command, { encoding: "utf8" })
  assert.equal(checked.status, 1, checked.stdout + checked.stderr)
  assert.match(checked.stdout, /missing.*Absent\.png/s)
  assert.ok(snapshot(root)["img/characters/hero.PNG"])

  const repaired = spawnSync(
    process.execPath,
    command.filter((arg) => arg !== "--check"),
    { encoding: "utf8" }
  )
  assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr)
  assert.ok(snapshot(root)["img/characters/Hero.png"])
  assert.equal(snapshot(root)["img/characters/hero.PNG"], undefined)
  const missingOnly = spawnSync(process.execPath, command, { encoding: "utf8" })
  assert.equal(missingOnly.status, 0, missingOnly.stdout + missingOnly.stderr)
  assert.match(missingOnly.stdout, /missing.*Absent\.png/s)
  assert.equal(fs.existsSync(path.join(root, "img/faces/Absent.png")), false)
})

test("CLI repairs independent resources even when HTML cannot be read completely", (t) => {
  const { code, encoded } = encryptedLoader()
  const root = fixture(t, code, encoded)
  const entry = path.join(root, "index.html")
  const html = fs.readFileSync(entry, "utf8") + '<link rel="stylesheet" href="styles/Game.css">'
  fs.mkdirSync(path.join(root, "styles"))
  fs.writeFileSync(path.join(root, "styles/game.CSS"), "body { color: red; }")
  fs.writeFileSync(entry, html + "<style>.broken {</style>")
  const before = snapshot(root)
  const command = ["--import", "tsx", "src/cli.ts", root, "--trust", "--no-color"]
  const checked = spawnSync(process.execPath, [...command, "--check"], { encoding: "utf8" })
  assert.equal(checked.status, 1)
  assert.match(checked.stdout, /Found 1 safe renames/)
  assert.deepEqual(snapshot(root), before)
  const blocked = spawnSync(process.execPath, command, { encoding: "utf8" })
  assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr)
  assert.match(blocked.stdout, /Repaired 1 names.*unresolved issues/)
  before["img/characters/Hero.png"] = before["img/characters/hero.PNG"]
  delete before["img/characters/hero.PNG"]
  assert.deepEqual(snapshot(root), before)

  fs.writeFileSync(entry, html)
  const expected = snapshot(root)
  expected["styles/Game.css"] = expected["styles/game.CSS"]
  delete expected["styles/game.CSS"]
  const repaired = spawnSync(process.execPath, command, { encoding: "utf8" })
  assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr)
  assert.deepEqual(snapshot(root), expected)
  const clean = spawnSync(process.execPath, [...command, "--check"], { encoding: "utf8" })
  assert.equal(clean.status, 0, clean.stdout + clean.stderr)
  assert.deepEqual(snapshot(root), expected)
})

test("unsupported mutable dependencies are rejected instead of guessing decryption", async (t) => {
  const code = `(function(){ let key='a'; key='b'; DataManager.loadDataFile=function(name){ DataManager.onLoad(JSON.parse(key)); }; })();`
  const root = fixture(t, code, "encrypted")
  const before = snapshot(root)
  const report = await inspectGame(root, { decode: decodeTrustedGame })
  assert.equal(isBlocked(report), true)
  assert.equal(report.decoded, 0)
  assert.equal(applyChanges(report), 0)
  assert.deepEqual(snapshot(root), before)
})

test("VM data reads reject traversal instead of exposing files outside game input", async (t) => {
  const code = `DataManager.loadDataFile=function(name){ const xhr=new XMLHttpRequest(); xhr.open('GET','../outside.json'); xhr.onload=()=>DataManager.onLoad(JSON.parse(xhr.responseText)); xhr.send(); };`
  const root = fixture(t, code, "encrypted")
  const report = await inspectGame(root, { decode: decodeTrustedGame })
  assert.equal(report.decoded, 0)
  assert.ok(report.issues.some((issue) => /Unsafe local URL/.test(issue.detail)))
})

test(
  "VM initialization timeout becomes a blocking diagnostic and leaves bytes unchanged",
  { timeout: 15_000 },
  async (t) => {
    const code = `(() => { const key=(()=>{while(true) {}})(); DataManager.loadDataFile=function(){ DataManager.onLoad(key); }; })();`
    const root = fixture(t, code, "encrypted")
    const before = snapshot(root)
    const report = await inspectGame(root, { decode: decodeTrustedGame })
    assert.equal(isBlocked(report), true)
    assert.equal(report.decoded, 0)
    assert.deepEqual(snapshot(root), before)
  }
)

test("conditional and parameter-dependent loader registration is not silently flattened", () => {
  for (const code of [
    `if (enabled) DataManager.loadDataFile=function(){};`,
    `(function(key){DataManager.loadDataFile=function(){return key};})('a');`
  ]) {
    const result = extractLoaders(code, "plugin.js")
    assert.deepEqual(result.code, [])
    assert.equal(result.rejected.length, 1)
  }
})

test("computed loader names retain global libraries without running plugin startup", async (t) => {
  const { code, encoded } = encryptedLoader()
  const source = `
    const properties = ['unused', 'loadDataFile'];
    properties.reverse();
    function property(index) { return properties[index]; }
    ${code.replace("DataManager['loadDataFile']", "DataManager[property(0)]").replace("atob(text)", "Codec.decode(text)")}`
  const root = fixture(t, source, encoded)
  fs.writeFileSync(
    path.join(root, "js/plugins.js"),
    `var $plugins = [
    {"name":"Decoder","status":true}, {"name":"Library","status":true}
  ];`
  )
  fs.writeFileSync(
    path.join(root, "js/plugins/Library.js"),
    `
    (function(root, factory) { root.Codec = factory(); })(this, function() {
      return { decode: function(text) { return atob(text); } };
    });
    throw new Error('unrelated library initialization');`
  )
  const before = snapshot(root)
  const report = await inspectGame(root, { decode: decodeTrustedGame })
  assert.deepEqual(report.issues, [])
  assert.deepEqual(
    report.changes.map(({ old, new: target }) => [old, target]),
    [["img/characters/hero.PNG", "img/characters/Hero.png"]]
  )
  assert.deepEqual(snapshot(root), before)
  applyChanges(report)
  assert.equal(
    fs.readFileSync(path.join(root, "img/characters/Hero.png"), "utf8"),
    "original image"
  )
  assert.equal(fs.readFileSync(path.join(root, "data/Actors.json"), "utf8"), encoded)
})

test("typed-array loaders decode UTF-8 through Promise callbacks", async (t) => {
  const expected = [null, { characterName: "Hero", name: "勇者🌟" }]
  const encoded = Buffer.from(JSON.stringify(expected)).toString("base64")
  const root = fixture(
    t,
    `DataManager.loadDataFile = function(name, src) {
      const xhr = new XMLHttpRequest();
      xhr.open("GET", "data/" + src);
      xhr.responseType = "arraybuffer";
      xhr.onload = function() {
        const text = new TextDecoder().decode(xhr.response);
        const bytes = Uint8Array.from(atob(text), value => value.charCodeAt(0));
        Promise.resolve().then(() => DataManager.onLoad(JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes))));
      };
      xhr.send();
    };`,
    encoded
  )
  const result = await decodeTrustedGame(root, ["data/Actors.json"])
  assert.deepEqual(result.data.get("data/Actors.json"), expected)
  assert.deepEqual([...result.errors], [])
  assert.deepEqual(result.requests, ["data/Actors.json"])
  assert.equal(fs.readFileSync(path.join(root, "data/Actors.json"), "utf8"), encoded)
})

test(
  "a timed-out database does not prevent decoding later databases",
  { timeout: 15_000 },
  async (t) => {
    const root = fixture(
      t,
      `DataManager.loadDataFile = function(name, src) {
      if (src === "Actors.json") { while (true) {} }
      DataManager.onLoad([{characterName:"Hero"}]);
    };`,
      "encrypted"
    )
    const before = snapshot(root)
    const result = await decodeTrustedGame(root, ["data/Actors.json", "data/Classes.json"])
    assert.equal(result.errors.has("data/Actors.json"), true)
    assert.equal(result.data.has("data/Actors.json"), false)
    assert.deepEqual(result.data.get("data/Classes.json"), [{ characterName: "Hero" }])
    assert.deepEqual(snapshot(root), before)
  }
)

test("CLI honors the specified database timeout while repairing independent names", (t) => {
  const root = fixture(t, `DataManager.loadDataFile = function() { while (true) {} };`, "encoded")
  fs.renameSync(path.join(root, "data/Classes.json"), path.join(root, "data/classes.json"))
  const base = ["--import", "tsx", "src/cli.ts", root]
  for (const args of [
    ["--timeout", "1"],
    ["--trust", "--timeout", "0"],
    ["--trust", "--timeout", "1.5"],
    ["--trust", "--timeout", "3601"],
    ["--trust", "--timeout", "bad"]
  ]) {
    const rejected = spawnSync(process.execPath, [...base, ...args], { encoding: "utf8" })
    assert.equal(rejected.status, 2)
    assert.match(rejected.stderr, /--timeout/)
  }
  const result = spawnSync(process.execPath, [...base, "--trust", "--timeout", "1"], {
    encoding: "utf8"
  })
  assert.equal(result.status, 1)
  assert.match(result.stdout, /1000ms/)
  assert.match(result.stdout, /Repaired 1 names/)
  assert.ok(Object.hasOwn(snapshot(root), "data/Classes.json"))
})
