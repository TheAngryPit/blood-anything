import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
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
  if (process.env.TEST_PAUSE) {
    const marker = process.env.TEST_PAUSE;
    fs.writeFileSync(marker, prefix);
    const deadline = Date.now() + 15000;
    while (!fs.existsSync(marker + '.resume')) {
      if (Date.now() > deadline) process.exit(19);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    fs.writeFileSync(marker + '.done', String(fs.existsSync(prefix)));
  }
  const dest = prefix + '/lib/node_modules/@vincentkoc/blood-anything';
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (prefix !== fs.realpathSync(process.env.TEST_PREFIX)) {
    fs.cpSync(process.env.TEST_PACKAGE, dest, { recursive: true, dereference: false });
    fs.rmSync(dest + '/.blood-anything-update-receipt.json',{force:true});
  }
  const pkg = dest + '/package.json';
  const data = JSON.parse(fs.readFileSync(pkg));
  data.version = process.env.TEST_LATEST;
  fs.writeFileSync(pkg, JSON.stringify(data));
  if (process.env.TEST_FAIL_AFTER_PROMOTION === '1' || process.env.TEST_MISSING_UPDATE === '1') {
    fs.copyFileSync(dest + '/bin/blood-anything.mjs',dest + '/bin/real.mjs');
    const lines = [
      '#!' + process.execPath,
      "import { realpathSync } from 'node:fs';",
      "import { fileURLToPath } from 'node:url';",
      "const location = realpathSync(fileURLToPath(new URL('../', import.meta.url)));",
      "if (process.argv.includes('--version')) console.log(process.env.TEST_LATEST);",
      "else if (process.env.TEST_MISSING_UPDATE === '1' || location === realpathSync(process.env.TEST_PACKAGE)) { console.log(JSON.stringify({error:'post-promotion failure'})); process.exitCode = 2; }",
      "else await import('./real.mjs');"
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
    HOME: base,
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
  return { prefix, dir, base, env, call, calls };
}

function nextBoot(base, env, sequence = 2) {
  const bootHook = join(base, "boot.mjs");
  writeFileSync(
    bootHook,
    `
import fs from "node:fs";
import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const boot = "00000000-0000-4000-8000-00000000000${sequence}";
const read = fs.readFileSync, spawn = child.spawnSync;
fs.readFileSync = (file, ...args) =>
  file === "/proc/sys/kernel/random/boot_id" ? boot : read(file, ...args);
child.spawnSync = (cmd, args, opts) =>
  cmd === "/usr/sbin/sysctl" && args[1] === "kern.bootsessionuuid"
    ? { status: 0, stdout: boot } : spawn(cmd, args, opts);
syncBuiltinESMExports();
`,
  );
  env.NODE_OPTIONS = '--import="' + bootHook + '"';
}

for (const rollback of [false, true]) {
  test(
    "first launch after reboot " +
      (rollback
        ? "restores the exact update offline"
        : "confirms the installed update offline"),
    (t) => {
      const { prefix, base, dir, env, call, calls } = installation(t);
      const saved = join(base, "previous");
      if (rollback) cpSync(dir, saved, { recursive: true });
      const result = call("update", "--manager", "npm", "--prefix", prefix);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const { receipt } = JSON.parse(result.stdout);
      const before = calls();
      if (rollback) {
        renameSync(dir, join(base, "dropped"));
        renameSync(saved, dir);
        env.TEST_LATEST = "0.9.0";
      }
      const launch = () => {
        const first = call("--version");
        assert.equal(first.status, 0, first.stderr);
        assert.deepEqual(JSON.parse(first.stdout), {
          status: "OK",
          version: "0.3.0",
        });
      };
      nextBoot(base, env);
      launch();
      launch();
      assert.deepEqual(calls(), before);
      if (rollback) {
        assert.equal(call("update", "--confirm", receipt).status, 2);
        env.HOME = join(base, "other-home");
        mkdirSync(env.HOME);
        assert.equal(call("update", "--confirm", receipt).status, 2);
        writeFileSync(join(env.HOME, ".local"), "unavailable");
        const check = call("update", "--check");
        assert.equal(check.status, 0, check.stderr);
        assert.equal(JSON.parse(check.stdout).durability, "pending");
        assert.deepEqual(
          calls()
            .slice(before.length)
            .map(([op]) => op),
          ["view"],
        );
        env.HOME = base;
        nextBoot(base, env, 3);
        const afterCheck = calls();
        launch();
        assert.deepEqual(calls(), afterCheck);
      }
      const check = JSON.parse(call("update", "--check").stdout);
      assert.equal(check.receipt, receipt);
      assert.equal(check.durability, "confirmed");
      assert.equal(call("update", "--confirm", receipt).status, 0);
    },
  );
}

test("a failed offline repair waits until another boot to try again", (t) => {
  const { prefix, base, dir, env, call, calls } = installation(t);
  const saved = join(base, "previous");
  cpSync(dir, saved, { recursive: true });
  const result = call("update", "--manager", "npm", "--prefix", prefix);
  assert.equal(result.status, 0, result.stdout);
  renameSync(dir, join(base, "dropped"));
  renameSync(saved, dir);
  const before = calls();
  nextBoot(base, env);
  const hook = join(base, "failure.mjs");
  writeFileSync(
    hook,
    `
 import fs from "node:fs";
 import {syncBuiltinESMExports} from "node:module";
 fs.cpSync=()=>{throw new Error("simulated storage failure")};
 syncBuiltinESMExports();
 `,
  );
  const boot = env.NODE_OPTIONS;
  env.NODE_OPTIONS += ' --import="' + hook + '"';
  const first = call("--version");
  assert.match(first.stderr, /simulated storage failure/);
  assert.equal(JSON.parse(first.stdout).version, "0.2.0");
  env.NODE_OPTIONS = boot;
  assert.equal(JSON.parse(call("--version").stdout).version, "0.2.0");
  nextBoot(base, env, 3);
  assert.equal(JSON.parse(call("--version").stdout).version, "0.3.0");
  assert.deepEqual(calls(), before);
});

test("cancelling the pending receipt keeps a deliberate rollback", (t) => {
  const { prefix, base, dir, env, call } = installation(t);
  const saved = join(base, "previous");
  cpSync(dir, saved, { recursive: true });
  const location = join(base, "private-state");
  mkdirSync(location, { mode: 0o700 });
  symlinkSync(location, join(base, ".local"), "dir");
  const result = call("update", "--manager", "npm", "--prefix", prefix);
  assert.equal(result.status, 0, result.stdout);
  const { receipt } = JSON.parse(result.stdout);
  assert.equal(call("update", "--cancel-recovery", "0".repeat(32)).status, 2);
  const cancel = call("update", "--cancel-recovery", receipt);
  assert.equal(cancel.status, 0, cancel.stdout);
  assert.equal(JSON.parse(cancel.stdout).cancelled, receipt);
  renameSync(dir, join(base, "dropped"));
  renameSync(saved, dir);
  nextBoot(base, env);
  assert.equal(JSON.parse(call("--version").stdout).version, "0.2.0");
});

for (const layout of [
  "missing",
  "group-writable",
  "read-only",
  "snapshot denied",
]) {
  test(
    layout + " state directory leaves explicit receipt verification usable",
    (t) => {
      const { prefix, base, call, env } = installation(t);
      if (layout === "missing") env.HOME = join(base, "missing");
      else if (layout === "read-only" || layout === "snapshot denied") {
        const hook = join(base, "denied.mjs");
        writeFileSync(
          hook,
          `
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
const operation = "${layout === "read-only" ? "mkdirSync" : "cpSync"}";
const original = fs[operation];
fs[operation] = (...args) => {
  if (String(args[operation === "mkdirSync" ? 0 : 1]).startsWith(fs.realpathSync(process.env.HOME) + "/.local/"))
    throw Object.assign(new Error("state unavailable"), {code:"EROFS"});
  return original(...args);
};
syncBuiltinESMExports();
`,
        );
        env.NODE_OPTIONS = '--import="' + hook + '"';
      } else {
        mkdirSync(join(base, ".local"));
        chmodSync(join(base, ".local"), 0o770);
      }
      const result = call("update", "--manager", "npm", "--prefix", prefix);
      assert.equal(result.status, 0, result.stdout);
      const report = JSON.parse(result.stdout);
      assert.equal(report.automatic_recovery, "unavailable");
      assert.equal(
        realpathSync(join(prefix, "bin/blood-anything")),
        join(
          realpathSync(prefix),
          "lib/node_modules/@vincentkoc/blood-anything/bin/blood-anything.mjs",
        ),
      );
      nextBoot(base, env);
      assert.equal(call("update", "--confirm", report.receipt).status, 0);
    },
  );
}

test("a later boot never overwrites an unrelated version with a cached update", (t) => {
  const { prefix, dir, base, call, calls, env } = installation(t);
  const result = call("update", "--manager", "npm", "--prefix", prefix);
  assert.equal(result.status, 0, result.stderr);
  const file = join(dir, "package.json");
  const manifest = JSON.parse(readFileSync(file));
  manifest.version = "0.5.0";
  writeFileSync(file, JSON.stringify(manifest));
  const before = calls();
  nextBoot(base, env);
  assert.equal(JSON.parse(call("--version").stdout).version, "0.5.0");
  assert.deepEqual(calls(), before);
  assert.deepEqual(JSON.parse(readFileSync(file)), manifest);
});

test("a damaged recovery copy never replaces the working command", (t) => {
  const { prefix, dir, base, call, calls, env } = installation(t);
  const saved = join(base, "previous");
  cpSync(dir, saved, { recursive: true });
  const result = call("update", "--manager", "npm", "--prefix", prefix);
  assert.equal(result.status, 0, result.stderr);
  const home = join(base, ".local");
  const snapshots = readdirSync(home, { recursive: true }).filter((p) =>
    p.endsWith("bin/blood-anything.mjs"),
  );
  assert.equal(snapshots.length, 1);
  writeFileSync(join(home, snapshots[0]), "damaged");
  renameSync(dir, join(base, "dropped"));
  renameSync(saved, dir);
  const before = calls();
  nextBoot(base, env);
  const first = call("--version");
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).version, "0.2.0");
  assert.match(first.stderr, /snapshot|copy/i);
  assert.deepEqual(calls(), before);
});

