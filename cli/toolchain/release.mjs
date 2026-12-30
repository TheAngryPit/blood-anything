import { ensure } from "../system.mjs";

// Names, exact byte counts and SHA-256 values from the v0.0.28 release assets.
export const version = "0.0.28";
export const supportedVersions = [
  "0.0.19",
  "0.0.20",
  "0.0.21",
  "0.0.22",
  "0.0.25",
  "0.0.26",
  version,
];
export const compilerRequirement =
  "Blood " +
  new Intl.ListFormat("en", { type: "disjunction" }).format(supportedVersions);

export function supportsCompiler(banner) {
  return supportedVersions.includes(/^blood (\S+)/.exec(banner)?.[1]);
}

const releases = {
  "0.0.19": {
    "darwin-arm64": [
      "macos-arm64",
      121604720,
      "7cbb55dae59d7224e2d1fb1c6a204a4d360105c258f7a8a0e463637ced922128",
    ],
    "linux-arm64": [
      "linux-arm64",
      122922046,
      "248d179c4d42c238a05ab8508b5de2c9ee32782290532274e8056393e46d1e90",
    ],
    "linux-x64": [
      "linux-x86_64",
      125343511,
      "1ed9c1a22f26a5de04901a0cd2ac4e5dc86fc74dc1151231d30cc01f88a1b9c8",
    ],
  },
  "0.0.28": {
    "darwin-arm64": [
      "macos-arm64",
      144471951,
      "67037f4b13d6e8eacfd9f320dac2a02f9f6fe393263bed06d02ba281db2d9ee1",
    ],
    "linux-arm64": [
      "linux-arm64",
      147749385,
      "657610f36a2c0b04148a651f2f1308f58ef304e11f2991a4b7e0ad2207db1bce",
    ],
    "linux-x64": [
      "linux-x86_64",
      149681457,
      "6722f48ec0407017595c0539682077132385607710f1657e3766884a6483365b",
    ],
  },
};

export function release(
  platform = process.platform,
  arch = process.arch,
  requested = version,
) {
  ensure(
    Object.hasOwn(releases, requested),
    "no pinned Blood " + requested + " archive",
  );
  const assets = releases[requested];
  const key = platform + "-" + arch;
  ensure(
    Object.hasOwn(assets, key),
    "no pinned Blood " +
      requested +
      " archive for " +
      key +
      ". Install a compatible compiler manually or use a supported host.",
  );
  const [target, bytes, sha256] = assets[key];
  const filename = "blood-" + requested + "-" + target + ".tar.gz";
  return {
    version: requested,
    target,
    filename,
    bytes,
    sha256,
    url:
      "https://github.com/anomalyco/blood/releases/download/v" +
      requested +
      "/" +
      filename,
  };
}
