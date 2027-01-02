import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  cpSync,
  copyFileSync,
  chmodSync,
  mkdirSync,
  rmSync,
  openSync,
  readSync,
  readFileSync,
  readdirSync,
  lstatSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import {
  acquireUpdate,
  armUpdate,
  bootId,
  durableRename,
  recoverPending,
  recoverUpdate,
  replaceBin,
  restoreBin,
  syncAncestors,
  syncPath,
  syncTree,
  retireUpdate,
} from "./update-recovery.mjs";
import { ensure, readJson, root, run, version } from "./system.mjs";

const name = "@vincentkoc/blood-anything";
const registry = "--registry=https://registry.npmjs.org/";
const scopeRegistry = "--@vincentkoc:registry=https://registry.npmjs.org/";

const markerName = ".blood-anything-update-receipt.json";
const receiptPattern = /^[0-9a-f]{32}$/;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function packageReceipt(dir, { nonce, boot, prefix, version }) {
  const hash = createHash("sha256").update(
    JSON.stringify([nonce, boot, prefix, version]),
  );
  const buffer = Buffer.allocUnsafe(65536);
  function visit(relative) {
    const path = join(dir, relative);
    const info = lstatSync(path);
    const record = (kind, data) =>
      hash.update(JSON.stringify([relative, kind, info.mode & 0o777, data]));
    if (info.isSymbolicLink()) return record("link", readlinkSync(path));
    if (info.isDirectory()) {
      record("dir", null);
      for (const name of readdirSync(path).sort()) {
        if (!relative && name === markerName) continue;
        visit(join(relative, name));
      }
      return;
    }
    ensure(info.isFile(), "unsupported file in update");
    const file = createHash("sha256");
    const fd = openSync(path, "r");
    try {
      let n;
      while ((n = readSync(fd, buffer, 0, buffer.length, null)))
        file.update(buffer.subarray(0, n));
    } finally {
      closeSync(fd);
    }
    record("file", file.digest("hex"));
  }
  visit("");
  return hash.digest("hex").slice(0, 32);
}

function marker(dir, expectedVersion = version) {
  const path = join(dir, markerName);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return null;
  ensure(info.isFile(), "invalid update receipt marker");
  const value = readJson(path);
  ensure(
    value.schema === 1 &&
      typeof value.nonce === "string" &&
      receiptPattern.test(value.nonce) &&
      typeof value.receipt === "string" &&
      typeof value.boot === "string" &&
      receiptPattern.test(value.receipt) &&
      uuidPattern.test(value.boot) &&
      (value.repairBoot === undefined ||
        (typeof value.repairBoot === "string" &&
          uuidPattern.test(value.repairBoot))) &&
      typeof value.prefix === "string" &&
      isAbsolute(value.prefix) &&
      value.version === expectedVersion,
    "invalid update receipt marker",
  );
  return value;
}
function automaticConfirmed(value) {
  let current;
  try {
    current = currentAutomatic(value.prefix);
  } catch {
    return false;
  }
  if (!current) return false;
  const { state } = current;
  return (
    state.confirmed === true &&
    state.receipt === value.receipt &&
    packageReceipt(realpathSync(root), state) === state.receipt
  );
}
function pending(value) {
  if (automaticConfirmed(value))
    return { durability: "confirmed", receipt: value.receipt };

  return {
    durability: "pending",
    receipt: value.receipt,
    next_command: "blood-anything update --confirm " + value.receipt,
  };
}
function confirm(receipt) {
  ensure(
    typeof receipt === "string" && receiptPattern.test(receipt),
    "invalid update receipt",
  );
  const packageDir = realpathSync(root);
  const prefix = resolve(packageDir, "../../../..");
  ensure(
    packageDir === join(prefix, "lib/node_modules/@vincentkoc/blood-anything"),
    "not an npm global installation",
  );
  const packageStat = lstatSync(packageDir);
  const installed = readJson(join(packageDir, "package.json"));
  ensure(
    packageStat.isDirectory() &&
      installed.name === name &&
      installed.version === version,
    "installation identity changed",
  );
  const bin = join(prefix, "bin/blood-anything");
  const expected = join(packageDir, "bin/blood-anything.mjs");
  const link = commandLink(prefix, expected);
  const lock = join(prefix, "lib/node_modules/.blood-anything-update.lock");
  ensure(
    !lstatSync(lock, { throwIfNoEntry: false }),
    "update or recovery is pending",
  );
  const value = marker(packageDir);
  ensure(
    value && value.receipt === receipt && value.prefix === prefix,
    "update receipt does not match this installation",
  );
  const currentBoot = bootId();
  ensure(
    currentBoot && currentBoot !== value.boot,
    "confirmation requires a different, identifiable boot",
  );
  ensure(
    currentBoot !== value.repairBoot,
    "confirmation requires a different boot after automatic recovery",
  );
  ensure(
    packageReceipt(packageDir, value) === receipt,
    "installed files do not match update receipt",
  );
  const current = lstatSync(packageDir);
  ensure(
    current.dev === packageStat.dev &&
      current.ino === packageStat.ino &&
      !lstatSync(lock, { throwIfNoEntry: false }) &&
      readlinkSync(bin) === link,
    "installation changed during confirmation",
  );
  return { status: "OK", installed: version, durability: "confirmed", receipt };
}

