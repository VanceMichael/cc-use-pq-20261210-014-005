export interface Rectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function rectanglesOverlap(a: Rectangle, b: Rectangle): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width
    && a.y < b.y + b.height && b.y < a.y + a.height;
}

export function requireRectangle(value: unknown, label: string): asserts value is Rectangle {
  const r = value as Rectangle;
  if (!r || ![r.x, r.y, r.width, r.height].every(n => Number.isInteger(n))
      || r.width < 1 || r.height < 1 || Math.abs(r.x) > 2048 || Math.abs(r.y) > 2048) {
    throw new RangeError(label + '无效');
  }
}