test("a second explicit update before reboot replaces the pending target", (t) => {
  const { prefix, base, call, env } = installation(t);
  const update = () => call("update", "--manager", "npm", "--prefix", prefix);
  const first = update();
  assert.equal(first.status, 0, first.stdout);
  env.TEST_LATEST = "0.4.0";
  const second = update();
  assert.equal(second.status, 0, second.stdout);
  nextBoot(base, env);
  assert.equal(JSON.parse(call("--version").stdout).version, "0.4.0");
  const check = JSON.parse(call("update", "--check").stdout);
  assert.equal(check.receipt, JSON.parse(second.stdout).receipt);
  assert.equal(check.durability, "confirmed");
});

test("an update receipt requires another boot and the exact installed files, offline", (t) => {
  const { prefix, base, dir, env, call, calls } = installation(t);
  const saved = join(base, "saved");
  cpSync(dir, saved, { recursive: true });
  const update = () => call("update", "--manager", "npm", "--prefix", prefix);
  const result = update();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const { receipt, durability, next_command } = JSON.parse(result.stdout);
  assert.equal(durability, "pending");
  assert.match(receipt, /^[0-9a-f]{32}$/);
  assert.equal(next_command, "blood-anything update --confirm " + receipt);
  assert.equal(JSON.parse(call("update", "--check").stdout).receipt, receipt);
  assert.equal(JSON.parse(update().stdout).receipt, receipt);
  const before = calls();
  const confirm = (token = receipt, ...args) =>
    call("update", "--confirm", token, ...args);
  assert.equal(confirm().status, 2);
  nextBoot(base, env);
  assert.equal(confirm("bad").status, 2);
  assert.equal(confirm("0".repeat(32)).status, 2);
  assert.equal(confirm(receipt, "--check").status, 2);
  const expected = {
    status: "OK",
    installed: "0.3.0",
    durability: "confirmed",
    receipt,
  };
  assert.deepEqual(JSON.parse(confirm().stdout), expected);
  const file = join(dir, "bin", "blood-anything.mjs");
  const data = readFileSync(file);
  writeFileSync(file, Buffer.concat([data, Buffer.from("\n")]));
  assert.match(JSON.parse(confirm().stdout).error, /files do not match/);
  writeFileSync(file, data);
  assert.deepEqual(JSON.parse(confirm().stdout), expected);
  renameSync(dir, join(base, "new"));
  renameSync(saved, dir);
  assert.equal(confirm().status, 2);
  assert.deepEqual(calls(), before);
});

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
  const { receipt, durability, next_command, ...installed } = JSON.parse(
    result.stdout,
  );
  assert.deepEqual(installed, {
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

for (const phase of [
  "staging",
  "backup",
  "launcher rollback",
  "promotion",
  "rollback",
  "commit",
  "reboot",
  ...(process.platform === "darwin" ? ["legacy reboot"] : []),
]) {
  test(`recovers through the public command after SIGKILL during ${phase}`, (t) => {
    const { prefix, base, env, dir } = installation(t);
    const bin = join(prefix, "bin/blood-anything");
    const hook = join(base, "interrupt.mjs");
    writeFileSync(
      hook,
      `
import fs from "node:fs";
import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const phase = process.env.KILL_PHASE;
const interrupt = () => process.kill(process.pid, "SIGKILL");
const spawn = child.spawnSync;
child.spawnSync = (command, args, options) => {
  if (phase === "staging" && args.includes("install")) interrupt();
  return spawn(command, args, options);
};
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  const committing = phase === "commit" && to === process.env.TEST_BIN &&
    fs.readlinkSync(to).endsWith("/.blood-anything-update.lock/recovery.mjs");
  rename(from, to);
  if (phase === "backup" && from === process.env.TEST_PACKAGE) interrupt();
  if (phase === "promotion" && to === process.env.TEST_PACKAGE) interrupt();
  if (committing) interrupt();
};
syncBuiltinESMExports();
`,
    );
    const args = ["update", "--manager", "npm", "--prefix", prefix, "--json"];
    const dirPath = realpathSync(dir);
    const interrupt = (point) =>
      spawnSync(process.execPath, ["--import", hook, bin, ...args], {
        env: {
          ...env,
          KILL_PHASE: point,
          TEST_PACKAGE: dirPath,
          TEST_BIN: realpathSync(prefix) + "/bin/blood-anything",
        },
        cwd: base,
        encoding: "utf8",
      });
    const killed = interrupt(
      phase === "rollback"
        ? "promotion"
        : phase.endsWith("reboot") || phase === "launcher rollback"
          ? "backup"
          : phase,
    );
    assert.equal(killed.signal, "SIGKILL", killed.stdout + killed.stderr);
    if (phase === "launcher rollback") {
      assert.equal(existsSync(dir), false);
      const owner = JSON.parse(
        readFileSync(
          join(
            prefix,
            "lib/node_modules/.blood-anything-update.lock/owner.json",
          ),
          "utf8",
        ),
      );
      unlinkSync(bin);
      symlinkSync(owner.link, bin);
      nextBoot(base, env);
    }
    if (phase.endsWith("reboot")) {
      const lock = join(prefix, "lib/node_modules/.blood-anything-update.lock");
      const file = join(lock, "owner.json");
      const owner = JSON.parse(readFileSync(file, "utf8"));
      nextBoot(base, env);
      const stale = {
        pid: process.pid,
        boot: "00000000-0000-4000-8000-000000000001",
      };
      if (phase === "legacy reboot") {
        delete owner.volume;
      } else if (process.platform === "darwin") {
        const refuse = (metadata) => {
          writeFileSync(file, JSON.stringify(metadata));
          const result = spawnSync(bin, ["--version"], {
            cwd: base,
            env,
            encoding: "utf8",
          });
          assert.equal(result.status, 2, result.stdout);
          assert.match(result.stderr, /identity|volume/i);
          assert.equal(
            realpathSync(bin),
            realpathSync(join(lock, "recovery.mjs")),
          );
        };
        refuse({
          ...owner,
          ...stale,
          volume: "00000000-0000-4000-8000-000000000003",
        });
        for (const entry of [owner.lock, owner.original, owner.staged])
          entry.dev++;
        refuse({ ...owner, ...stale, volume: undefined });
        refuse({
          ...owner,
          ...stale,
          boot: "00000000-0000-4000-8000-000000000002",
        });
        refuse({
          ...owner,
          ...stale,
          lock: { ...owner.lock, ino: owner.lock.ino + 1 },
        });
      }
      writeFileSync(file, JSON.stringify({ ...owner, ...stale }));
      writeFileSync(join(lock, "recovery-claim-0"), JSON.stringify(stale));
    }
    if (phase === "rollback") {
      const again = interrupt("backup");
      assert.equal(again.signal, "SIGKILL", again.stdout + again.stderr);
    }
    const invoke = (...argv) => {
      const result = spawnSync(bin, argv, { cwd: base, env, encoding: "utf8" });
      assert.equal(
        result.status,
        0,
        String(result.error ?? result.stderr) + result.stdout,
      );
      return result.stdout.trim();
    };
    assert.equal(invoke("--version"), phase === "commit" ? "0.3.0" : "0.2.0");
    assert.equal(
      realpathSync(bin),
      join(
        realpathSync(prefix),
        "lib/node_modules/.blood-anything-launcher/bin/blood-anything",
      ),
    );
    assert.equal(JSON.parse(invoke(...args)).installed, "0.3.0");
    assert.equal(
      JSON.parse(invoke("update", "--check", "--json")).installed,
      "0.3.0",
    );
  });
}

test("leaves a surviving npm install alone after SIGKILL and recovers when it exits", async (t) => {
  const { base, prefix, env, call } = installation(t);
  const marker = join(base, "writing");
  const args = ["update", "--manager", "npm", "--prefix", prefix];
  const child = spawn(join(prefix, "bin/blood-anything"), args, {
    cwd: base,
    env: { ...env, TEST_PAUSE: marker },
    stdio: "ignore",
  });
  const exit = once(child, "exit");
  const waitFor = async (path) => {
    for (let i = 0; i < 400 && !existsSync(path); i++) await delay(25);
    assert.ok(existsSync(path), path);
  };
  let busy;
  try {
    await waitFor(marker);
    child.kill("SIGKILL");
    assert.equal((await exit)[1], "SIGKILL");
    busy = call(...args);
  } finally {
    writeFileSync(marker + ".resume", "");
  }
  await waitFor(marker + ".done");
  assert.equal(readFileSync(marker + ".done", "utf8"), "true");
  assert.equal(busy.status, 2);
  assert.match(JSON.parse(busy.stdout).error, /npm|pending/);
  let retry;
  for (let i = 0; i < 20; i++) {
    retry = call(...args);
    if (retry.status === 0) break;
    await delay(50);
  }
  assert.equal(retry.status, 0, retry.stdout);
  assert.equal(JSON.parse(retry.stdout).installed, "0.3.0");
});

test("refuses a command that depends on a package alias before switching", (t) => {
  const { prefix, dir, call, calls } = installation(t);
  const bin = join(prefix, "bin/blood-anything");
  symlinkSync("bin/blood-anything.mjs", join(dir, "alias"));
  unlinkSync(bin);
  symlinkSync(join(dir, "alias"), bin);
  const result = call("update", "--manager", "npm", "--prefix", prefix);
  assert.equal(result.status, 2);
  assert.match(JSON.parse(result.stdout).error, /direct link/);
  assert.equal(
    calls().some(([op]) => op === "install"),
    false,
  );
});

test("a failed flush of the promoted package cannot report success", (t) => {
  const { base, dir, prefix, env, call } = installation(t);
  const hook = join(base, "fail-flush.mjs");
  writeFileSync(
    hook,
    `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const rename = fs.renameSync;
const flush = fs.fsyncSync;
let promoted = false;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (to === process.env.DEST && !from.endsWith("/previous")) promoted = true;
};
fs.fsyncSync = (fd) => {
  if (promoted) {
    promoted = false;
    throw new Error("simulated disk flush failure");
  }
  flush(fd);
};
syncBuiltinESMExports();
`,
  );
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      hook,
      join(prefix, "bin/blood-anything"),
      "update",
      "--manager",
      "npm",
      "--prefix",
      prefix,
      "--json",
    ],
    { env: { ...env, DEST: realpathSync(dir) }, cwd: base, encoding: "utf8" },
  );
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(JSON.parse(result.stdout).error, /simulated disk flush failure/);
  assert.equal(JSON.parse(call("update", "--check").stdout).installed, "0.2.0");
  assert.equal(
    call("update", "--manager", "npm", "--prefix", prefix).status,
    0,
  );
});
function independentInstallation(
  t,
  { download = false, managed = false, offline = false } = {},
) {
  const item = installation(t);
  const { base, prefix, dir, env, call } = item;
  const recovery = join(base, "recovery volume");
  mkdirSync(recovery, { mode: 0o700 });
  const candidate = join(base, "candidate");
  cpSync(dir, candidate, { recursive: true });
  env.TEST_PACKAGE = candidate;
  const launcher = join(candidate, "cli/update-launcher.mjs");
  writeFileSync(launcher, readFileSync(launcher, "utf8") + "\n");
  const legacy = join(base, "legacy");
  writeFileSync(
    join(dir, "bin/blood-anything.mjs"),
    `#!/usr/bin/env node
import { main } from "../cli/main.mjs";
process.exitCode = await main(process.argv.slice(2));
`,
  );
  cpSync(dir, legacy, { recursive: true });
  const result = call(
    "update",
    "--manager",
    "npm",
    "--prefix",
    prefix,
    ...(managed ? [] : ["--recovery-dir", recovery]),
    ...(offline ? ["--offline-recovery"] : []),
    ...(download ? ["--allow-recovery-download"] : []),
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const { receipt } = JSON.parse(result.stdout);
  const launch = (...args) =>
    spawnSync(
      join(managed ? prefix : recovery, "bin/blood-anything"),
      [...args, "--json"],
      {
        cwd: base,
        env,
        encoding: "utf8",
        timeout: 20000,
      },
    );
  function rollback() {
    renameSync(dir, join(base, "lost"));
    renameSync(legacy, dir);
    if (!managed) {
      env.HOME = join(base, "empty-home");
      mkdirSync(env.HOME);
    }
    nextBoot(base, env);
    assert.equal(JSON.parse(call("--version").stdout).version, "0.2.0");
  }
  function loseCopy() {
    const saved = managed ? join(base, ".local") : recovery;
    const copies = readdirSync(saved, { recursive: true }).filter((p) =>
      p.endsWith("/snapshot"),
    );
    assert.equal(copies.length, 1);
    renameSync(join(saved, copies[0]), join(base, "lost-copy"));
  }
  return { ...item, launch, receipt, rollback, loseCopy, recovery };
}

for (const download of [false, true]) {
  test(
    "independent launcher recovers a hookless CLI " +
      (download ? "with only the pinned npm package" : "offline"),
    (t) => {
      const { launch, receipt, rollback, loseCopy, calls, base, env } =
        independentInstallation(t, { download });
      const before = calls().length;
      rollback();
      if (download) loseCopy();
      const first = launch("--version");
      assert.equal(first.status, 0, first.stderr);
      assert.deepEqual(
        JSON.parse(first.stdout),
        { status: "OK", version: "0.3.0" },
        first.stderr,
      );
      assert.equal(JSON.parse(launch("--version").stdout).version, "0.3.0");
      const requests = calls().slice(before);
      assert.deepEqual(
        requests.map((a) => a[0]),
        download ? ["install"] : [],
      );
      if (download) {
        assert.ok(requests[0].includes("@vincentkoc/blood-anything@0.3.0"));
        assert.ok(requests[0].includes("--ignore-scripts"));
      }
      assert.equal(launch("update", "--confirm", receipt).status, 2);
      nextBoot(base, env, 3);
      assert.equal(JSON.parse(launch("--version").stdout).version, "0.3.0");
      const check = JSON.parse(launch("update", "--check").stdout);
      assert.equal(check.receipt, receipt);
      assert.equal(check.durability, "confirmed");
    },
  );
}

test("an explicit recovery directory stays offline without permission", (t) => {
  const { rollback, loseCopy, launch, calls } = independentInstallation(t);
  const before = calls();
  rollback();
  loseCopy();
  const run = launch("--version");
  assert.equal(JSON.parse(run.stdout).version, "0.2.0");
  assert.deepEqual(calls(), before);
});

test("a different npm payload is refused once per boot and remains retryable", (t) => {
  const { rollback, loseCopy, launch, calls, base, env } =
    independentInstallation(t, { download: true });
  rollback();
  loseCopy();
  const before = calls().length;
  const file = join(env.TEST_PACKAGE, "extra");
  writeFileSync(file, "changed");
  const first = launch("--version");
  assert.equal(JSON.parse(first.stdout).version, "0.2.0");
  unlinkSync(file);
  assert.equal(JSON.parse(launch("--version").stdout).version, "0.2.0");
  assert.equal(calls().length, before + 1);
  nextBoot(base, env, 3);
  assert.equal(JSON.parse(launch("--version").stdout).version, "0.3.0");
  assert.equal(calls().length, before + 2);
});

test("cancelling through the independent launcher preserves a deliberate rollback", (t) => {
  const { rollback, launch, receipt, calls } = independentInstallation(t, {
    download: true,
  });
  const cancel = launch("update", "--cancel-recovery", receipt);
  assert.equal(cancel.status, 0, cancel.stdout + cancel.stderr);
  const before = calls();
  rollback();
  assert.equal(JSON.parse(launch("--version").stdout).version, "0.2.0");
  assert.deepEqual(calls(), before);
});

test("an independent launcher never replaces an existing unrelated command", (t) => {
  const { base, prefix, call } = installation(t);
  const recovery = join(base, "existing");
  mkdirSync(recovery, { mode: 0o700 });
  mkdirSync(join(recovery, "bin"));
  const existing = join(recovery, "bin/blood-anything");
  writeFileSync(existing, "keep");
  assert.equal(
    call(
      "update",
      "--manager",
      "npm",
      "--prefix",
      prefix,
      "--recovery-dir",
      recovery,
    ).status,
    2,
  );
  assert.equal(readFileSync(existing, "utf8"), "keep");
  assert.equal(JSON.parse(call("--version").stdout).version, "0.2.0");
});

for (const mode of ["saved", "missing", "offline"]) {
  test(
    "normal npm command after hookless rollback with " + mode + " recovery",
    (t) => {
      const {
        launch,
        receipt,
        rollback,
        loseCopy,
        calls,
        base,
        env,
        prefix,
        dir,
      } = independentInstallation(t, {
        managed: true,
        offline: mode === "offline",
      });
      const before = calls().length;
      rollback();
      if (mode !== "saved") loseCopy();
      for (let i = 0; i < 2; i++) {
        const result = launch("--version");
        assert.equal(result.status, 0, result.stderr);
        assert.equal(
          JSON.parse(result.stdout).version,
          mode === "offline" ? "0.2.0" : "0.3.0",
          result.stderr,
        );
      }
      const requests = calls().slice(before);
      assert.deepEqual(
        requests.map(([op]) => op),
        mode === "missing" ? ["install"] : [],
      );
      if (mode === "missing") {
        assert.ok(requests[0].includes("@vincentkoc/blood-anything@0.3.0"));
        assert.ok(requests[0].includes("--ignore-scripts"));
      }
      if (mode === "offline") return;
      nextBoot(base, env, 3);
      assert.equal(JSON.parse(launch("--version").stdout).version, "0.3.0");
      const check = JSON.parse(launch("update", "--check").stdout);
      assert.equal(check.receipt, receipt);
      assert.equal(check.durability, "confirmed");
      assert.equal(
        realpathSync(join(prefix, "bin/blood-anything")),
        realpathSync(join(dir, "bin/blood-anything.mjs")),
      );
    },
  );
}

test("the normal npm command stays usable if private state disappears", (t) => {
  const { base, env, launch, calls } = independentInstallation(t, {
    managed: true,
  });
  const before = calls();
  renameSync(join(base, ".local"), join(base, "removed-state"));
  nextBoot(base, env);
  const run = launch("--version");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).version, "0.3.0");
  assert.deepEqual(calls(), before);
});

