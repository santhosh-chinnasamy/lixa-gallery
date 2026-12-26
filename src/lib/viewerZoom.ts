export interface ZoomTransform {
  scale: number;
  offsetX: number;
  offsetY: number;
}

export interface PanOffsets {
  offsetX: number;
  offsetY: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Ratio of the fitted rendered width to the image's natural width.
 * Falls back to 1 when any dimension is missing.
 */
export function fitScaleFor(
  naturalW: number,
  naturalH: number,
  boxW: number,
  boxH: number,
): number {
  if (naturalW <= 0 || naturalH <= 0 || boxW <= 0 || boxH <= 0) return 1;
  return Math.min(boxW / naturalW, boxH / naturalH);
}

/**
 * True real-pixel zoom percentage for a relative zoom scale.
 * Returns 100 when the natural or box dimensions are unknown.
 */
export function realZoomPercent(
  zoomScale: number,
  naturalW: number,
  naturalH: number,
  boxW: number,
  boxH: number,
): number {
  if (
    naturalW <= 0 ||
    naturalH <= 0 ||
    boxW <= 0 ||
    boxH <= 0 ||
    !Number.isFinite(zoomScale)
  ) {
    return 100;
  }
  const fitScale = Math.min(1, fitScaleFor(naturalW, naturalH, boxW, boxH));
  return Math.round(zoomScale * fitScale * 100);
}

/**
 * Human-readable zoom readout: "Fit" at fit scale, otherwise real pixels.
 */
export function zoomLabel(
  zoomScale: number,
  naturalW: number,
  naturalH: number,
  boxW: number,
  boxH: number,
): string {
  if (zoomScale <= 1.001) return 'Fit';
  return `${realZoomPercent(zoomScale, naturalW, naturalH, boxW, boxH)}%`;
}

/**
 * Relative scale that renders the image at true 1:1 natural pixels.
 * Never goes below fit scale (1.0).
 */
export function scaleForOneToOne(
  naturalW: number,
  naturalH: number,
  boxW: number,
  boxH: number,
): number {
  if (naturalW <= 0 || naturalH <= 0 || boxW <= 0 || boxH <= 0) return 1;
  const fitScale = fitScaleFor(naturalW, naturalH, boxW, boxH);
  if (fitScale >= 1) return 1;
  return Math.max(1, 1 / fitScale);
}

/**
 * Zoom from currentScale to targetScale while keeping the pixel under the
 * pointer anchored. Pointer coordinates are relative to container center.
 */
export function zoomTowardPoint(
  currentScale: number,
  targetScale: number,
  offsetX: number,
  offsetY: number,
  pointerRelX: number,
  pointerRelY: number,
): ZoomTransform {
  if (currentScale <= 0) {
    return { scale: targetScale, offsetX, offsetY };
  }
  const ratio = targetScale / currentScale;
  return {
    scale: targetScale,
    offsetX: pointerRelX - (pointerRelX - offsetX) * ratio,
    offsetY: pointerRelY - (pointerRelY - offsetY) * ratio,
  };
}

/**
 * Clamp pan offsets so the rendered image never exposes empty space inside
 * the viewport box. renderedW/renderedH are the fitted, unscaled dimensions.
 */
export function clampPanOffsets(
  offsetX: number,
  offsetY: number,
  renderedW: number,
  renderedH: number,
  scale: number,
  boxW: number,
  boxH: number,
): PanOffsets {
  const maxOffsetX = Math.max(0, (renderedW * scale - boxW) / 2);
  const maxOffsetY = Math.max(0, (renderedH * scale - boxH) / 2);
  return {
    offsetX: maxOffsetX === 0 ? 0 : clamp(offsetX, -maxOffsetX, maxOffsetX),
    offsetY: maxOffsetY === 0 ? 0 : clamp(offsetY, -maxOffsetY, maxOffsetY),
  };
}
