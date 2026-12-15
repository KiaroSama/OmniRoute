import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { zipSync } from "fflate";
import { assertManagedFixture } from "../../_setup/managedProxyFixture.mjs";
import { buildTar, buildTarGz, type TarFixtureEntry } from "../../helpers/tarGzFixture.ts";

assertManagedFixture();
const { archiveExecutable } = await import("../../../src/lib/services/managedProxy/install.ts");
const { officialRelease } = await import("../../../src/lib/services/managedProxy/releases.ts");

function firstZipEntry(zip: Buffer) {
  // These fixtures have a 22-byte end record with no archive comment.
  const start = zip.readUInt32LE(zip.length - 22 + 16);
  assert.equal(zip.readUInt32LE(start), 0x02014b50);
  return {
    name: zip.toString("utf8", start + 46, start + 46 + zip.readUInt16LE(start + 28)),
    os: zip[start + 5],
    mode: zip.readUInt32LE(start + 38) >>> 16,
  };
}

test("core ZIP returns only the expected binary", { timeout: 2000 }, async () => {
  const readme = Buffer.from("not the binary");
  const binary = Buffer.from("synthetic-binary");
  const zip = Buffer.from(
    zipSync({ "release/README": [readme, { level: 0 }], "release/sing-box.exe": binary })
  );
  assert.deepEqual(await archiveExecutable(zip, "core.zip", "sing-box.exe"), binary);

  // Reading the unrelated member would now fail its CRC check.
  const offset = zip.indexOf(readme);
  assert.notEqual(offset, -1);
  zip[offset] ^= 1;
  assert.deepEqual(await archiveExecutable(zip, "core.zip", "sing-box.exe"), binary);
});

test("core ZIP rejects links, traversal and duplicate binaries", { timeout: 2000 }, async () => {
  const link = Buffer.from(
    zipSync({ "xray.exe": [Buffer.from("synthetic-target"), { os: 3, attrs: 0xa1ff0000 }] })
  );
  assert.deepEqual(firstZipEntry(link), { name: "xray.exe", os: 3, mode: 0o120777 });
  await assert.rejects(archiveExecutable(link, "core.zip", "xray.exe"), /link or special file/);

  const traversal = Buffer.from(zipSync({ "../xray.exe": Buffer.from("synthetic-binary") }));
  assert.equal(firstZipEntry(traversal).name, "../xray.exe");
  await assert.rejects(
    archiveExecutable(traversal, "core.zip", "xray.exe"),
    /Unsafe core archive path/
  );

  const duplicate = Buffer.from(
    zipSync({ "first/xray.exe": Buffer.from("one"), "second/xray.exe": Buffer.from("two") })
  );
  await assert.rejects(archiveExecutable(duplicate, "core.zip", "xray.exe"), /exactly one/);
});

test("core tar.gz checks all entries and returns one binary", { timeout: 2000 }, async () => {
  const read = (entries: TarFixtureEntry[]) =>
    archiveExecutable(buildTarGz(entries), "core.tar.gz", "sing-box");
  const binary = { name: "release/sing-box", content: "synthetic-binary" };
  const readme = { name: "release/README", content: "not the binary" };
  assert.equal((await read([readme, binary])).toString("utf8"), binary.content);
  await assert.rejects(read([readme]), /exactly one/);
  await assert.rejects(read([{ name: binary.name }]), /exactly one/);
  await assert.rejects(read([binary, { ...binary, name: "other/sing-box" }]), /exactly one/);
  await assert.rejects(read([binary, { name: "../README", content: "unsafe" }]));
  for (const type of ["1", "2"] as const) {
    await assert.rejects(read([binary, { name: "alias", type, linkName: binary.name }]));
  }
  const truncated = gzipSync(buildTar([binary]).subarray(0, 1024));
  await assert.rejects(archiveExecutable(truncated, "core.tar.gz", "sing-box"));
  const extras = Array.from({ length: 2000 }, (_, i) => ({ name: `extras/${i}` }));
  await assert.rejects(read([binary, ...extras]), /limit/i);
});

test("official cores require a verified release for the target", () => {
  assert.equal(officialRelease("xray", "win32", "x64").executable, "xray.exe");
  assert.equal(officialRelease("singbox", "linux", "x64").sha256.length, 64);
  assert.throws(() => officialRelease("singbox", "freebsd", "x64"), /No verified/);
});