test("the normal command can update again and cancel the new receipt", (t) => {
  const { env, prefix, receipt, launch, base, calls } = independentInstallation(
    t,
    { managed: true },
  );
  env.TEST_LATEST = "0.4.0";
  const update = launch("update", "--manager", "npm", "--prefix", prefix);
  assert.equal(update.status, 0, update.stdout + update.stderr);
  const next = JSON.parse(update.stdout);
  assert.equal(next.installed, "0.4.0");
  assert.notEqual(next.receipt, receipt);
  const stale = launch("update", "--cancel-recovery", receipt);
  assert.equal(stale.status, 2, stale.stderr);
  assert.equal(JSON.parse(stale.stdout).status, "ERROR");
  const cancel = launch("update", "--cancel-recovery", next.receipt);
  assert.equal(cancel.status, 0, cancel.stdout + cancel.stderr);
  const before = calls();
  nextBoot(base, env);
  assert.equal(JSON.parse(launch("--version").stdout).version, "0.4.0");
  assert.deepEqual(calls(), before);
});

test("an older updater without managed link support leaves the original command intact", (t) => {
  const { dir, base, env, prefix, call } = installation(t);
  const candidate = join(base, "older");
  cpSync(dir, candidate, { recursive: true });
  env.TEST_PACKAGE = candidate;
  const file = join(candidate, "cli/update.mjs");
  writeFileSync(
    file,
    readFileSync(file, "utf8").replaceAll(
      '"offline-recovery"',
      '"older-option"',
    ),
  );
  const bin = join(prefix, "bin/blood-anything");
  const before = realpathSync(bin);
  const run = call("update", "--manager", "npm", "--prefix", prefix);
  assert.equal(run.status, 2, run.stdout);
  assert.match(JSON.parse(run.stdout).error, /failed staged verification/);
  assert.equal(realpathSync(bin), before);
  assert.equal(JSON.parse(call("--version").stdout).version, "0.2.0");
});

