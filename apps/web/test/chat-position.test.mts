import assert from "node:assert/strict";
import {
  chatGesture,
  clampChatPosition,
  isKeyboardOpen,
} from "../src/chat-position.ts";
import { test } from "./support.mts";

test("fractional viewport heights do not look like an open keyboard", () => {
  assert.equal(isKeyboardOpen(754, 753.9), false);
  assert.equal(isKeyboardOpen(754, 654), false);
  assert.equal(isKeyboardOpen(754, 450), true);
});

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

test("a tap opens chat and a drag does not", () => {
  const start = { x: 20, y: 30, moved: false };
  for (const [point, opens] of [
    [{ x: 20, y: 30 }, true],
    [{ x: 27, y: 30 }, true],
    [{ x: 28, y: 30 }, false],
    [{ x: 25, y: 36 }, true],
    [{ x: 26, y: 36 }, false],
  ] as const) {
    assert.equal(chatGesture(start, point).opens, opens);
  }
  const drag = chatGesture(start, { x: 40, y: 30 });
  assert.equal(
    chatGesture({ ...start, moved: drag.moved }, start).opens,
    false,
  );
});
