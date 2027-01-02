#!/usr/bin/env node
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const privateDir = dirname(
  dirname(realpathSync(fileURLToPath(import.meta.url))),
);
const privateStat = lstatSync(privateDir);
if (
  !privateStat.isDirectory() ||
  privateStat.uid !== process.getuid() ||
  privateStat.mode & 0o077
)
  throw new Error("unsafe recovery directory");
const config = JSON.parse(
  readFileSync(join(privateDir, "config.json"), "utf8"),
);
if (config.schema !== 1 || typeof config.prefix !== "string")
  throw new Error("invalid recovery configuration");
const base = join(privateDir, "state");
const pointerPath = join(base, "state.json");
const pointerInfo = lstatSync(pointerPath, { throwIfNoEntry: false });
let pointer;
if (pointerInfo) {
  if (
    !pointerInfo.isFile() ||
    pointerInfo.uid !== process.getuid() ||
    pointerInfo.mode & 0o077
  )
    throw new Error("unsafe recovery pointer");
  pointer = JSON.parse(readFileSync(pointerPath, "utf8"));
  if (!/^[0-9a-f]{32}$/.test(pointer.receipt))
    throw new Error("invalid recovery pointer");
}
const args = process.argv.slice(2);
if (pointer && !pointer.cancelled) {
  const runtime = join(base, pointer.receipt, "runtime", "cli", "update.mjs");
  const { automaticRecovery, cancelIndependent } = await import(
    pathToFileURL(runtime).href
  );
  if (args[0] === "update" && args.includes("--cancel-recovery")) {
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
  }
  if (args[0] !== "update") {
    try {
      automaticRecovery({ prefix: config.prefix, externalBase: base });
    } catch (error) {
      console.error("blood-anything automatic recovery: " + error.message);
    }
  }
}
const bin = join(config.prefix, "bin", "blood-anything");
const env = { ...process.env };
if (args[0] === "update" && args.includes("--check"))
  env.BLOOD_ANYTHING_RECOVERY_DIR = privateDir;
else delete env.BLOOD_ANYTHING_RECOVERY_DIR;
process.execve(
  process.execPath,
  [process.execPath, ...process.execArgv, bin, ...args],
  env,
);