test("switching to external recovery still requires support for the active launcher", (t) => {
  const { launch, env, prefix, recovery } = independentInstallation(t, {
    managed: true,
  });
  const source = join(env.TEST_PACKAGE, "cli/update.mjs");
  writeFileSync(
    source,
    readFileSync(source, "utf8").replaceAll(
      '"offline-recovery"',
      '"older-option"',
    ),
  );
  env.TEST_LATEST = "0.4.0";
  const result = launch(
    "update",
    "--manager",
    "npm",
    "--prefix",
    prefix,
    "--recovery-dir",
    recovery,
  );
  assert.equal(result.status, 2, result.stdout);
  assert.match(JSON.parse(result.stdout).error, /failed staged verification/);
  assert.equal(JSON.parse(launch("--version").stdout).version, "0.3.0");
});

for (const lost of [false, true]) {
  test(
    "another update after HOME moves with " +
      (lost ? "missing" : "available") +
      " original state",
    (t) => {
      const { launch, env, prefix, base } = independentInstallation(t, {
        managed: true,
      });
      env.HOME = join(base, "moved");
      mkdirSync(env.HOME);
      if (lost) renameSync(join(base, ".local"), join(base, "removed"));
      env.TEST_LATEST = "0.4.0";
      const result = launch("update", "--manager", "npm", "--prefix", prefix);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.installed, "0.4.0");
      assert.equal(report.automatic_recovery, undefined);
      nextBoot(base, env);
      assert.equal(JSON.parse(launch("--version").stdout).version, "0.4.0");
      assert.equal(launch("update", "--confirm", report.receipt).status, 0);
    },
  );
}

