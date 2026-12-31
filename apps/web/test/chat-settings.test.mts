import assert from "node:assert/strict";
import { test } from "./support.mts";
import "./tsx.mts";

const { editChatSettings } = await import("../src/chat-settings.tsx");
const key = "invented-key";
const address = "https://model.example.test";

test("first setup keeps a key while typing an address, and leaving a saved address clears it", () => {
  let first = editChatSettings({}, "key", key, "");
  for (let length = 1; length <= address.length; length++)
    first = editChatSettings(first, "address", address.slice(0, length), "");
  assert.equal(first.key, key);
  assert.equal(first.address, address);

  let saved = editChatSettings({}, "key", key, address);
  saved = editChatSettings(saved, "address", `${address}/`, address);
  assert.equal(saved.key, key);
  saved = editChatSettings(saved, "address", `${address}/new`, address);
  assert.ok(!saved.key);
});
