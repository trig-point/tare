import assert from "node:assert/strict";
import { clampChatPosition } from "../src/chat-position.ts";
import { test } from "./support.mts";

test("a saved position stays inside the safe area and above the bottom bar", () => {
  assert.deepEqual(
    clampChatPosition(
      { left: 999, top: 999 },
      { width: 375, top: 10, right: 5, bottom: 745, left: 5 },
    ),
    { left: 306, top: 681 },
  );
  assert.deepEqual(
    clampChatPosition(
      { left: -20, top: -20 },
      { width: 375, top: 10, right: 5, bottom: 745, left: 5 },
    ),
    { left: 57, top: 18 },
  );
});
