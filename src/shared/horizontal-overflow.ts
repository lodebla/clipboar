export interface HorizontalOverflowMetrics {
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
}

export interface HorizontalOverflowState {
  hasOverflow: boolean;
  canScrollBack: boolean;
  canScrollForward: boolean;
}

const EDGE_TOLERANCE_PX = 1;

export function getHorizontalOverflowState(
  metrics: HorizontalOverflowMetrics,
): HorizontalOverflowState {
  const maxScrollLeft = Math.max(0, metrics.scrollWidth - metrics.clientWidth);
  const hasOverflow = maxScrollLeft > EDGE_TOLERANCE_PX;
  return {
    hasOverflow,
    canScrollBack: hasOverflow && metrics.scrollLeft > EDGE_TOLERANCE_PX,
    canScrollForward:
      hasOverflow && metrics.scrollLeft < maxScrollLeft - EDGE_TOLERANCE_PX,
  };
}

export function getHorizontalPageDistance(clientWidth: number): number {
  return Math.max(120, Math.round(clientWidth * 0.7));
}
