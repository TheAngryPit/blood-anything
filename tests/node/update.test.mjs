import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  renameSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { project } from "./fixture.mjs";
import { root } from "../../cli/system.mjs";

function installation(
  t,
  {
    linked = false,
    current = "0.2.0",
    latest = "0.3.0",
    tamper = false,
    missingUpdate = false,
    failAfterPromotion = false,
  } = {},
) {
  const { base } = project(t);
  const prefix = join(base, "prefix"),
    modules = join(prefix, "lib/node_modules"),
    dir = join(modules, "@vincentkoc/blood-anything"),
    fake = join(base, "fake"),
    log = join(base, "npm.log");
  mkdirSync(join(modules, "@vincentkoc"), { recursive: true });
  mkdirSync(fake);
  const contents = linked ? join(base, "development") : dir;
  mkdirSync(contents);
  cpSync(join(root, "cli"), join(contents, "cli"), { recursive: true });
  cpSync(join(root, "bin"), join(contents, "bin"), { recursive: true });
  symlinkSync(
    join(root, "node_modules"),
    join(contents, "node_modules"),
    "dir",
  );
  const pkg = JSON.parse(readFileSync(join(root, "package.json")));
  pkg.version = current;
  writeFileSync(join(contents, "package.json"), JSON.stringify(pkg));
  if (linked) symlinkSync(contents, dir, "dir");
  mkdirSync(join(prefix, "bin"));
  symlinkSync(
    join(dir, "bin/blood-anything.mjs"),
    join(prefix, "bin/blood-anything"),
  );
  writeFileSync(
    join(fake, "npm"),
    `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TEST_NPM_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'root') {
  console.log(process.env.TEST_MODULES);
} else if (args[0] === 'view') {
  console.log(JSON.stringify(process.env.TEST_LATEST));
} else if (args[0] === 'install') {
  const prefix = args[args.indexOf('--prefix') + 1];
  const dest = prefix + '/lib/node_modules/@vincentkoc/blood-anything';
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (prefix !== fs.realpathSync(process.env.TEST_PREFIX)) {
    fs.cpSync(process.env.TEST_PACKAGE, dest, { recursive: true, dereference: false });
  }
  const pkg = dest + '/package.json';
  const data = JSON.parse(fs.readFileSync(pkg));
  data.version = process.env.TEST_LATEST;
  fs.writeFileSync(pkg, JSON.stringify(data));
  if (process.env.TEST_FAIL_AFTER_PROMOTION === '1' || process.env.TEST_MISSING_UPDATE === '1') {
    const lines = [
      '#!' + process.execPath,
      "import { realpathSync } from 'node:fs';",
      "import { fileURLToPath } from 'node:url';",
      "const location = realpathSync(fileURLToPath(new URL('../', import.meta.url)));",
      "if (process.argv.includes('--version')) console.log(process.env.TEST_LATEST);",
      "else if (process.env.TEST_MISSING_UPDATE === '1' || location === realpathSync(process.env.TEST_PACKAGE)) { console.log(JSON.stringify({error:'post-promotion failure'})); process.exitCode = 2; }",
      "else console.log(JSON.stringify({status:'OK', installed:process.env.TEST_LATEST}));"
    ];
    fs.writeFileSync(dest + '/bin/blood-anything.mjs', lines.join('\\n') + '\\n', { mode: 0o755 });
  }
  if (process.env.TEST_TAMPER === '1') {
    const bin = process.env.TEST_PREFIX + '/bin/blood-anything';
    fs.unlinkSync(bin);
    fs.symlinkSync(pkg, bin);
  }
} else {
  process.exit(1);
}
`,
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    PATH: fake + ":" + process.env.PATH,
    TEST_NPM_LOG: log,
    TEST_MODULES: modules,
    TEST_LATEST: latest,
    TEST_PACKAGE: contents,
    TEST_PREFIX: prefix,
    TEST_TAMPER: tamper ? "1" : "0",
    TEST_MISSING_UPDATE: missingUpdate ? "1" : "0",
    TEST_FAIL_AFTER_PROMOTION: failAfterPromotion ? "1" : "0",
  };
  const call = (...args) =>
    spawnSync(
      process.execPath,
      [join(dir, "bin/blood-anything.mjs"), ...args, "--json"],
      { env, cwd: base, encoding: "utf8" },
    );
  const calls = () => {
    try {
      return readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
    } catch {
      return [];
    }
  };
  return { prefix, dir, base, call, calls };
}

