import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { ensure, readJson, root, run, version } from "./system.mjs";

const name = "@vincentkoc/blood-anything";
const registry = "--registry=https://registry.npmjs.org/";
const scopeRegistry = "--@vincentkoc:registry=https://registry.npmjs.org/";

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
  if (flags.check) {
    ensure(
      !flags.manager && !flags.prefix,
      "--check cannot be combined with --manager or --prefix",
    );
    return {
      status: "OK",
      installed: version,
      npm_latest: latest(),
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
  ensure(
    realpathSync(bin) === expectedBin,
    "command does not point to the selected installation",
  );
  const installed = readJson(join(packageDir, "package.json"));
  ensure(
    installed.name === name && installed.version === version,
    "the installation identity changed",
  );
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
  if (!newer)
    return {
      status: "OK",
      installed: version,
      npm_latest: target,
      changed: false,
    };
  run(
    "npm",
    [
      "install",
      "--global",
      "--prefix",
      prefix,
      registry,
      scopeRegistry,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      name + "@" + target,
    ],
    { cwd: prefix, timeout: 300000 },
  );
  ensure(
    lstatSync(packageDir).isDirectory() &&
      realpathSync(packageDir) === originalDir,
    "installed package path changed unexpectedly",
  );
  const updated = readJson(join(packageDir, "package.json"));
  ensure(
    updated.name === name && updated.version === target,
    "npm did not install the requested version",
  );
  ensure(
    realpathSync(bin) === expectedBin,
    "updated command does not point to the installed package",
  );
  const actual = run(bin, ["--version"], { cwd: prefix }).toString().trim();
  ensure(
    actual === target,
    "updated command did not report the requested version",
  );
  return { status: "OK", installed: actual, previous: version, changed: true };
}

export const updateCommands = {
  update: [
    "",
    "Check npm or update this npm installation in an explicit prefix",
    {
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