test("a damaged recovery pointer does not block the public command or manual confirmation", (t) => {
  const { launch, base, env, receipt, calls, prefix } = independentInstallation(
    t,
    {
      managed: true,
    },
  );
  const state = join(base, ".local");
  const pointers = readdirSync(state, { recursive: true }).filter((p) =>
    p.endsWith("/independent-state/state.json"),
  );
  assert.equal(pointers.length, 1);
  writeFileSync(join(state, pointers[0]), "{");
  nextBoot(base, env);
  const before = calls();
  const result = launch("--version");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).version, "0.3.0");
  assert.equal(launch("update", "--confirm", receipt).status, 0);
  assert.deepEqual(calls(), before);
  env.TEST_LATEST = "0.4.0";
  const update = launch("update", "--manager", "npm", "--prefix", prefix);
  assert.equal(update.status, 0, update.stdout + update.stderr);
  assert.equal(JSON.parse(update.stdout).installed, "0.4.0");
});

test("switching to external recovery retires the previous managed receipt", (t) => {
  const { launch, env, prefix, recovery, receipt, base } =
    independentInstallation(t, { managed: true });
  env.TEST_LATEST = "0.4.0";
  const result = launch(
    "update",
    "--manager",
    "npm",
    "--prefix",
    prefix,
    "--recovery-dir",
    recovery,
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const next = JSON.parse(result.stdout);
  assert.equal(launch("update", "--cancel-recovery", receipt).status, 2);
  const cancel = spawnSync(
    next.recovery_command,
    ["update", "--cancel-recovery", next.receipt, "--json"],
    { cwd: base, env, encoding: "utf8" },
  );
  assert.equal(cancel.status, 0, cancel.stdout + cancel.stderr);
  assert.equal(JSON.parse(cancel.stdout).cancelled, next.receipt);
});

test("manual confirmation does not need a trusted snapshot folder", (t) => {
  const { launch, base, env, receipt, calls } = independentInstallation(t, {
    managed: true,
  });
  const state = join(base, ".local");
  const dirs = readdirSync(state, { recursive: true }).filter((p) =>
    p.endsWith("/independent-state"),
  );
  assert.equal(dirs.length, 1);
  chmodSync(join(state, dirs[0]), 0o755);
  nextBoot(base, env);
  const before = calls();
  const result = launch("update", "--confirm", receipt);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).receipt, receipt);
  assert.deepEqual(calls(), before);
});
