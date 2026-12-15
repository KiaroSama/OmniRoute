import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import ts from "typescript";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "managed-install-integrity-"));
process.env.DATA_DIR = root;
const { installManagedCore } = await import("../../src/lib/services/managedProxy/install.ts");
const { officialRelease } = await import("../../src/lib/services/managedProxy/releases.ts");
after(() => fs.rmSync(root, { recursive: true, force: true }));

for (const missing of ["binary", "metadata"]) {
  test(`an existing version missing its ${missing} fails safely before downloading`, async (t) => {
    const release = officialRelease("xray");
    const caseRoot = path.join(root, missing);
    const directory = path.join(caseRoot, "binaries", "xray", release.version);
    fs.mkdirSync(directory, { recursive: true });
    const retained = missing === "binary" ? "verified.json" : release.executable;
    fs.writeFileSync(path.join(directory, retained), missing === "binary" ? "{}" : "synthetic");
    let downloads = 0;
    t.mock.method(globalThis, "fetch", async () => {
      downloads++;
      throw new Error("unexpected download");
    });
    await assert.rejects(
      installManagedCore("xray", caseRoot),
      /remove only the damaged managed version/
    );
    assert.equal(downloads, 0);
    assert.equal(fs.existsSync(path.join(directory, retained)), true);
  });
}

test("core installation uses the internal archive readers without external extractors", () => {
  const manifest = JSON.parse(
    fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")
  );
  assert.ok(manifest.dependencies.fflate, "ZIP fixtures use the production fflate dependency");

  const source = fs.readFileSync(
    new URL("../../src/lib/services/managedProxy/install.ts", import.meta.url),
    "utf8"
  );
  const { importedFiles } = ts.preProcessFile(source, true, true);
  const imports = importedFiles.map(({ fileName }) => fileName.replace(/\.ts$/, ""));
  for (const name of imports) {
    assert.match(name, /^(?:node:|@\/|\.\.?\/)/, `Unexpected installer dependency: ${name}`);
  }
  for (const reader of ["plugins/marketplaceArchive", "playground/previewArchive"]) {
    assert.ok(
      imports.some((name) => name.endsWith(`/${reader}`)),
      `Missing reader: ${reader}`
    );
  }
});
