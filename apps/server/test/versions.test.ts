import assert from "node:assert/strict";
import { test } from "node:test";
import { compareVersions, isPrerelease, parseVersion, type Parsed } from "../src/versions.ts";

const parsed = (raw: string): Parsed => {
  const version = parseVersion(raw);
  assert.ok(version, `${raw} is a version`);
  return version;
};
const order = (a: string, b: string) => Math.sign(compareVersions(parsed(a), parsed(b)));

test("a version is read as the agents write them", () => {
  const read: [string, Parsed][] = [
    ["2.1.302", { core: [2, 1, 302], pre: null }],
    ["0.169.0", { core: [0, 169, 0], pre: null }],
    ["3.27.22", { core: [3, 27, 22], pre: null }],
    ["1.19.6", { core: [1, 19, 6], pre: null }],
    ["1.0.77", { core: [1, 0, 77], pre: null }],
    ["3.27", { core: [3, 27], pre: null }],
    ["1.2.3.4", { core: [1, 2, 3, 4], pre: null }],
    ["0.1.220-alpha.2", { core: [0, 1, 220], pre: ["alpha", 2] }],
    ["1.1.0-nightly.3+abc", { core: [1, 1, 0], pre: ["nightly", 3] }],
    ["1.0.0-rc-1.x-y", { core: [1, 0, 0], pre: ["rc-1", "x-y"] }],
    // only the first word, and neither a `v` before it nor a build after it
    ["0.2.5 (abc1234)", { core: [0, 2, 5], pre: null }],
    ["v1.4.0", { core: [1, 4, 0], pre: null }],
    ["V2.0", { core: [2, 0], pre: null }],
    ["1.0.77+build.5", { core: [1, 0, 77], pre: null }],
    ["  2.1.302\n", { core: [2, 1, 302], pre: null }],
    ["007.01", { core: [7, 1], pre: null }],
    // a commit or a date after the dash is a build of the release, not a version from before it
    ["2025.09.18-7ae6800", { core: [2025, 9, 18], pre: null }],
    ["0.0.0-dev-abc1234", { core: [0, 0, 0], pre: ["dev"] }],
    ["1.4.0-DEADBEEF12", { core: [1, 4, 0], pre: null }],
    ["1.4.0-20250918", { core: [1, 4, 0], pre: null }],
    // shorter than a commit is written, or with more to it: what it is before
    ["1.4.0-beta", { core: [1, 4, 0], pre: ["beta"] }],
    ["1.4.0-abc123", { core: [1, 4, 0], pre: ["abc123"] }],
    ["1.4.0-7ae6800.2", { core: [1, 4, 0], pre: ["7ae6800", 2] }],
  ];
  for (const [raw, version] of read) assert.deepEqual(parseVersion(raw), version, raw);
  assert.deepEqual([isPrerelease(parsed("0.1.220-alpha.2")), isPrerelease(parsed("0.1.220"))], [true, false]);
});

test("what cannot be put in order is no version, and nothing is thrown for it", () => {
  for (const raw of [
    "",
    "   ",
    "latest",
    "(unknown)",
    "1",
    "1.",
    ".1",
    "1..2",
    "1.2.3.4.5",
    "1.x",
    "1.2a",
    "-1.2",
    "1.0-",
    "1.0-alpha..1",
    "1.0-al_pha",
    "abc1234",
    "vv1.0",
    "1.0.٣",
    "1.2.3,4",
    // a number too long to count with
    `1.${"9".repeat(16)}`,
  ]) {
    assert.equal(parseVersion(raw), null, JSON.stringify(raw));
  }
});

test("versions are ordered by their numbers, and a release after what came before it", () => {
  const ordered: [string, string, number][] = [
    // by size, not by letters
    ["2.1.302", "2.1.31", 1],
    ["1.0.77", "1.0.8", 1],
    ["2.1.298", "2.1.302", -1],
    ["0.169.0", "1.0.0", -1],
    ["10.0", "9.99.99", 1],
    // fewer numbers are as many, with nothing in the rest
    ["3.27", "3.27.0", 0],
    ["3.27", "3.27.0.0", 0],
    ["3.27", "3.27.1", -1],
    // the same however it is written
    ["v1.4.0", "1.4.0", 0],
    ["0.2.5 (abc1234)", "0.2.5+other", 0],
    // before a release, and among those as semver has them
    ["0.1.220-alpha.2", "0.1.220", -1],
    ["0.1.220-alpha.2", "0.1.219", 1],
    ["1.0.0-alpha", "1.0.0-alpha.1", -1],
    ["1.0.0-alpha.1", "1.0.0-alpha.beta", -1],
    ["1.0.0-alpha.beta", "1.0.0-beta", -1],
    ["1.0.0-beta.2", "1.0.0-beta.11", -1],
    ["1.0.0-beta.11", "1.0.0-rc.1", -1],
    ["1.0.0-rc.1", "1.0.0", -1],
    ["1.0.0-rc.1", "1.0.0-rc.1", 0],
    // builds of one release are one version, whatever their commits
    ["2025.09.18-7ae6800", "2025.09.18-1234567", 0],
    // a commit after a word too: one build of it is not older than another by its letters
    ["0.0.0-dev-abc1234", "0.0.0-dev-1234567", 0],
    ["0.0.0-dev-abc1234", "0.0.0-dev", 0],
    ["0.0.0-dev-abc1234", "0.0.0", -1],
    ["2025.09.18-f00dbab", "2025.09.19-0000000", -1],
  ];
  for (const [a, b, way] of ordered) {
    assert.equal(order(a, b), way, `${a} and ${b}`);
    assert.equal(order(b, a), -way || 0, `${b} and ${a}`);
  }
  // a list of them, sorted
  const mixed = ["1.0.8", "1.0.77", "1.0.77-rc.1", "0.9", "1.0.8-beta"];
  const sorted = mixed.map((raw) => [raw, parsed(raw)] as const).sort((a, b) => compareVersions(a[1], b[1])).map(([raw]) => raw);
  assert.deepEqual(sorted, ["0.9", "1.0.8-beta", "1.0.8", "1.0.77-rc.1", "1.0.77"]);
});
