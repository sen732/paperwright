/**
 * Pure page-geometry helpers: rotation handling and conversion between PDF
 * user space (origin bottom-left, y up) and viewport space (origin top-left,
 * y down). These are deliberately independent of pdf.js; the engine tests
 * cross-check them against pdf.js's own PageViewport.
 */

export type Rotation = 0 | 90 | 180 | 270;

export interface Size {
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

/** A PDF box as [x0, y0, x1, y1] in user space units. */
export type PdfBox = readonly [number, number, number, number];

/** Normalizes any multiple of 90 degrees (including negatives) into 0/90/180/270. */
export function normalizeRotation(degrees: number): Rotation {
  if (!Number.isFinite(degrees) || !Number.isInteger(degrees / 90)) {
    throw new RangeError(`Rotation must be a multiple of 90 degrees, got ${degrees}`);
  }
  const normalized = ((degrees % 360) + 360) % 360;
  return normalized as Rotation;
}

/** Rotates a view rotation by +90 (clockwise) or -90 (counter-clockwise). */
export function rotateView(current: Rotation, direction: 'cw' | 'ccw'): Rotation {
  return normalizeRotation(current + (direction === 'cw' ? 90 : -90));
}

/** Total rotation applied to a page: its own /Rotate entry plus the view rotation. */
export function totalRotation(pageRotate: number, viewRotation: number): Rotation {
  return normalizeRotation(pageRotate + viewRotation);
}

/** Dimensions of a page after rotation (width and height swap for 90/270). */
export function rotatedSize(size: Size, rotation: Rotation): Size {
  return rotation === 90 || rotation === 270
    ? { width: size.height, height: size.width }
    : { width: size.width, height: size.height };
}

export function boxSize(box: PdfBox): Size {
  return { width: Math.abs(box[2] - box[0]), height: Math.abs(box[3] - box[1]) };
}

/**
 * Converts a point in PDF user space to viewport space for a page whose visible
 * box is `box`, drawn at `scale` with total clockwise `rotation`.
 */
export function pdfPointToViewport(
  point: Point,
  box: PdfBox,
  scale: number,
  rotation: Rotation,
): Point {
  const [x0, y0, x1, y1] = box;
  switch (rotation) {
    case 0:
      return { x: (point.x - x0) * scale, y: (y1 - point.y) * scale };
    case 90:
      return { x: (point.y - y0) * scale, y: (point.x - x0) * scale };
    case 180:
      return { x: (x1 - point.x) * scale, y: (point.y - y0) * scale };
    case 270:
      return { x: (y1 - point.y) * scale, y: (x1 - point.x) * scale };
  }
}

/** Inverse of {@link pdfPointToViewport}. */
export function viewportPointToPdf(
  point: Point,
  box: PdfBox,
  scale: number,
  rotation: Rotation,
): Point {
  const [x0, y0, x1, y1] = box;
  const vx = point.x / scale;
  const vy = point.y / scale;
  switch (rotation) {
    case 0:
      return { x: vx + x0, y: y1 - vy };
    case 90:
      return { x: vy + x0, y: vx + y0 };
    case 180:
      return { x: x1 - vx, y: vy + y0 };
    case 270:
      return { x: x1 - vy, y: y1 - vx };
  }
}
