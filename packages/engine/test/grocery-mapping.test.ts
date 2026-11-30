import assert from "node:assert/strict";
import { strictBarcodeKey } from "../src/grocery/mapping-key.ts";
import { test } from "./support/hang-ceiling.ts";

test("retail mapping validates every equivalent barcode form and preserves scan format", () => {
  for (const code of ["012345678905", "0012345678905", "00012345678905"])
    assert.deepEqual(strictBarcodeKey(code), {
      kind: "retail",
      key: "00012345678905",
    });
  assert.deepEqual(strictBarcodeKey("12345670"), {
    kind: "retail",
    key: "12345670",
  });
  assert.deepEqual(strictBarcodeKey("12345670", "upc_e"), {
    kind: "retail",
    key: "00123456000070",
  });
  assert.deepEqual(strictBarcodeKey("20012345678909"), {
    kind: "retail",
    key: "20012345678909",
  });
  for (const code of [
    "123456789",
    "1234567890",
    "12345678901",
    "000012345678905",
    "ABC123",
  ] as const)
    assert.deepEqual(strictBarcodeKey(code), { kind: "exact", key: code });
  for (const [code, reason] of [
    ["012345678906", "barcode_check_digit"],
    ["021234567899", "barcode_prefix"],
    ["041234567897", "barcode_prefix"],
    ["00020123456789", "barcode_prefix"],
    ["2012345678907", "barcode_prefix"],
    ["2912345678900", "barcode_prefix"],
    ["23456789", "barcode_prefix"],
  ] as const)
    assert.deepEqual(
      strictBarcodeKey(code, "upc_e"),
      { kind: "refused", reason },
      code,
    );
});
