#!/usr/bin/env node
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const privateDir = dirname(
  dirname(realpathSync(fileURLToPath(import.meta.url))),
);
const privateStat = lstatSync(privateDir);
if (!privateStat.isDirectory() || privateStat.mode & 0o022)
  throw new Error("unsafe recovery directory");
const configPath = join(privateDir, "config.json");
const configStat = lstatSync(configPath);
if (
  !configStat.isFile() ||
  configStat.uid !== privateStat.uid ||
  configStat.mode & 0o022
)
  throw new Error("unsafe recovery configuration");
const config = JSON.parse(readFileSync(configPath, "utf8"));
if (
  (config.schema !== 1 && config.schema !== 2) ||
  typeof config.prefix !== "string"
)
  throw new Error("invalid recovery configuration");
if (
  config.schema === 2 &&
  (typeof config.stateBase !== "string" || !config.stateBase.startsWith("/"))
)
  throw new Error("invalid recovery state path");
if (
  config.schema === 1 &&
  (privateStat.uid !== process.getuid() || privateStat.mode & 0o077)
)
  throw new Error("unsafe recovery directory");
const lock = join(
  config.prefix,
  "lib/node_modules/.blood-anything-update.lock",
);
let lockInfo;
try {
  lockInfo = lstatSync(lock, { throwIfNoEntry: false });
} catch (error) {
  if (error.code !== "EACCES") throw error;
}
if (lockInfo && lockInfo.uid === process.getuid()) {
  if (!lockInfo.isDirectory() || lockInfo.mode & 0o077)
    throw new Error("unsafe update lock");
  const recoveryPath = join(lock, "recovery.mjs");
  const recoveryInfo = lstatSync(recoveryPath);
  if (
    !recoveryInfo.isFile() ||
    recoveryInfo.uid !== process.getuid() ||
    recoveryInfo.mode & 0o077
  )
    throw new Error("unsafe update recovery");
  const entry = process.argv[1];
  let recoverPending;
  try {
    process.argv[1] = fileURLToPath(import.meta.url);
    ({ recoverPending } = await import(pathToFileURL(recoveryPath).href));
  } finally {
    process.argv[1] = entry;
  }
  try {
    recoverPending(config.prefix);
  } catch (error) {
    if (
      !/another update or recovery is pending|another recovery is pending/.test(
        error.message,
      )
    )
      throw error;
  }
}
const base = config.schema === 2 ? config.stateBase : join(privateDir, "state");
const pointerPath = join(base, "state.json");
async function recoveryRuntime() {
  if (privateStat.uid !== process.getuid()) return;
  const folder = lstatSync(base, { throwIfNoEntry: false });
  if (!folder) return;
  if (
    !folder.isDirectory() ||
    folder.uid !== process.getuid() ||
    folder.mode & 0o077 ||
    realpathSync(base) !== base
  )
    throw new Error("unsafe recovery storage");
  const info = lstatSync(pointerPath, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077)
    throw new Error("unsafe recovery pointer");
  const pointer = JSON.parse(readFileSync(pointerPath, "utf8"));
  if (
    typeof pointer.receipt !== "string" ||
    !/^[0-9a-f]{32}$/.test(pointer.receipt)
  )
    throw new Error("invalid recovery pointer");
  if (pointer.cancelled) return;
  const runtime = join(base, pointer.receipt, "runtime", "cli", "update.mjs");
  const stat = lstatSync(runtime);
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o022)
    throw new Error("unsafe recovery runtime");
  return import(pathToFileURL(runtime).href);
}
const args = process.argv.slice(2);
let runtime;
try {
  runtime = await recoveryRuntime();
} catch {
  console.error(
    "blood-anything: recovery unavailable, running installed package",
  );
}
if (runtime) {
  const { automaticRecovery, cancelIndependent } = runtime;
  if (args[0] === "update" && args.includes("--cancel-recovery")) {
    try {
      const index = args.indexOf("--cancel-recovery");
      const extra = args.filter(
        (_, i) =>
          i !== 0 && i !== index && i !== index + 1 && args[i] !== "--json",
      );
      if (extra.length || !args[index + 1])
        throw new Error("--cancel-recovery must be used alone");
      const result = cancelIndependent(config.prefix, base, args[index + 1]);
      console.log(JSON.stringify(result));
      process.exit(0);
    } catch (error) {
      const result = { status: "ERROR", error: error.message };
      if (args.includes("--json")) console.log(JSON.stringify(result));
      else console.error(result.error);
      process.exit(2);
    }
  }
  if (args[0] !== "update") {
    try {
      automaticRecovery({ prefix: config.prefix, externalBase: base });
    } catch (error) {
      console.error("blood-anything automatic recovery: " + error.message);
    }
  }
}
const bin = join(
  config.prefix,
  "lib/node_modules/@vincentkoc/blood-anything/bin/blood-anything.mjs",
);
const env = { ...process.env };
if (runtime) env.BLOOD_ANYTHING_RECOVERY_DIR = privateDir;
else delete env.BLOOD_ANYTHING_RECOVERY_DIR;
process.execve(
  process.execPath,
  [process.execPath, ...process.execArgv, bin, ...args],
  env,
);
