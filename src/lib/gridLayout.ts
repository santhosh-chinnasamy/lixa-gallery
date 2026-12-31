// Cell padding inside the virtual wrapper. 8px per side gives a 16px
// gutter between cards and leaves unclipped air outside the 4px outward
// ring (ring-offset-2 + ring-2) within `contain: layout style paint`.
export const GRID_CELL_PADDING_PX = 8;

// Card.Root renders a 1px top border and a 1px bottom border.
export const GRID_CARD_BORDER_PX = 2;

// Width bucket divisor: a column needs gridSize plus this gap.
export const GRID_COLUMN_GAP_FACTOR = 16;

// Cards never grow beyond this multiple of the requested grid size.
export const GRID_MAX_CARD_SCALE = 1.5;

export interface GridLayout {
  columns: number;
  columnWidth: number;
  cardWidth: number;
  rowHeight: number;
}

export function computeGridLayout(
  containerWidth: number,
  gridSize: number,
): GridLayout {
  const widthBucket = Math.floor(containerWidth / 16) * 16;
  const columns =
    widthBucket > 0
      ? Math.max(
          1,
          Math.floor(widthBucket / (gridSize + GRID_COLUMN_GAP_FACTOR)),
        )
      : 1;
  const columnWidth =
    columns > 0 && containerWidth > 0 ? containerWidth / columns : 0;
  const cardWidth =
    columnWidth > 0
      ? Math.max(
          0,
          Math.min(
            columnWidth - GRID_CELL_PADDING_PX * 2,
            gridSize * GRID_MAX_CARD_SCALE,
          ),
        )
      : 0;
  const rowHeight = Math.max(
    gridSize + GRID_CELL_PADDING_PX * 2 + GRID_CARD_BORDER_PX,
    Math.ceil(cardWidth) + GRID_CARD_BORDER_PX + GRID_CELL_PADDING_PX * 2,
  );
  return { columns, columnWidth, cardWidth, rowHeight };
}
