import { TextDecoder, types } from "node:util";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const getByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteLength")!.get!;

export function inlineRecordByteLimit(maxArtifactBytes: number): number {
  return 4 * Math.ceil(maxArtifactBytes / 3) + 64 * 1024;
}

export function encodeRecord(value: object): Buffer {
  return Buffer.from(JSON.stringify(value), "utf8");
}

export function decodeRecord(bytes: Uint8Array, maxBytes: number): { bytes: Buffer; value: unknown } | null {
  if (!types.isUint8Array(bytes)) return null;
  const byteLength: number = getByteLength.call(bytes);
  if (byteLength === 0 || byteLength > maxBytes) return null;
  try {
    const snapshot = Buffer.alloc(byteLength);
    snapshot.set(bytes);
    return { bytes: snapshot, value: JSON.parse(decoder.decode(snapshot)) };
  } catch {
    return null;
  }
}
