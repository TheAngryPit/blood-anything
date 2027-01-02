#!/usr/bin/env node

import { automaticRecovery } from "../cli/update.mjs";

const args = process.argv.slice(2);
let restart = false;
if (args[0] !== "update" && typeof process.execve === "function") {
  try {
    restart = automaticRecovery();
  } catch (error) {
    console.error("blood-anything automatic recovery: " + error.message);
  }
}
if (restart) {
  process.execve(
    process.execPath,
    [process.execPath, ...process.execArgv, process.argv[1], ...args],
    process.env,
  );
}
const { main } = await import("../cli/main.mjs");
process.exitCode = await main(args);