function automaticDirectory(prefix, create = false) {
  if (process.env.BLOOD_ANYTHING_RECOVERY_DIR && !create)
    return independentBase(
      process.env.BLOOD_ANYTHING_RECOVERY_DIR,
      prefix,
      false,
    );
  if (!lstatSync(homedir(), { throwIfNoEntry: false })) return null;
  const home = realpathSync(homedir());

  let path = home;
  for (const component of [".local", "state", "blood-anything", "update"]) {
    path = join(path, component);
    if (!lstatSync(path, { throwIfNoEntry: false })) {
      if (!create) return null;
      mkdirSync(path, { mode: 0o700 });
      syncPath(dirname(path));
    }
    if (component === ".local" || component === "state")
      path = realpathSync(path);
    const entry = lstatSync(path);
    if (
      !entry.isDirectory() ||
      entry.uid !== process.getuid() ||
      entry.mode & 0o022
    )
      return null;
  }
  const base = path;
  ensure(
    realpathSync(base) === base &&
      base !== join(prefix, "lib/node_modules/@vincentkoc/blood-anything") &&
      base !== join(prefix, "lib/node_modules/.blood-anything-update.lock") &&
      !base.startsWith(
        join(prefix, "lib/node_modules/@vincentkoc/blood-anything") + "/",
      ) &&
      !base.startsWith(
        join(prefix, "lib/node_modules/.blood-anything-update.lock") + "/",
      ),
    "automatic state must be outside the package and update lock",
  );
  return join(base, createHash("sha256").update(prefix).digest("hex"));
}
function stateFile(dir, value, file = "state.json") {
  const tmp = join(dir, "state.next-" + randomBytes(8).toString("hex"));
  try {
    writeFileSync(tmp, Buffer.isBuffer(value) ? value : JSON.stringify(value), {
      flag: "wx",
      mode: 0o600,
    });
    if (file === "config.json") chmodSync(tmp, 0o644);
    syncPath(tmp);
    durableRename(tmp, join(dir, file));
  } finally {
    rmSync(tmp, { force: true });
  }
}
function markerDigest(dir) {
  const path = join(dir, markerName);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return null;
  ensure(info.isFile(), "invalid prior update marker");
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
function readAutomatic(dir, prefix) {
  const stat = lstatSync(dir);
  ensure(
    stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077),
    "unsafe automatic update state",
  );
  const file = join(dir, "state.json");
  const f = lstatSync(file);
  ensure(
    f.isFile() && f.uid === process.getuid() && !(f.mode & 0o077),
    "unsafe automatic update record",
  );
  const state = readJson(file);
  ensure(
    state.schema === 1 &&
      state.prefix === prefix &&
      typeof state.previous === "string" &&
      /^\d+\.\d+\.\d+$/.test(state.previous) &&
      typeof state.receipt === "string" &&
      receiptPattern.test(state.receipt) &&
      typeof state.nonce === "string" &&
      receiptPattern.test(state.nonce) &&
      typeof state.boot === "string" &&
      uuidPattern.test(state.boot) &&
      typeof state.version === "string" &&
      /^\d+\.\d+\.\d+$/.test(state.version) &&
      typeof state.previousHash === "string" &&
      receiptPattern.test(state.previousHash) &&
      (state.previousMarker === null ||
        /^[0-9a-f]{64}$/.test(state.previousMarker)) &&
      (!state.attemptBoot || uuidPattern.test(state.attemptBoot)) &&
      (state.confirmed === undefined || state.confirmed === true) &&
      (state.allowDownload === undefined ||
        typeof state.allowDownload === "boolean"),
    "invalid automatic update record",
  );
  return state;
}
function currentAutomatic(prefix, externalBase) {
  let base = externalBase;
  if (!base && !process.env.BLOOD_ANYTHING_RECOVERY_DIR) {
    const managed = join(prefix, "lib/node_modules/.blood-anything-launcher");
    if (lstatSync(managed, { throwIfNoEntry: false }))
      base = independentBase(managed, prefix, false, null, false);
  }
  base ||= automaticDirectory(prefix);
  if (!base || !lstatSync(base, { throwIfNoEntry: false })) return null;
  const b = lstatSync(base);
  ensure(
    b.isDirectory() && b.uid === process.getuid() && !(b.mode & 0o077),
    "unsafe automatic update state",
  );
  const file = join(base, "state.json");
  const f = lstatSync(file, { throwIfNoEntry: false });
  if (!f) return null;
  ensure(
    f.isFile() && f.uid === process.getuid() && !(f.mode & 0o077),
    "unsafe automatic update pointer",
  );
  const pointer = readJson(file);
  ensure(
    typeof pointer.receipt === "string" && receiptPattern.test(pointer.receipt),
    "invalid automatic update pointer",
  );
  if (pointer.cancelled === true) return null;
  const dir = join(base, pointer.receipt);
  const state = readAutomatic(dir, prefix);
  ensure(state.receipt === pointer.receipt, "automatic update pointer changed");
  return { base, dir, state };
}
function independentBase(
  path,
  prefix,
  create = true,
  statePath = null,
  requireState = true,
) {
  ensure(isAbsolute(path), "recovery directory must be absolute");
  const stat = lstatSync(path);
  const expectedManaged = join(
    prefix,
    "lib/node_modules/.blood-anything-launcher",
  );
  ensure(
    stat.isDirectory() &&
      stat.uid === process.getuid() &&
      !(stat.mode & (path === expectedManaged ? 0o022 : 0o077)),
    "recovery directory must be private and owned by the caller",
  );
  const dir = realpathSync(path);
  const managed = dir === expectedManaged;
  ensure(
    dir !== prefix &&
      (managed || !dir.startsWith(prefix + "/")) &&
      !prefix.startsWith(dir + "/"),
    "recovery directory must be a physical directory outside the npm prefix",
  );
  const configPath = join(dir, "config.json");
  const configInfo = lstatSync(configPath, { throwIfNoEntry: false });
  let launcherHash;
  if (configInfo) {
    ensure(
      configInfo.isFile() &&
        configInfo.uid === process.getuid() &&
        !(configInfo.mode & 0o022),
      "unsafe recovery configuration",
    );
    const config = readJson(configPath);
    launcherHash = config.launcherHash;
    ensure(
      (config.schema === 1 || config.schema === 2) &&
        config.prefix === prefix &&
        (config.schema !== 1 ||
          (!(stat.mode & 0o077) && !(configInfo.mode & 0o077))) &&
        (config.schema !== 2 || managed) &&
        (config.schema !== 2 ||
          (isAbsolute(config.stateBase) &&
            (!statePath || config.stateBase === statePath))),
      "recovery directory belongs to another prefix",
    );
  } else {
    ensure(create, "recovery configuration is missing");
    ensure(readdirSync(dir).length === 0, "recovery directory must be empty");
    const source = join(root, "cli/update-launcher.mjs");
    launcherHash = createHash("sha256")
      .update(readFileSync(source))
      .digest("hex");
    writeFileSync(
      configPath,
      JSON.stringify(
        statePath
          ? { schema: 2, prefix, launcherHash, stateBase: statePath }
          : { schema: 1, prefix, launcherHash },
      ),
      {
        flag: "wx",
        mode: statePath ? 0o644 : 0o600,
      },
    );
    syncPath(configPath);
    mkdirSync(join(dir, "bin"), { mode: statePath ? 0o755 : 0o700 });
    copyFileSync(source, join(dir, "bin/blood-anything"));
    chmodSync(join(dir, "bin/blood-anything"), statePath ? 0o755 : 0o700);
    syncPath(join(dir, "bin/blood-anything"));
    syncPath(join(dir, "bin"));
    syncPath(dir);
  }
  const bin = join(dir, "bin/blood-anything");
  ensure(
    lstatSync(bin).isFile() &&
      createHash("sha256").update(readFileSync(bin)).digest("hex") ===
        launcherHash,
    "recovery launcher is missing or changed",
  );
  const config = readJson(configPath);
  const base = config.schema === 2 ? config.stateBase : join(dir, "state");
  if (!create && !requireState) return base;
  const baseInfo = lstatSync(base, { throwIfNoEntry: false });
  if (!baseInfo) {
    ensure(create, "recovery state directory is missing");
    mkdirSync(base, { mode: 0o700 });
    syncPath(dir);
  } else
    ensure(
      baseInfo.isDirectory() &&
        baseInfo.uid === process.getuid() &&
        !(baseInfo.mode & 0o077),
      "unsafe recovery state directory",
    );
  return base;
}
function prepareManagedLauncher(prefix, statePath) {
  const modules = join(prefix, "lib/node_modules");
  const target = join(modules, ".blood-anything-launcher");
  if (!lstatSync(target, { throwIfNoEntry: false })) {
    const temp = mkdtempSync(join(modules, ".blood-anything-launcher-stage-"));
    try {
      chmodSync(temp, 0o755);
      mkdirSync(join(temp, "bin"), { mode: 0o755 });
      chmodSync(join(temp, "bin"), 0o755);
      const source = join(root, "cli/update-launcher.mjs");
      const launcherHash = createHash("sha256")
        .update(readFileSync(source))
        .digest("hex");
      writeFileSync(
        join(temp, "config.json"),
        JSON.stringify({
          schema: 2,
          prefix,
          launcherHash,
          stateBase: statePath,
        }),
        { flag: "wx", mode: 0o644 },
      );
      chmodSync(join(temp, "config.json"), 0o644);
      copyFileSync(source, join(temp, "bin/blood-anything"));
      chmodSync(join(temp, "bin/blood-anything"), 0o755);
      syncTree(temp);
      ensure(
        !lstatSync(target, { throwIfNoEntry: false }),
        "recovery launcher was created concurrently",
      );
      durableRename(temp, target);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  return target;
}
function commandLink(prefix, expected) {
  const bin = join(prefix, "bin/blood-anything");
  ensure(lstatSync(bin).isSymbolicLink(), "command is not a symbolic link");
  const link = readlinkSync(bin);
  const target = realpathSync(bin);
  ensure(
    lstatSync(resolve(dirname(bin), link)).isFile(),
    "command must be a direct link",
  );
  if (target !== expected) {
    const dir = dirname(dirname(target));
    ensure(
      dir === join(prefix, "lib/node_modules/.blood-anything-launcher") &&
        target === join(dir, "bin/blood-anything"),
      "unexpected command link",
    );
    independentBase(dir, prefix, false, null, false);
  }
  return link;
}
function restoreNpmCommand(prefix) {
  const bin = join(prefix, "bin/blood-anything");
  const managed = join(
    prefix,
    "lib/node_modules/.blood-anything-launcher/bin/blood-anything",
  );
  if (readlinkSync(bin) === managed)
    replaceBin(
      bin,
      "../lib/node_modules/@vincentkoc/blood-anything/bin/blood-anything.mjs",
      managed,
    );
}
function prepareIndependent(automatic, prefix, path) {
  ensure(
    automatic &&
      automatic.base === independentBase(path, prefix, false, automatic.base),
    "invalid recovery state",
  );
  const runtime = join(automatic.dir, "runtime");
  mkdirSync(runtime, { mode: 0o700 });
  mkdirSync(join(runtime, "cli"), { mode: 0o700 });
  for (const file of ["update.mjs", "update-recovery.mjs", "system.mjs"]) {
    copyFileSync(join(root, "cli", file), join(runtime, "cli", file));
  }
  copyFileSync(join(root, "package.json"), join(runtime, "package.json"));
  syncTree(runtime);
  syncPath(automatic.dir);
}
export function cancelIndependent(prefix, externalBase, receipt) {
  prefix = realpathSync(prefix);
  const dir = join(prefix, "lib/node_modules/@vincentkoc/blood-anything");
  const bin = join(prefix, "bin/blood-anything");
  ensure(
    realpathSync(dir) === dir &&
      commandLink(prefix, join(dir, "bin/blood-anything.mjs")),
    "unexpected command link",
  );
  const lock = acquireUpdate(prefix, lstatSync(dir), readlinkSync(bin));
  try {
    const current = currentAutomatic(prefix, externalBase);
    ensure(
      current && !current.state.confirmed && current.state.receipt === receipt,
      "no matching pending recovery",
    );
    stateFile(current.base, { receipt, cancelled: true });
    rmSync(current.dir, { recursive: true, force: true });
    syncPath(current.base);
    restoreNpmCommand(prefix);
    return {
      status: "OK",
      installed: readJson(join(dir, "package.json")).version,
      cancelled: receipt,
    };
  } finally {
    retireUpdate(lock, prefix);
  }
}
function prepareAutomatic(
  prefix,
  packageDir,
  stagedDir,
  value,
  externalBase,
  allowDownload,
) {
  const base = externalBase || automaticDirectory(prefix, true);
  if (!base) return null;
  if (!lstatSync(base, { throwIfNoEntry: false }))
    mkdirSync(base, { mode: 0o700 });
  const b = lstatSync(base);
  ensure(
    b.isDirectory() && b.uid === process.getuid() && !(b.mode & 0o077),
    "unsafe automatic update state",
  );
  const dir = join(base, value.receipt);
  mkdirSync(dir, { mode: 0o700 });
  try {
    const state = {
      ...value,
      previous: version,
      allowDownload: !!allowDownload,
      previousHash: packageReceipt(packageDir, value),
      previousMarker: markerDigest(packageDir),
    };
    cpSync(stagedDir, join(dir, "snapshot"), {
      recursive: true,
      dereference: false,
      verbatimSymlinks: true,
      errorOnExist: true,
      force: false,
    });
    ensure(
      packageReceipt(join(dir, "snapshot"), state) === state.receipt,
      "automatic snapshot changed",
    );
    syncTree(join(dir, "snapshot"));
    stateFile(dir, state);
    syncPath(base);
    syncPath(dirname(base));
    return { base, dir, state };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
function discardInactiveSnapshot(automatic, prefix) {
  try {
    const active = currentAutomatic(prefix, automatic.base);
    if (!active || active.state.receipt !== automatic.state.receipt)
      rmSync(automatic.dir, { recursive: true, force: true });
  } catch {
    return;
  }
}
function prunePreviousSnapshots(automatic, prefix) {
  for (const name of readdirSync(automatic.base)) {
    if (!receiptPattern.test(name) || name === automatic.state.receipt)
      continue;
    const old = join(automatic.base, name);
    try {
      const state = readAutomatic(old, prefix);
      if (state.receipt !== name) continue;
      rmSync(old, { recursive: true, force: true });
    } catch {
      continue;
    }
  }
  syncPath(automatic.base);
}
export function automaticRecovery(options = {}) {
  const packageDir = options.prefix
    ? realpathSync(
        join(options.prefix, "lib/node_modules/@vincentkoc/blood-anything"),
      )
    : realpathSync(root);
  const prefix = options.prefix
    ? realpathSync(options.prefix)
    : resolve(packageDir, "../../../..");
  const installedVersion = options.prefix
    ? readJson(join(packageDir, "package.json")).version
    : version;
  if (
    packageDir !== join(prefix, "lib/node_modules/@vincentkoc/blood-anything")
  )
    return false;
  const current = currentAutomatic(prefix, options.externalBase);
  if (!current) return false;
  const lockPath = join(prefix, "lib/node_modules/.blood-anything-update.lock");
  if (lstatSync(lockPath, { throwIfNoEntry: false })) {
    try {
      recoverPending(prefix);
    } catch (error) {
      if (
        /another update or recovery is pending|another recovery is pending/.test(
          error.message,
        )
      )
        return false;
      throw error;
    }
    return true;
  }
  if (current.state.confirmed) return false;
  const { dir, state } = current;
  const currentBoot = bootId();
  if (
    !currentBoot ||
    currentBoot === state.boot ||
    currentBoot === state.attemptBoot ||
    (installedVersion === state.version &&
      marker(packageDir, installedVersion)?.repairBoot === currentBoot)
  )
    return false;
  const installed = readJson(join(packageDir, "package.json"));
  ensure(
    installed.name === name && installed.version === installedVersion,
    "automatic update installation changed",
  );
  const bin = join(prefix, "bin/blood-anything");
  const expected = join(packageDir, "bin/blood-anything.mjs");
  commandLink(prefix, expected);
  if (installedVersion === state.version) {
    const markerValue = marker(packageDir, installedVersion);
    ensure(
      markerValue &&
        markerValue.receipt === state.receipt &&
        markerValue.nonce === state.nonce &&
        markerValue.boot === state.boot &&
        markerValue.prefix === prefix &&
        packageReceipt(packageDir, state) === state.receipt,
      "automatic update receipt does not match installed files",
    );
    const lock = acquireUpdate(
      prefix,
      lstatSync(packageDir),
      readlinkSync(bin),
    );
    try {
      const refreshed = currentAutomatic(prefix, options.externalBase);
      ensure(
        refreshed &&
          refreshed.dir === dir &&
          refreshed.state.receipt === state.receipt &&
          refreshed.state.attemptBoot === state.attemptBoot,
        "automatic update changed while confirming",
      );
      if (refreshed.state.confirmed) return false;
      ensure(
        packageReceipt(packageDir, state) === state.receipt,
        "automatic update installation changed",
      );
      const confirmedMarker = marker(packageDir, installedVersion);
      ensure(
        confirmedMarker &&
          confirmedMarker.receipt === state.receipt &&
          confirmedMarker.nonce === state.nonce &&
          confirmedMarker.boot === state.boot &&
          confirmedMarker.prefix === prefix,
        "automatic update receipt changed",
      );
      state.confirmed = true;
      stateFile(dir, state);
      rmSync(join(dir, "snapshot"), { recursive: true, force: true });
      syncPath(dir);
      restoreNpmCommand(prefix);
    } finally {
      retireUpdate(lock, prefix);
    }
    return false;
  }
  ensure(
    installedVersion === state.previous &&
      packageReceipt(packageDir, state) === state.previousHash &&
      markerDigest(packageDir) === state.previousMarker,
    "automatic update cannot replace changed installation",
  );
  const snapshot = join(dir, "snapshot");
  const snapshotInfo = lstatSync(snapshot, { throwIfNoEntry: false });
  if (snapshotInfo) {
    ensure(
      snapshotInfo.isDirectory() &&
        packageReceipt(snapshot, state) === state.receipt,
      "automatic update snapshot changed",
    );
    ensure(
      lstatSync(join(snapshot, markerName)).isFile(),
      "automatic update snapshot marker changed",
    );
    const saved = readJson(join(snapshot, markerName));
    ensure(
      saved.schema === 1 &&
        saved.receipt === state.receipt &&
        saved.nonce === state.nonce &&
        saved.boot === state.boot &&
        saved.prefix === prefix &&
        saved.version === state.version,
      "automatic update snapshot receipt changed",
    );
  } else {
    ensure(state.allowDownload, "automatic update snapshot is missing");
  }
  const snapshotMarker = {
    schema: 1,
    receipt: state.receipt,
    nonce: state.nonce,
    boot: state.boot,
    prefix,
    version: state.version,
  };
  const original = lstatSync(packageDir);
  const link = readlinkSync(bin);
  const staging = acquireUpdate(prefix, original, link);
  try {
    const refreshed = currentAutomatic(prefix, options.externalBase);
    ensure(
      refreshed &&
        refreshed.dir === dir &&
        refreshed.state.receipt === state.receipt &&
        !refreshed.state.confirmed &&
        refreshed.state.attemptBoot === state.attemptBoot,
      "automatic update changed while recovering",
    );
    state.attemptBoot = currentBoot;
    stateFile(dir, state);
    const staged = join(staging, "automatic");
    if (snapshotInfo) {
      cpSync(snapshot, staged, {
        recursive: true,
        dereference: false,
        verbatimSymlinks: true,
        errorOnExist: true,
        force: false,
      });
    } else {
      const npmPrefix = mkdtempSync(join(staging, "npm-"));
      run(
        process.execPath,
        [join(staging, "recovery.mjs"), "install", npmPrefix, state.version],
        { cwd: staging, timeout: 300000 },
      );
      const downloaded = join(
        npmPrefix,
        "lib/node_modules/@vincentkoc/blood-anything",
      );
      ensure(
        lstatSync(downloaded).isDirectory() &&
          realpathSync(downloaded) === downloaded,
        "downloaded package path changed unexpectedly",
      );
      ensure(
        !lstatSync(join(downloaded, markerName), { throwIfNoEntry: false }),
        "downloaded package contains a receipt marker",
      );
      ensure(
        packageReceipt(downloaded, state) === state.receipt,
        "downloaded package differs from update receipt",
      );
      durableRename(downloaded, staged);
    }
    ensure(
      packageReceipt(staged, state) === state.receipt,
      "automatic update copy changed",
    );
    writeFileSync(
      join(staged, markerName),
      JSON.stringify({ ...snapshotMarker, repairBoot: currentBoot }),
    );
    syncTree(staged);
    syncAncestors(staged, staging);
    syncTree(packageDir);
    const now = lstatSync(packageDir);
    ensure(
      now.dev === original.dev &&
        now.ino === original.ino &&
        packageReceipt(packageDir, state) === state.previousHash,
      "automatic update installation changed",
    );
    armUpdate(staging, lstatSync(staged));
    durableRename(packageDir, join(staging, "previous"));
    durableRename(staged, packageDir);
    ensure(
      packageReceipt(packageDir, state) === state.receipt,
      "automatic update verification failed",
    );
    restoreBin(staging);
    retireUpdate(staging, prefix);
  } catch (error) {
    if (lstatSync(staging, { throwIfNoEntry: false })) {
      try {
        recoverUpdate(staging, true);
      } catch (recovery) {
        throw new Error(
          error.message + "; automatic restoration failed at " + staging,
          { cause: recovery },
        );
      }
    }
    throw error;
  }
  return true;
}

function latest() {
  const value = JSON.parse(
    run("npm", [
      "view",
      name + "@latest",
      "version",
      "--json",
      registry,
      scopeRegistry,
    ]).toString(),
  );
  ensure(
    typeof value === "string" &&
      /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value),
    "invalid version returned by the npm registry",
  );
  return value;
}

export function update(_, flags = {}) {
  if (flags["cancel-recovery"] !== undefined) {
    ensure(
      !flags.check &&
        !flags["recovery-dir"] &&
        !flags["allow-recovery-download"] &&
        !flags["offline-recovery"] &&
        flags.confirm === undefined &&
        flags.manager === undefined &&
        flags.prefix === undefined,
      "--cancel-recovery must be used alone",
    );
    const receipt = flags["cancel-recovery"];
    const dir = realpathSync(root);
    const prefix = resolve(dir, "../../../..");
    ensure(
      dir === join(prefix, "lib/node_modules/@vincentkoc/blood-anything"),
      "not an npm global installation",
    );
    const bin = join(prefix, "bin/blood-anything");
    ensure(
      commandLink(prefix, join(dir, "bin/blood-anything.mjs")),
      "unexpected command link",
    );
    const lock = acquireUpdate(prefix, lstatSync(dir), readlinkSync(bin));
    try {
      const current = currentAutomatic(prefix);
      ensure(
        current &&
          !current.state.confirmed &&
          current.state.receipt === receipt,
        "no matching pending recovery",
      );
      stateFile(current.base, { receipt, cancelled: true });
      rmSync(current.dir, { recursive: true, force: true });
      syncPath(current.base);
      return { status: "OK", installed: version, cancelled: receipt };
    } finally {
      retireUpdate(lock, prefix);
    }
  }
  if (flags.confirm !== undefined) {
    ensure(
      !flags.check &&
        !flags["recovery-dir"] &&
        !flags["allow-recovery-download"] &&
        !flags["offline-recovery"] &&
        flags.manager === undefined &&
        flags.prefix === undefined,
      "--confirm cannot be combined with --check, --manager or --prefix",
    );
    return confirm(flags.confirm);
  }
  if (flags.check) {
    ensure(
      flags.manager === undefined &&
        flags.prefix === undefined &&
        !flags["recovery-dir"] &&
        !flags["allow-recovery-download"] &&
        !flags["offline-recovery"],
      "--check cannot be combined with --manager or --prefix",
    );
    const value = marker(root);
    return {
      status: "OK",
      installed: version,
      npm_latest: latest(),
      ...(value ? pending(value) : {}),
      source: "https://registry.npmjs.org/",
      note: "The registry version does not identify how this installation was installed.",
    };
  }
  ensure(
    process.platform !== "win32",
    "npm updates are supported on macOS and Linux only",
  );
  ensure(
    flags.manager === "npm" && flags.prefix && isAbsolute(flags.prefix),
    "use update --check or update --manager npm --prefix ABSOLUTE_PREFIX",
  );
  const prefix = realpathSync(flags.prefix);
  let externalBase = null;
  const modules = run("npm", ["root", "--global", "--prefix", prefix])
    .toString()
    .trim();
  ensure(
    isAbsolute(modules),
    "npm did not report an absolute global package directory",
  );
  const modulesDir = realpathSync(modules);
  ensure(
    modulesDir === join(prefix, "lib", "node_modules"),
    "npm package directory differs from the selected physical prefix",
  );
  const packageDir = join(modulesDir, "@vincentkoc", "blood-anything");
  ensure(
    lstatSync(packageDir).isDirectory(),
    "refusing a linked or missing installation",
  );
  const originalStat = lstatSync(packageDir);
  const originalDir = realpathSync(packageDir);
  ensure(
    originalDir === join(modulesDir, "@vincentkoc", "blood-anything"),
    "refusing a linked installation path",
  );
  ensure(
    originalDir === realpathSync(root),
    "the running CLI is not installed in the selected prefix",
  );
  const bin = join(prefix, "bin", "blood-anything");
  const expectedBin = join(originalDir, "bin", "blood-anything.mjs");
  let originalLink = commandLink(prefix, expectedBin);
  const initialLink = originalLink;
  const installed = readJson(join(packageDir, "package.json"));
  ensure(
    installed.name === name && installed.version === version,
    "the installation identity changed",
  );
  recoverPending(prefix);
  ensure(
    /^\d+\.\d+\.\d+$/.test(version),
    "automatic update only supports stable versions",
  );
  const target = latest();
  ensure(
    /^\d+\.\d+\.\d+$/.test(target),
    "automatic update only supports stable versions",
  );
  const previous = version.split(".").map(BigInt),
    next = target.split(".").map(BigInt);
  const newer = next.some(
    (part, i) =>
      part > previous[i] && next.slice(0, i).every((n, j) => n === previous[j]),
  );
  if (!newer) {
    const value = marker(packageDir);
    ensure(
      !value || value.prefix === prefix,
      "update receipt does not match this installation",
    );
    return {
      status: "OK",
      installed: version,
      npm_latest: target,
      changed: false,
      ...(value ? pending(value) : {}),
    };
  }
  ensure(
    !(flags["allow-recovery-download"] && flags["offline-recovery"]),
    "--allow-recovery-download and --offline-recovery cannot be combined",
  );
  let independentDir;
  if (flags["recovery-dir"]) {
    independentDir = flags["recovery-dir"];
    externalBase = independentBase(flags["recovery-dir"], prefix);
  } else {
    try {
      const homeBase = automaticDirectory(prefix, true);
      if (homeBase) {
        if (!lstatSync(homeBase, { throwIfNoEntry: false }))
          mkdirSync(homeBase, { mode: 0o700 });
        const owner = lstatSync(homeBase);
        ensure(
          owner.isDirectory() &&
            owner.uid === process.getuid() &&
            !(owner.mode & 0o077),
          "unsafe automatic update state",
        );
        independentDir = prepareManagedLauncher(
          prefix,
          join(homeBase, "independent-state"),
        );
        let configured = independentBase(
          independentDir,
          prefix,
          false,
          null,
          false,
        );
        const preferred = join(homeBase, "independent-state");
        if (
          configured !== preferred &&
          !lstatSync(configured, { throwIfNoEntry: false })
        ) {
          const config = readJson(join(independentDir, "config.json"));
          ensure(
            config.schema === 2 && config.stateBase === configured,
            "recovery configuration changed",
          );
          stateFile(
            independentDir,
            { ...config, stateBase: preferred },
            "config.json",
          );
          configured = preferred;
        }
        externalBase = independentBase(
          independentDir,
          prefix,
          true,
          configured,
        );
        const target = join(independentDir, "bin/blood-anything");
        if (realpathSync(bin) !== target) {
          replaceBin(bin, target, originalLink);
          originalLink = target;
        }
      }
    } catch (error) {
      if (!["EACCES", "EROFS", "EPERM"].includes(error.code)) throw error;
      externalBase = null;
      independentDir = null;
    }
  }
  const receiptBoot = bootId();
  ensure(
    receiptBoot,
    "cannot identify the current boot for update confirmation",
  );
  const nonce = randomBytes(16).toString("hex");
  const receiptData = {
    schema: 1,
    nonce,
    boot: receiptBoot,
    version: target,
    prefix,
  };
  const staging = acquireUpdate(prefix, originalStat, originalLink);
  const backup = join(staging, "previous");
  let automatic;
  let activated = false;
  let published = false;
  let previousPointer;
  try {
    const npmPrefix = mkdtempSync(join(staging, "npm-"));
    const stagedDir = join(
      npmPrefix,
      "lib/node_modules/@vincentkoc/blood-anything",
    );
    run(
      process.execPath,
      [join(staging, "recovery.mjs"), "install", npmPrefix, target],
      { cwd: staging, timeout: 300000 },
    );
    ensure(
      lstatSync(stagedDir).isDirectory() &&
        realpathSync(stagedDir) === stagedDir,
      "staged package path changed unexpectedly",
    );
    const staged = readJson(join(stagedDir, "package.json"));
    ensure(
      staged.name === name && staged.version === target,
      "npm did not install the requested version",
    );
    const receipt = packageReceipt(stagedDir, receiptData);
    receiptData.receipt = receipt;
    writeFileSync(join(stagedDir, markerName), JSON.stringify(receiptData), {
      flag: "wx",
      mode: 0o644,
    });
    syncPath(join(stagedDir, markerName));
    const verify = (command) => {
      const actual = run(command, ["--version"], { cwd: prefix })
        .toString()
        .trim();
      ensure(
        actual === target,
        "updated command did not report the requested version",
      );
      const output = JSON.parse(
        run(command, ["update", "--check", "--json"], {
          cwd: prefix,
        }).toString(),
      );
      ensure(
        output.status === "OK" &&
          output.installed === target &&
          output.receipt === receipt &&
          output.durability === "pending",
        "updated command did not report the requested version",
      );
    };
    try {
      const description = JSON.parse(
        run(
          join(stagedDir, "bin/blood-anything.mjs"),
          ["update", "--help", "--json"],
          { cwd: prefix },
        ).toString(),
      );
      const updateCommand = description.commands?.find(
        (command) => command.name === "update",
      );
      ensure(
        description.status === "OK" &&
          updateCommand?.options?.confirm?.type === "string" &&
          (!flags["recovery-dir"] ||
            updateCommand.options["recovery-dir"]?.type === "string") &&
          (!flags["allow-recovery-download"] ||
            updateCommand.options["allow-recovery-download"]?.type ===
              "boolean") &&
          (realpathSync(bin) === expectedBin ||
            updateCommand.options["offline-recovery"]?.type === "boolean"),
        "target does not support update confirmation",
      );
      verify(join(stagedDir, "bin/blood-anything.mjs"));
    } catch (error) {
      throw new Error(
        "target " +
          target +
          " failed staged verification; current installation unchanged",
        { cause: error },
      );
    }
    ensure(
      readlinkSync(bin) === originalLink,
      "updated command does not point to the installed package",
    );
    ensure(
      realpathSync(packageDir) === originalDir,
      "installed package path changed unexpectedly",
    );
    const currentStat = lstatSync(packageDir);
    ensure(
      currentStat.dev === originalStat.dev &&
        currentStat.ino === originalStat.ino,
      "installation changed during update",
    );
    try {
      if (externalBase)
        automatic = prepareAutomatic(
          prefix,
          packageDir,
          stagedDir,
          receiptData,
          externalBase,
          flags["allow-recovery-download"] ||
            (!flags["recovery-dir"] && !flags["offline-recovery"]),
        );
      if (externalBase) prepareIndependent(automatic, prefix, independentDir);
    } catch (error) {
      if (
        flags["recovery-dir"] ||
        !["EACCES", "EROFS", "EPERM"].includes(error.code)
      )
        throw error;
      if (automatic) discardInactiveSnapshot(automatic, prefix);
      automatic = null;
    }
    syncTree(stagedDir);
    syncAncestors(stagedDir, staging);
    syncTree(packageDir);
    const afterSync = lstatSync(packageDir);
    ensure(
      afterSync.dev === originalStat.dev && afterSync.ino === originalStat.ino,
      "installation changed during update",
    );
    const stagedStat = lstatSync(stagedDir);
    armUpdate(staging, stagedStat);
    durableRename(packageDir, backup);
    durableRename(stagedDir, packageDir);
    verify(expectedBin);
    ensure(
      lstatSync(expectedBin).isFile(),
      "saved command no longer points to the installed package",
    );
    if (automatic) {
      const pointer = join(automatic.base, "state.json");
      const pointerInfo = lstatSync(pointer, { throwIfNoEntry: false });
      if (pointerInfo) {
        ensure(
          pointerInfo.isFile() &&
            pointerInfo.uid === process.getuid() &&
            !(pointerInfo.mode & 0o077),
          "unsafe automatic update pointer",
        );
        ensure(pointerInfo.size <= 4096, "oversized automatic update pointer");
      }
      previousPointer = pointerInfo ? readFileSync(pointer) : null;
      stateFile(automatic.base, { receipt: automatic.state.receipt });
      published = true;
    }
    if (
      flags["recovery-dir"] &&
      originalLink ===
        join(
          prefix,
          "lib/node_modules/.blood-anything-launcher/bin/blood-anything",
        )
    ) {
      const prior = currentAutomatic(
        prefix,
        independentBase(
          dirname(dirname(originalLink)),
          prefix,
          false,
          null,
          false,
        ),
      );
      if (prior && !prior.state.confirmed)
        stateFile(prior.base, {
          receipt: prior.state.receipt,
          cancelled: true,
        });
    }
    restoreBin(staging, !automatic);
    if (automatic) prunePreviousSnapshots(automatic, prefix);
    activated = true;
    retireUpdate(staging, prefix);
  } catch (error) {
    if (automatic && published && !activated) {
      if (previousPointer) stateFile(automatic.base, previousPointer);
      else {
        rmSync(join(automatic.base, "state.json"), { force: true });
        syncPath(automatic.base);
      }
    }
    if (automatic && !activated) discardInactiveSnapshot(automatic, prefix);
    if (!lstatSync(staging, { throwIfNoEntry: false })) throw error;
    try {
      recoverUpdate(staging, true);
    } catch (restoreError) {
      throw new Error(
        error.message +
          "; automatic restoration failed; recovery retained at " +
          staging,
        { cause: restoreError },
      );
    }
    if (originalLink !== initialLink && readlinkSync(bin) === originalLink)
      replaceBin(bin, initialLink, originalLink);
    throw error;
  }

  return {
    status: "OK",
    installed: target,
    previous: version,
    changed: true,
    ...pending(receiptData),
    ...(!automatic ? { automatic_recovery: "unavailable" } : {}),
    ...(externalBase && flags["recovery-dir"]
      ? { recovery_command: join(independentDir, "bin/blood-anything") }
      : {}),
  };
}

export const updateCommands = {
  update: [
    "",
    "Check npm or update this npm installation in an explicit prefix",
    {
      "recovery-dir": {
        type: "string",
        description:
          "Existing private directory on independent storage for the recovery launcher",
      },
      "allow-recovery-download": {
        type: "boolean",
        description:
          "Permit exact-version npm recovery when the saved copy is missing",
      },
      "offline-recovery": {
        type: "boolean",
        description: "Disable network recovery if the saved copy is missing",
      },
      "cancel-recovery": {
        type: "string",
        description: "Cancel a pending receipt before a deliberate rollback",
      },
      confirm: {
        type: "string",
        description: "Confirm an update receipt after a different boot",
      },
      check: {
        type: "boolean",
        description:
          "Check the official npm registry without changing the installation",
      },
      manager: {
        type: "string",
        description: "Explicit package manager and source (npm)",
      },
      prefix: {
        type: "string",
        description: "Absolute npm global prefix containing this installation",
      },
    },
    update,
  ],
};
