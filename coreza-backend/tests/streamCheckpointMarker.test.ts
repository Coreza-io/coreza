import { decodeReferenceCheckpointMarker, encodeReferenceCheckpointMarker } from "../src/utils/streamCheckpointMarker";

const run = "7ef7720a-d9ce-4d97-b60f-481cd1fc203b";

test("preserves the full unsigned 64-bit stream entry in the reference checkpoint marker", () => {
  const entry = "18446744073709551615-18446744073709551615";
  const marker = encodeReferenceCheckpointMarker(run, entry);
  expect(marker).toBe(run + ":" + entry);
  expect(decodeReferenceCheckpointMarker(marker)).toEqual({ runId: run, entry });
});

test.each(["0-0", "01-2", "1-00", "18446744073709551616-0", "1-0\n", "1-0:extra"])(
  "rejects noncanonical stream entry %p",
  entry => {
    expect(() => encodeReferenceCheckpointMarker(run, entry)).toThrow("Invalid reference checkpoint identity");
    expect(decodeReferenceCheckpointMarker(run + ":" + entry)).toBeNull();
  },
);

test("rejects a journal token as a managed reference marker", () => {
  expect(decodeReferenceCheckpointMarker(JSON.stringify({ run, entry: "1-0" }))).toBeNull();
});
