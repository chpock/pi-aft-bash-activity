import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { releaseVersion, setReleaseVersion } from "../.github/scripts/set-release-version.ts";

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));

function releaseFixture(t: TestContext, versions = ["0.0.0", "0.0.0", "0.0.0"]) {
  const cwd = mkdtempSync(join(tmpdir(), "aft-bash-activity-release-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const name = "pi-aft-bash-activity";
  writeFileSync(join(cwd, "package.json"), JSON.stringify({
    name,
    version: versions[0],
    scripts: { preversion: 'node -e "process.exit(17)"' },
  }));
  writeFileSync(join(cwd, "package-lock.json"), JSON.stringify({
    name,
    version: versions[1],
    lockfileVersion: 3,
    packages: { "": { name, version: versions[2] } },
  }));
  return cwd;
}

function readVersions(cwd: string) {
  const pkg = readJson(join(cwd, "package.json"));
  const lock = readJson(join(cwd, "package-lock.json"));
  return [pkg.version, lock.version, lock.packages[""].version];
}

test("stable release tags yield the exact npm version", () => {
  assert.equal(releaseVersion("v0.1.0"), "0.1.0");
  assert.equal(releaseVersion("v12.34.56"), "12.34.56");
});

test("invalid, prerelease and placeholder tags cannot change release metadata", (t) => {
  const cwd = releaseFixture(t);
  for (const tag of [
    undefined, "0.1.0", "v1.0", "v01.0.0", "v1.0.0-rc.1", "v1.0.0+build",
    "v1.0.0\n", "v9007199254740992.0.0", "v0.0.0",
  ]) {
    assert.throws(() => setReleaseVersion(tag, cwd), /release tag|placeholder/);
    assert.deepEqual(readVersions(cwd), ["0.0.0", "0.0.0", "0.0.0"]);
  }
});

test("release preparation updates the manifest and both lockfile versions without running lifecycle scripts", (t) => {
  const cwd = releaseFixture(t);
  setReleaseVersion("v0.1.0", cwd);
  assert.deepEqual(readVersions(cwd), ["0.1.0", "0.1.0", "0.1.0"]);
});

test("release preparation rejects a non-placeholder version in any root metadata field", (t) => {
  for (const versions of [
    ["1.0.0", "0.0.0", "0.0.0"],
    ["0.0.0", "1.0.0", "0.0.0"],
    ["0.0.0", "0.0.0", "1.0.0"],
  ]) {
    const cwd = releaseFixture(t, versions);
    assert.throws(() => setReleaseVersion("v0.1.0", cwd), /0\.0\.0/);
    assert.deepEqual(readVersions(cwd), versions);
  }
});
