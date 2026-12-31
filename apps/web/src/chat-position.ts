export type Position = { left: number; top: number };
export const chatButtonSize = 56;
const margin = 8;

export const isKeyboardOpen = (windowHeight: number, viewportHeight: number) =>
  windowHeight - viewportHeight > 100;

export function chatGesture(
  start: { x: number; y: number; moved: boolean },
  point: { x: number; y: number },
) {
  const moved =
    start.moved || Math.hypot(point.x - start.x, point.y - start.y) >= 8;
  return { moved, opens: !moved };
}

export function clampChatPosition(
  next: Position,
  bounds: {
    width: number;
    top: number;
    right: number;
    bottom: number;
    left: number;
  },
): Position {
  return {
    left: Math.max(
      bounds.left + 44 + margin,
      Math.min(
        next.left,
        bounds.width - bounds.right - chatButtonSize - margin,
      ),
    ),
    top: Math.max(
      bounds.top + margin,
      Math.min(next.top, bounds.bottom - chatButtonSize - margin),
    ),
  };
}
