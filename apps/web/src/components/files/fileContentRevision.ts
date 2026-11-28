import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

function previewContentRevision(contents: string): string {
  return `${contents.length}:${bytesToHex(sha256(utf8ToBytes(contents)))}`;
}

export async function matchesBookFingerprint(
  contents: ArrayBuffer,
  fingerprint: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const digest = await subtle.digest("SHA-256", contents);
    signal.throwIfAborted();
    return bytesToHex(new Uint8Array(digest)) === fingerprint;
  }

  // Plain HTTP can lack SubtleCrypto. Give the browser a turn between bounded chunks.
  const bytes = new Uint8Array(contents);
  const hash = sha256.create();
  const chunkSize = 1024 * 1024;
  const { port1, port2 } = new MessageChannel();
  try {
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      signal.throwIfAborted();
      hash.update(bytes.subarray(offset, offset + chunkSize));
      if (offset + chunkSize < bytes.length) {
        await new Promise<void>((resolve) => {
          port1.onmessage = () => resolve();
          port2.postMessage(null);
        });
      }
    }
    return bytesToHex(hash.digest()) === fingerprint;
  } finally {
    port1.close();
    port2.close();
  }
}

export function readingTextFingerprint(contents: string): string {
  let hash = 2_166_136_261;
  for (let index = 0; index < contents.length; index += 1) {
    hash ^= contents.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return `${contents.length}:${(hash >>> 0).toString(36)}`;
}

export function projectFileCacheKey(cwd: string, relativePath: string, contents: string): string {
  return `${cwd}:${relativePath}:${previewContentRevision(contents)}`;
}
