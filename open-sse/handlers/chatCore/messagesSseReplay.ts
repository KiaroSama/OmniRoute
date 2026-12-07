import { getIdempotencyWindowMs } from "@/lib/idempotencyLayer";
import { parseSSEDataPayload } from "../../utils/streamHelpers.ts";

const MAX_ENTRIES = 32;
const MAX_CAPTURES = 8;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_WINDOW_MS = 30_000;

type ReplayEntry = {
  body: Uint8Array<ArrayBuffer>;
  headers: Headers;
  expiresAt: number;
  expiry: ReturnType<typeof setTimeout>;
};

const entries = new Map<string, ReplayEntry>();
let captures = 0;

function removeEntry(key: string) {
  const entry = entries.get(key);
  if (entry) clearTimeout(entry.expiry);
  entries.delete(key);
}

export function readMessagesSseReplay(key: string | null): Response | null {
  if (!key) return null;
  const entry = entries.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    removeEntry(key);
    return null;
  }
  return new Response(entry.body, { headers: entry.headers });
}

function isCompleteToolTurn(body: Uint8Array): boolean {
  const lines = new TextDecoder().decode(body).split("\n");
  if (lines.some((line) => line.trimEnd() === "event: error")) return false;
  const events = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => parseSSEDataPayload(line.slice(5), { logWarning: false }));
  return (
    events.at(-1)?.type === "message_stop" &&
    events.every((event) => event && event.type !== "error") &&
    events.some(
      (event) =>
        event?.type === "message_delta" &&
        (event.delta as { stop_reason?: string } | undefined)?.stop_reason === "tool_use"
    )
  );
}

function retainEntry(
  key: string,
  body: Uint8Array<ArrayBuffer>,
  headers: Record<string, string>,
  windowMs: number
) {
  const sourceHeaders = new Headers(headers);
  const replayHeaders = new Headers({ "X-OmniRoute-Idempotent": "true" });
  for (const name of ["content-type", "cache-control", "x-accel-buffering"]) {
    const value = sourceHeaders.get(name);
    if (value) replayHeaders.set(name, value);
  }
  removeEntry(key);
  const oldest = entries.keys().next().value;
  if (entries.size >= MAX_ENTRIES && oldest) removeEntry(oldest);
  const expiry = setTimeout(() => entries.delete(key), windowMs);
  expiry.unref();
  entries.set(key, { body, headers: replayHeaders, expiresAt: Date.now() + windowMs, expiry });
}

function continueStream(chunks: Uint8Array[], reader: ReadableStreamDefaultReader<Uint8Array>) {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
        return;
      }
      const { value, done } = await reader.read();
      if (done) {
        reader.releaseLock();
        controller.close();
      } else {
        controller.enqueue(value);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/** Gemini returns this tool stream only after its complete answer is available. */
export async function prepareMessagesSseReplay(
  stream: ReadableStream<Uint8Array>,
  key: string,
  headers: Record<string, string>,
  canRetain: () => boolean
): Promise<ReadableStream<Uint8Array>> {
  if (captures >= MAX_CAPTURES || !canRetain()) return stream;
  const reader = stream.getReader();
  captures++;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
        bytes += value.byteLength;
        if (bytes > MAX_BODY_BYTES) return continueStream(chunks, reader);
      }
    } catch {
      // Forward data already read before letting the original reader report its failure.
      return continueStream(chunks, reader);
    }
    reader.releaseLock();
    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (isCompleteToolTurn(body) && canRetain()) {
      const windowMs = Math.min(await getIdempotencyWindowMs(), MAX_WINDOW_MS);
      if (canRetain()) retainEntry(key, body, headers, windowMs);
    }
    return new ReadableStream({
      start(controller) {
        controller.enqueue(body);
        controller.close();
      },
    });
  } finally {
    captures--;
  }
}
