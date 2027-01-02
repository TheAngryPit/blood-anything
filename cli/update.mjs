import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  openSync,
  readSync,
  readdirSync,
  lstatSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  acquireUpdate,
  armUpdate,
  bootId,
  durableRename,
  recoverPending,
  recoverUpdate,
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

function marker(dir) {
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
      typeof value.prefix === "string" &&
      isAbsolute(value.prefix) &&
      value.version === version,
    "invalid update receipt marker",
  );
  return value;
}
function pending(value) {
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
  ensure(
    lstatSync(bin).isSymbolicLink() && realpathSync(bin) === expected,
    "public command does not point to this installation",
  );
  const linkTarget = resolve(dirname(bin), readlinkSync(bin));
  ensure(
    lstatSync(linkTarget).isFile(),
    "public command must directly link to this installation",
  );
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
    packageReceipt(packageDir, value) === receipt,
    "installed files do not match update receipt",
  );
  const current = lstatSync(packageDir);
  ensure(
    current.dev === packageStat.dev &&
      current.ino === packageStat.ino &&
      !lstatSync(lock, { throwIfNoEntry: false }) &&
      realpathSync(bin) === expected,
    "installation changed during confirmation",
  );
  return { status: "OK", installed: version, durability: "confirmed", receipt };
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
  if (flags.confirm !== undefined) {
    ensure(
      !flags.check && flags.manager === undefined && flags.prefix === undefined,
      "--confirm cannot be combined with --check, --manager or --prefix",
    );
    return confirm(flags.confirm);
  }
  if (flags.check) {
    ensure(
      flags.manager === undefined && flags.prefix === undefined,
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
  ensure(lstatSync(bin).isSymbolicLink(), "command is not a symbolic link");
  const originalLink = readlinkSync(bin);
  ensure(
    realpathSync(bin) === expectedBin,
    "command does not point to the selected installation",
  );
  const linkTarget = isAbsolute(originalLink)
    ? originalLink
    : dirname(bin) + "/" + originalLink;
  ensure(
    lstatSync(linkTarget).isFile(),
    "command must be a direct link to the installed package",
  );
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
          updateCommand?.options?.confirm?.type === "string",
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
      realpathSync(bin) === expectedBin,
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
      realpathSync(linkTarget) === expectedBin,
      "saved command no longer points to the installed package",
    );
    restoreBin(staging);
    retireUpdate(staging, prefix);
  } catch (error) {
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
    throw error;
  }

  return {
    status: "OK",
    installed: target,
    previous: version,
    changed: true,
    ...pending(receiptData),
  };
}

export const updateCommands = {
  update: [
    "",
    "Check npm or update this npm installation in an explicit prefix",
    {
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
