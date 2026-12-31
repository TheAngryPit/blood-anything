import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { readJson, save, scratch } from "../../cli/system.mjs";

for (const [platform, code, transient, count] of [
  ["win32", "EPERM", true, 3],
  ["win32", "EPERM", false, 5],
  ["win32", "EBUSY", true, 3],
  ["win32", "ENOENT", false, 1],
  ["linux", "EPERM", false, 1],
]) {
  test(`atomic save on ${platform} with ${transient ? "transient" : "persistent"} ${code}`, (t) => {
    scratch((dir) => {
      const file = join(dir, "gate.json");
      save(file, { status: "PASS" });
      const original = fs.renameSync;
      const failure = Object.assign(new Error("rename failed"), { code });
      const attempts = [];
      const rename = t.mock.method(fs, "renameSync", (from, to) => {
        attempts.push(from);
        assert.equal(to, file);
        assert.equal(readJson(file).status, "PASS");
        assert.equal(readJson(from).status, "RUNNING");
        if (transient && attempts.length === 3) return original(from, to);
        throw failure;
      });
      const host = Object.getOwnPropertyDescriptor(process, "platform");
      try {
        Object.defineProperty(process, "platform", { value: platform });
        syncBuiltinESMExports();
        const publish = () => save(file, { status: "RUNNING" });
        if (transient) publish();
        else assert.throws(publish, (error) => error === failure);
      } finally {
        Object.defineProperty(process, "platform", host);
        rename.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(attempts.length, count);
      assert.equal(new Set(attempts).size, 1);
      assert.equal(readJson(file).status, transient ? "RUNNING" : "PASS");
      assert.deepEqual(fs.readdirSync(dir), ["gate.json"]);
    });
  });
}
