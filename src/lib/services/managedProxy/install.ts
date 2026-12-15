import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { listArchiveWithLimits, ZipArchiveError } from "../../playground/previewArchive";
import { parseTar } from "../../plugins/marketplaceArchive";
import { MarketplaceIntegrityError } from "../../plugins/marketplaceIntegrity";
import { officialRelease } from "./releases";
import type { ManagedCore } from "./config";
import { readCoreSelection, verifyCustomBinary, type CoreSelection } from "./selection";
import { selectionRelease } from "./catalog";
import { ensureManagedDirectory } from "./directories";

const MAX_ARCHIVE = 128 * 1024 * 1024;
const MAX_EXPANDED = 384 * 1024 * 1024;
const MAX_ENTRIES = 2000;

function coreFiles(bytes: Buffer, archiveName: string) {
  if (bytes.length > MAX_ARCHIVE) throw new Error("Core archive exceeds download limit");
  try {
    if (archiveName.endsWith(".zip")) {
      return listArchiveWithLimits(bytes, {
        maxFile: MAX_ARCHIVE,
        maxMember: MAX_EXPANDED,
        maxExpansion: MAX_EXPANDED,
        maxEntries: MAX_ENTRIES,
      });
    }
    if (!archiveName.endsWith(".tar.gz")) throw new Error("Unsupported core archive format");
    const tar = gunzipSync(bytes, { maxOutputLength: MAX_EXPANDED });
    return parseTar(tar, { maxEntries: MAX_ENTRIES, maxMetaEntrySize: 64 * 1024 })
      .filter((entry) => entry.kind === "file")
      .map(({ path: name, data }) => ({ name, size: data.length, read: () => data }));
  } catch (error) {
    if (error instanceof ZipArchiveError) {
      if (error.reason === "path") throw new Error("Unsafe core archive path");
      if (error.reason === "special")
        throw new Error("Core archive contains a link or special file");
      if (error.reason === "limit") throw new Error("Core archive exceeds extraction limits");
    }
    if (error instanceof MarketplaceIntegrityError) {
      if (error.code === "archive_limit_exceeded")
        throw new Error("Core archive exceeds extraction limits");
      if (error.code === "archive_unsafe_entry")
        throw new Error("Unsafe core archive path, link or special file");
      throw new Error("Invalid core archive");
    }
    throw error;
  }
}

/** Validate the entire listing before reading the one expected binary. */
export async function archiveExecutable(
  bytes: Buffer,
  archiveName: string,
  executable: string
): Promise<Buffer> {
  const found = coreFiles(bytes, archiveName).filter(
    (entry) => path.posix.basename(entry.name) === executable
  );
  if (found.length !== 1 || found[0].size === 0 || found[0].size > MAX_EXPANDED)
    throw new Error("Core archive must contain exactly one executable");
  const data = await found[0].read();
  if (data.length !== found[0].size) throw new Error("Core archive binary size mismatch");
  // Tar members borrow the archive buffer; ZIP inflation already owns its output.
  return Buffer.isBuffer(data)
    ? Buffer.from(data)
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

/**
 * Fetch a bounded release asset, validating the final HTTPS host and cancelling the reader on exit.
 */
async function download(url: string): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(120000), redirect: "follow" });
  if (!response.ok || !response.body)
    throw new Error(`Official core download failed: HTTP ${response.status}`);
  const destination = new URL(response.url || url);
  if (
    destination.protocol !== "https:" ||
    ![
      "github.com",
      "release-assets.githubusercontent.com",
      "objects.githubusercontent.com",
    ].includes(destination.hostname)
  )
    throw new Error("Unexpected core download destination");
  const length = Number(response.headers.get("content-length") || 0);
  if (length > MAX_ARCHIVE) throw new Error("Core archive exceeds download limit");
  let total = 0;
  const chunks: Buffer[] = [];
  const reader = response.body.getReader();
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.length;
      if (total > MAX_ARCHIVE) throw new Error("Core archive exceeds download limit");
      chunks.push(Buffer.from(next.value));
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks);
}

/** Create an installation directory if needed and reject a linked or non-directory leaf. */
async function regularPrivateDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error("Managed core directory must not be a link");
}

/** Only an absent version directory permits installation; incomplete versions fail closed. */
async function verifiedInstalledBinary(
  directory: string,
  release: ReturnType<typeof officialRelease>
): Promise<string | null> {
  const binaryPath = path.join(directory, release.executable);
  let directoryInfo: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    directoryInfo = await fs.lstat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const metadataInfo = await fs.lstat(path.join(directory, "verified.json"));
    if (
      !directoryInfo.isDirectory() ||
      directoryInfo.isSymbolicLink() ||
      !metadataInfo.isFile() ||
      metadataInfo.isSymbolicLink()
    )
      throw new Error("Installed core verification failed");
    const metadata = JSON.parse(await fs.readFile(path.join(directory, "verified.json"), "utf8"));
    const info = await fs.lstat(binaryPath);
    if (!info.isFile() || info.isSymbolicLink())
      throw new Error("Installed core verification failed");
    const bytes = await fs.readFile(binaryPath);
    if (
      metadata.archiveSha256 !== release.sha256 ||
      metadata.binarySha256 !== createHash("sha256").update(bytes).digest("hex")
    )
      throw new Error("Installed core verification failed");
    return binaryPath;
  } catch {
    throw new Error(
      "Installed core verification failed; remove only the damaged managed version before retrying"
    );
  }
}

/** Publish a complete, verified version atomically, never an archive's paths. */
async function downloadManagedVersion(
  directory: string,
  release: ReturnType<typeof officialRelease>
): Promise<string> {
  const bytes = await download(release.url);
  if (createHash("sha256").update(bytes).digest("hex") !== release.sha256)
    throw new Error("Official core archive SHA-256 mismatch");
  const executable = await archiveExecutable(bytes, release.asset, release.executable);
  const temporary = await fs.mkdtemp(path.join(path.dirname(directory), ".install-"));
  try {
    await fs.writeFile(path.join(temporary, release.executable), executable, {
      mode: 0o700,
      flag: "wx",
    });
    await fs.writeFile(
      path.join(temporary, "verified.json"),
      JSON.stringify({
        archiveSha256: release.sha256,
        binarySha256: createHash("sha256").update(executable).digest("hex"),
      }),
      { encoding: "utf8", mode: 0o600, flag: "wx" }
    );
    await fs.rename(temporary, directory);
    return path.join(directory, release.executable);
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

/** Resolve a verified custom copy or reuse/install one checksum-verified official version. */
export async function installManagedCore(
  core: ManagedCore,
  root: string,
  allowDownload = true,
  selected: CoreSelection | null = readCoreSelection(core, root)
): Promise<string> {
  if (selected?.source === "custom") return verifyCustomBinary(core, selected, root);
  const release = selected ? selectionRelease(core, selected) : officialRelease(core);
  ensureManagedDirectory(path.join(root, "binaries", core));
  await regularPrivateDirectory(path.join(root, "binaries"));
  await regularPrivateDirectory(path.join(root, "binaries", core));
  const directory = path.join(root, "binaries", core, release.version);
  const existing = await verifiedInstalledBinary(directory, release);
  if (existing) return existing;
  if (!allowDownload)
    throw new Error("Managed core verified binary is missing; save a proxy to install it");
  return downloadManagedVersion(directory, release);
}
