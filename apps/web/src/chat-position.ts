export type Position = { left: number; top: number };
export const chatButtonSize = 56;
const margin = 8;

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
