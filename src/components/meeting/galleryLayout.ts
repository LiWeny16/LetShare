// The stage can be much smaller than the viewport, especially with the
// resizable side panel open. Reserve space for controls before fitting tiles.
export const GALLERY_GAP = 8;
export const GALLERY_PAGER_HEIGHT = 44;
const MIN_WIDTH = 140;
const MIN_HEIGHT = 96;

function fit(length: number, minimum: number) {
  return Math.max(1, Math.floor((length + GALLERY_GAP) / (minimum + GALLERY_GAP)));
}

/** Pick a grid using the size of the usable video, including the last row.
 * Fit all members before reserving a pager so it never creates an extra page.
 */
export function galleryLayout(width: number, height: number, count: number, anchor: number) {
  const maxColumns = fit(width, MIN_WIDTH);
  const limit = width < 480 ? 8 : 25;
  const capacity = (h: number) => Math.min(limit, maxColumns * fit(h, MIN_HEIGHT));
  const usableHeight = Math.max(1, height - (count > capacity(height) ? GALLERY_PAGER_HEIGHT : 0));
  const pageSize = capacity(usableHeight);
  const pages = Math.max(1, Math.ceil(count / pageSize));
  const page = Math.min(pages - 1, Math.floor(Math.max(0, anchor) / pageSize));
  const start = page * pageSize;
  const visible = Math.min(pageSize, count - start);
  const maxRows = fit(usableHeight, MIN_HEIGHT);
  let columns = 1;
  let best = -1;
  for (let c = 1; c <= Math.min(maxColumns, visible); c++) {
    const rows = Math.ceil(visible / c);
    if (rows > maxRows) continue;
    const w = (width - (c - 1) * GALLERY_GAP) / c;
    const h = (usableHeight - (rows - 1) * GALLERY_GAP) / rows;
    // Prefer landscape tiles, but don't give up a whole row for a minor
    // aspect-ratio improvement when a nearly square grid fits better.
    const score = Math.min(w / 1.5, h) * Math.sqrt(visible / (c * rows));
    if (score > best) {
      best = score;
      columns = c;
    }
  }
  const rows = Math.max(1, Math.ceil(visible / columns));
  return { columns, rows, page, pages, pageSize, start, visible };
}
