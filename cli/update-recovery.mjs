#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const stat = (p) => lstatSync(p, { throwIfNoEntry: false });
const same = (s, id) => s && id && s.dev === id.dev && s.ino === id.ino;
const id = (s) => ({ dev: s.dev, ino: s.ino });
const insist = (condition, message) => {
  if (!condition) throw new Error(message);
};
const live = (pid) => {
  try {
    process.kill(pid, 0);
    if (process.platform === "linux") {
      // An unreaped child still has a PID but can no longer write to staging.
      const status = readFileSync("/proc/" + pid + "/stat", "utf8");
      if (status.startsWith(") Z ", status.lastIndexOf(")"))) return false;
    }
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    return true;
  }
};

function paths(prefix) {
  const modules = join(prefix, "lib/node_modules");
  return {
    modules,
    lock: join(modules, ".blood-anything-update.lock"),
    packageDir: join(modules, "@vincentkoc/blood-anything"),
    bin: join(prefix, "bin/blood-anything"),
  };
}
function readState(lock) {
  const file = join(lock, "owner.json");
  insist(
    stat(lock)?.isDirectory() && stat(file)?.isFile(),
    "another update or recovery is pending (unknown lock)",
  );
  const state = JSON.parse(readFileSync(file, "utf8"));
  insist(
    state.format === 1 &&
      Number.isSafeInteger(state.pid) &&
      state.pid > 0 &&
      typeof state.prefix === "string" &&
      paths(state.prefix).lock === lock &&
      typeof state.link === "string" &&
      state.original &&
      state.lock,
    "unknown update lock metadata",
  );
  insist(same(stat(lock), state.lock), "update lock identity changed");
  return state;
}
function writeState(lock, state) {
  const temp = join(lock, "owner.next");
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
  renameSync(temp, join(lock, "owner.json"));
}
function replaceBin(bin, target, expected) {
  const current = stat(bin);
  insist(
    current?.isSymbolicLink() && readlinkSync(bin) === expected,
    "command link changed during update",
  );
  const temp = join(
    dirname(bin),
    ".blood-anything-link-" +
      process.pid +
      "-" +
      Math.random().toString(36).slice(2),
  );
  try {
    symlinkSync(target, temp);
    renameSync(temp, bin);
  } finally {
    rmSync(temp, { force: true });
  }
}
function retire(lock, modules) {
  const temp = mkdtempSync(join(modules, ".blood-anything-retired-"));
  try {
    renameSync(lock, join(temp, "owned"));
    rmSync(temp, { recursive: true, force: true });
  } catch (error) {
    throw new Error("could not retire update state at " + temp, {
      cause: error,
    });
  }
}
export function retireUpdate(lock, prefix) {
  retire(lock, paths(prefix).modules);
}
export function acquireUpdate(prefix, original, link) {
  const { modules, lock } = paths(prefix);
  const temp = mkdtempSync(join(modules, ".blood-anything-stage-"));
  try {
    const state = {
      format: 1,
      pid: process.pid,
      prefix,
      original: id(original),
      link,
      lock: id(stat(temp)),
    };
    writeFileSync(join(temp, "owner.json"), JSON.stringify(state), {
      mode: 0o600,
      flag: "wx",
    });
    copyFileSync(fileURLToPath(import.meta.url), join(temp, "recovery.mjs"));
    chmodSync(join(temp, "recovery.mjs"), 0o700);
    // This directory is nonempty, so another conforming publisher cannot replace it.
    insist(!stat(lock), "another update or recovery is pending at " + lock);
    renameSync(temp, lock);
    return lock;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
export function armUpdate(lock, staged) {
  const state = readState(lock);
  insist(state.pid === process.pid, "update lock owner changed");
  const p = paths(state.prefix);
  state.staged = id(staged);
  writeState(lock, state);
  replaceBin(p.bin, join(lock, "recovery.mjs"), state.link);
}
export function restoreBin(lock) {
  const state = readState(lock);
  const p = paths(state.prefix);
  replaceBin(p.bin, state.link, join(lock, "recovery.mjs"));
}
function claimLock(lock, mode) {
  let state = readState(lock);
  const allowed = () =>
    mode === "worker"
      ? live(state.pid)
      : mode === "own"
        ? state.pid === process.pid
        : !live(state.pid);
  insist(allowed(), "another update or recovery is pending at " + lock);
  const originalLock = state.lock;
  const originalOwner = state.pid;
  const candidate = join(
    lock,
    "claim-candidate-" +
      process.pid +
      "-" +
      Math.random().toString(36).slice(2),
  );
  writeFileSync(candidate, String(process.pid), { flag: "wx", mode: 0o600 });
  let claim;
  try {
    for (let index = 0; ; index++) {
      claim = join(lock, "recovery-claim-" + index);
      try {
        linkSync(candidate, claim);
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const existing = stat(claim);
        insist(existing?.isFile(), "unknown recovery claim");
        const pidText = readFileSync(claim, "utf8");
        insist(/^[1-9][0-9]*$/.test(pidText), "unknown recovery claim");
        insist(
          !live(Number(pidText)),
          "another recovery is pending at " + claim,
        );
      }
    }
  } finally {
    rmSync(candidate, { force: true });
  }
  state = readState(lock);
  insist(
    same(stat(lock), originalLock) &&
      same(state.lock, originalLock) &&
      state.pid === originalOwner,
    "update lock changed during recovery",
  );
  insist(allowed(), "another update or recovery is pending at " + lock);
  return state;
}
export function recoverUpdate(lock, own = false) {
  const state = claimLock(lock, own ? "own" : "recovery");
  const p = paths(state.prefix),
    backup = join(lock, "previous"),
    rejected = join(lock, "rejected");
  const bin = stat(p.bin);
  insist(bin?.isSymbolicLink(), "command link changed during recovery");
  const link = readlinkSync(p.bin),
    recovery = join(lock, "recovery.mjs");
  insist(
    link === state.link || link === recovery,
    "command link changed during recovery",
  );
  let current = stat(p.packageDir),
    previous = stat(backup);
  if (previous && same(current, state.staged) && link === state.link) {
    insist(same(previous, state.original), "backup identity changed");
    retire(lock, p.modules);
    return;
  }
  if (previous) {
    insist(same(previous, state.original), "backup identity changed");
    if (current) {
      insist(
        same(current, state.staged) && !stat(rejected),
        "installation changed during recovery",
      );
      renameSync(p.packageDir, rejected);
    }
    renameSync(backup, p.packageDir);
    current = stat(p.packageDir);
  }
  insist(
    same(current, state.original),
    "original installation unavailable during recovery",
  );
  if (link === recovery) replaceBin(p.bin, state.link, recovery);
  retire(lock, p.modules);
}
export function recoverPending(prefix) {
  const { lock } = paths(prefix);
  if (stat(lock)) recoverUpdate(lock);
}

const self = fileURLToPath(import.meta.url);
if (
  process.argv[1] &&
  stat(process.argv[1]) &&
  realpathSync(process.argv[1]) === self
) {
  try {
    const lock = dirname(self);
    if (process.argv[1] === self && process.argv[2] === "install") {
      const prefix = process.argv[3],
        target = process.argv[4];
      insist(
        dirname(prefix) === lock && stat(prefix)?.isDirectory(),
        "invalid npm staging prefix",
      );
      insist(/^\d+\.\d+\.\d+$/.test(target), "invalid npm target");
      claimLock(lock, "worker");
      // Keep the claimed PID until npm exits, even if the updater is killed.
      process.chdir(prefix);
      process.execve(
        "/usr/bin/env",
        [
          "env",
          "npm",
          "install",
          "--global",
          "--prefix",
          prefix,
          "--registry=https://registry.npmjs.org/",
          "--@vincentkoc:registry=https://registry.npmjs.org/",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "@vincentkoc/blood-anything@" + target,
        ],
        process.env,
      );
    } else {
      const state = readState(lock);
      recoverUpdate(lock);
      const result = spawnSync(
        join(state.prefix, "bin/blood-anything"),
        process.argv.slice(2),
        { stdio: "inherit" },
      );
      if (result.error) throw result.error;
      process.exitCode = result.status ?? 1;
    }
  } catch (error) {
    console.error("blood-anything recovery failed: " + error.message);
    process.exitCode = 2;
  }
}