test("explicit npm update is limited to the running installation and verifies the result", (t) => {
  const { prefix, call, calls, base } = installation(t);
  writeFileSync(join(base, "sentinel"), "unchanged");
  const check = JSON.parse(call("update", "--check").stdout);
  assert.equal(check.installed, "0.2.0");
  assert.equal(check.npm_latest, "0.3.0");
  const view = calls().find((args) => args[0] === "view");
  for (const arg of [
    "@vincentkoc/blood-anything@latest",
    "--registry=https://registry.npmjs.org/",
    "--@vincentkoc:registry=https://registry.npmjs.org/",
  ])
    assert.ok(view.includes(arg));
  const result = call("update", "--manager", "npm", "--prefix", prefix);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    status: "OK",
    installed: "0.3.0",
    previous: "0.2.0",
    changed: true,
  });
  const after = call("update", "--check");
  assert.equal(after.status, 0, after.stdout + after.stderr);
  assert.equal(JSON.parse(after.stdout).installed, "0.3.0");
  const install = calls().find((args) => args[0] === "install");
  for (const arg of [
    "--global",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--registry=https://registry.npmjs.org/",
    "--@vincentkoc:registry=https://registry.npmjs.org/",
    "@vincentkoc/blood-anything@0.3.0",
  ])
    assert.ok(install.includes(arg));
  assert.notEqual(
    install[install.indexOf("--prefix") + 1],
    realpathSync(prefix),
  );
  assert.equal(readFileSync(join(base, "sentinel"), "utf8"), "unchanged");
});

test("unsupported managers, linked installs, wrong prefixes and downgrades never install", (t) => {
  const item = installation(t, { linked: true });
  assert.equal(
    item.call("update", "--manager", "npm", "--prefix", item.prefix).status,
    2,
  );
  assert.equal(
    item.call("update", "--manager", "brew", "--prefix", item.prefix).status,
    2,
  );
  assert.equal(
    item.call("update", "--manager", "npm", "--prefix", "relative").status,
    2,
  );
  assert.equal(
    item.calls().some((args) => args[0] === "install"),
    false,
  );
  const newer = installation(t, { current: "0.4.0" });
  const result = newer.call(
    "update",
    "--manager",
    "npm",
    "--prefix",
    newer.prefix,
  );
  assert.equal(result.status, 0, result.stdout);
  assert.equal(JSON.parse(result.stdout).changed, false);
  assert.equal(
    newer.calls().some((args) => args[0] === "install"),
    false,
  );
});

test("refuses an intermediate scope link and a different command before installing", (t) => {
  const linked = installation(t);
  const scope = join(linked.prefix, "lib/node_modules/@vincentkoc");
  const outside = join(linked.base, "outside-scope");
  renameSync(scope, outside);
  symlinkSync(outside, scope, "dir");
  assert.equal(
    linked.call("update", "--manager", "npm", "--prefix", linked.prefix).status,
    2,
  );
  assert.equal(
    linked.calls().some((args) => args[0] === "install" || args[0] === "view"),
    false,
  );

  const replaced = installation(t);
  const bin = join(replaced.prefix, "bin/blood-anything");
  unlinkSync(bin);
  const other = join(replaced.base, "other-command");
  writeFileSync(other, "different");
  symlinkSync(other, bin);
  assert.equal(
    replaced.call("update", "--manager", "npm", "--prefix", replaced.prefix)
      .status,
    2,
  );
  assert.equal(
    replaced
      .calls()
      .some((args) => args[0] === "install" || args[0] === "view"),
    false,
  );
});

test("refuses success if the command target changes during installation", (t) => {
  const item = installation(t, { tamper: true });
  const result = item.call(
    "update",
    "--manager",
    "npm",
    "--prefix",
    item.prefix,
  );
  assert.equal(result.status, 2);
  assert.match(
    JSON.parse(result.stdout).error,
    /updated command does not point/,
  );
});

test("rejects a target without update before replacing the running installation", (t) => {
  const item = installation(t, { missingUpdate: true });
  const result = item.call(
    "update",
    "--manager",
    "npm",
    "--prefix",
    item.prefix,
  );
  assert.equal(result.status, 2);
  assert.match(
    JSON.parse(result.stdout).error,
    /target 0.3.0 failed staged verification; current installation unchanged/,
  );
  const check = item.call("update", "--check");
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.equal(JSON.parse(check.stdout).installed, "0.2.0");
});

test("restores the original installation when post-promotion verification fails", (t) => {
  const item = installation(t, { failAfterPromotion: true });
  const result = item.call(
    "update",
    "--manager",
    "npm",
    "--prefix",
    item.prefix,
  );
  assert.equal(result.status, 2);
  assert.match(JSON.parse(result.stdout).error, /post-promotion failure/);
  const check = item.call("update", "--check");
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.equal(JSON.parse(check.stdout).installed, "0.2.0");
});

test("refuses an update while another update or recovery holds the lock", (t) => {
  const item = installation(t);
  mkdirSync(join(item.prefix, "lib/node_modules/.blood-anything-update.lock"));
  const result = item.call(
    "update",
    "--manager",
    "npm",
    "--prefix",
    item.prefix,
  );
  assert.equal(result.status, 2);
  assert.match(JSON.parse(result.stdout).error, /another update or recovery/);
  assert.equal(
    item.calls().some((args) => args[0] === "install"),
    false,
  );
  assert.equal(
    JSON.parse(item.call("update", "--check").stdout).installed,
    "0.2.0",
  );
});
