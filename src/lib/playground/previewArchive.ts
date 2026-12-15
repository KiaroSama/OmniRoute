// Check both headers up front, but inflate only the selected member. ZIP64,
// multi-disk, encrypted and non-regular entries never reach the decompressor.
export const MAX_FILE = 8 * 1024 * 1024;
const PREVIEW_LIMITS = {
  maxFile: MAX_FILE,
  maxMember: 2 * 1024 * 1024,
  maxExpansion: 16 * 1024 * 1024,
  maxEntries: 256,
};

export class ZipArchiveError extends Error {
  readonly reason: "invalid" | "limit" | "path" | "special";

  constructor(reason: ZipArchiveError["reason"]) {
    super("Unsupported or oversized ZIP");
    this.reason = reason;
  }
}

function check(valid: boolean, reason: ZipArchiveError["reason"] = "invalid"): asserts valid {
  if (!valid) throw new ZipArchiveError(reason);
}

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value >>> 0;
});

async function inflateMember(bytes: Uint8Array, size: number, method: number, checksum: number) {
  const output = new Uint8Array(size);
  if (method === 0) {
    check(bytes.length === size);
    output.set(bytes);
  } else {
    const stream = new Blob([new Uint8Array(bytes)])
      .stream()
      .pipeThrough(new DecompressionStream("deflate-raw"));
    const reader = stream.getReader();
    let written = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        check(written + value.length <= size);
        output.set(value, written);
        written += value.length;
      }
      check(written === size);
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }
  let crc = 0xffffffff;
  for (const byte of output) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  check(~crc >>> 0 === checksum);
  return output;
}

export function listArchive(bytes: Uint8Array) {
  return listArchiveWithLimits(bytes, PREVIEW_LIMITS);
}

export function listArchiveWithLimits(bytes: Uint8Array, limits: typeof PREVIEW_LIMITS) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const short = (offset: number) => data.getUint16(offset, true);
  const long = (offset: number) => data.getUint32(offset, true);
  function directory() {
    check(bytes.length >= 22);
    check(bytes.length <= limits.maxFile, "limit");
    let end = bytes.length - 22;
    while (end >= 0 && bytes.length - end <= 65557 && long(end) !== 0x06054b50) end--;
    check(end >= 0 && long(end) === 0x06054b50 && end + 22 + short(end + 20) === bytes.length);
    const count = short(end + 10);
    check(count <= limits.maxEntries, "limit");
    check(short(end + 8) === count && long(end + 4) === 0);
    const start = long(end + 16);
    check(start + long(end + 12) === end);
    return { start, end, count };
  }
  function member(offset: number) {
    const flags = short(offset + 8),
      method = short(offset + 10),
      crc = long(offset + 16);
    const compressed = long(offset + 20),
      size = long(offset + 24);
    const nameLength = short(offset + 28),
      local = long(offset + 42);
    const attrs = long(offset + 38);
    const unixType = attrs >>> 28;
    // Also reject DOS volume labels, devices and reparse points.
    check([0, 4, 8].includes(unixType) && !(attrs & 0x448), "special");
    check((flags & 1) === 0 && (method === 0 || method === 8) && short(offset + 34) === 0);
    check(nameLength > 0 && nameLength <= 512 && offset + 46 + nameLength <= end, "path");
    check(local + 30 <= start && long(local) === 0x04034b50);
    check(
      short(local + 6) === flags && short(local + 8) === method && short(local + 26) === nameLength
    );
    // With a data descriptor (bit 3), only the central directory supplies these fields.
    if (!(flags & 8)) {
      check(
        long(local + 14) === crc && long(local + 18) === compressed && long(local + 22) === size
      );
    }
    const rawName = bytes.subarray(offset + 46, offset + 46 + nameLength);
    check(
      rawName.every((byte, i) => byte === bytes[local + 30 + i]),
      "path"
    );
    const name = decode.decode(rawName);
    check(name.charCodeAt(0) !== 0xfeff, "path");
    const isDirectory = unixType === 4 || !!(attrs & 0x10) || name.endsWith("/");
    check(!isDirectory || (size === 0 && unixType !== 8), "special");
    const from = local + 30 + nameLength + short(local + 28);
    return { from, compressed, size, method, crc, name, nameLength, isDirectory };
  }
  const { start, end, count } = directory();
  const names = new Set<string>();
  const entries: Array<{ name: string; size: number; read: () => Promise<Uint8Array> }> = [];
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let offset = start;
  let total = 0;
  for (let i = 0; i < count; i++) {
    check(offset + 46 <= end && long(offset) === 0x02014b50);
    const { from, compressed, size, method, crc, name, nameLength, isDirectory } = member(offset);
    total += size;
    check(from + compressed <= start);
    check(
      total <= limits.maxExpansion &&
        size <= limits.maxMember &&
        size <= Math.max(1, compressed) * 100,
      "limit"
    );
    offset += 46 + nameLength + short(offset + 30) + short(offset + 32);
    const path = name.replace(/\/$/, "");
    const pieces = path.split("/");
    check(
      pieces.length <= 12 &&
        pieces.every(
          (part) => !!part && part !== "." && part !== ".." && !/[\\:\p{Cc}]/u.test(part)
        ),
      "path"
    );
    check(!names.has(path), "path");
    names.add(path);
    if (!isDirectory)
      entries.push({
        name,
        size,
        read: () => inflateMember(bytes.subarray(from, from + compressed), size, method, crc),
      });
  }
  check(offset === end);
  return entries;
}
