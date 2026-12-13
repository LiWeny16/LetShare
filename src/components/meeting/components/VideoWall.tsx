import { useLayoutEffect, useRef, useState } from "react";
import { Box, IconButton, Stack, Tooltip, Typography } from "@mui/material";
import ChevronLeftIcon from "@mui/icons-material/ChevronLeft";
import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import { useTranslation } from "react-i18next";
import type { MemberTileData } from "../types";
import { GALLERY_GAP, GALLERY_PAGER_HEIGHT, galleryLayout } from "../galleryLayout";
import { MemberTile } from "./MemberTile";

interface VideoWallProps {
  tiles: MemberTileData[];
  anchor: number;
  onPage: (anchor: number) => void;
  onSelectFocus: (key: string) => void;
}

/** Only the visual tiles are paginated. The room owns all audio and subscriptions. */
export function VideoWall({ tiles, anchor, onPage, onSelectFocus }: VideoWallProps) {
  const { t } = useTranslation();
  const wall = useRef<HTMLDivElement>(null);
  const swipe = useRef<{ x: number; y: number } | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });

  useLayoutEffect(() => {
    const el = wall.current;
    if (!el) return;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = el;
      // A hidden gallery (expanded minutes) has no useful dimensions.
      if (!width || !height) return;
      setSize(old => old.width === width && old.height === height ? old : { width, height });
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const { width, height } = size;
  const { page, pages, pageSize, start, visible, columns, rows } = galleryLayout(width, height, tiles.length, anchor);
  const go = (to: number) => {
    if (to >= 0 && to < pages && page !== to) onPage(to * pageSize);
  };
  const prev = t("download.previousPage", "上一页");
  const next = t("download.nextPage", "下一页");
  const lastRow = visible % columns;
  const gridHeight = height - (pages > 1 ? GALLERY_PAGER_HEIGHT : 0);
  const cellWidth = (width - (columns - 1) * GALLERY_GAP) / columns;
  // Keep the last page of a large meeting, or a pair of landscape cameras,
  // from stretching into tall strips.
  const maxHeight = Math.max(96, cellWidth / 1.25) * rows + (rows - 1) * GALLERY_GAP;

  return (
    <Box ref={wall} data-testid="meeting-gallery" data-page={page + 1} data-pages={pages}
      sx={{ flex: 1, minHeight: 0, minWidth: 0, display: "flex", flexDirection: "column" }}
      onTouchStart={event => {
        const touch = event.touches[0];
        swipe.current = pages > 1 && event.touches.length === 1 && touch ? { x: touch.clientX, y: touch.clientY } : null;
      }}
      onTouchCancel={() => { swipe.current = null; }}
      onTouchEnd={event => {
        const origin = swipe.current;
        swipe.current = null;
        const touch = event.changedTouches[0];
        if (!origin || !touch) return;
        const dx = touch.clientX - origin.x;
        if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(touch.clientY - origin.y) * 1.5) go(page + (dx < 0 ? 1 : -1));
      }}
    >
      <Box sx={{ flex: 1, minHeight: 0, display: "grid", placeItems: "center", gridTemplateColumns: "minmax(0, 1fr)", gridTemplateRows: "minmax(0, 1fr)" }}>
        {!tiles.length ? <Typography color="text.secondary">{t("meeting.noMembers", "暂无成员")}</Typography> : width > 0 && (
          <Box sx={{
            display: "grid", width: "100%", height: "100%", minHeight: 0,
            maxHeight: visible === 1 ? undefined : maxHeight,
            maxWidth: Math.max(144, (gridHeight - (rows - 1) * GALLERY_GAP) / rows * 2.1) * columns + (columns - 1) * GALLERY_GAP,
            gap: `${GALLERY_GAP}px`,
            gridTemplateColumns: `repeat(${columns * 2}, minmax(0, 1fr))`,
            gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
          }}>
            {tiles.slice(start, start + visible).map((tile, i) => (
              // Half-column tracks center the last row without resizing its tiles.
              <Box key={tile.tileKey} sx={{
                minWidth: 0, minHeight: 0,
                gridColumn: lastRow && i === visible - lastRow ? `${columns - lastRow + 1} / span 2` : "span 2",
              }}>
                <MemberTile tile={{ ...tile, isExpanded: true }} isFocused={false} onFocus={() => onSelectFocus(tile.tileKey)} />
              </Box>
            ))}
          </Box>
        )}
      </Box>
      {pages > 1 && (
        <Stack direction="row" alignItems="center" justifyContent="center" spacing={1}
          sx={{ height: GALLERY_PAGER_HEIGHT, flexShrink: 0, pt: "4px", boxSizing: "border-box" }}>
          <Tooltip title={prev}><span><IconButton data-testid="meeting-gallery-prev" aria-label={prev} disabled={!page} onClick={() => go(page - 1)}>
            <ChevronLeftIcon />
          </IconButton></span></Tooltip>
          <Typography component="span" aria-live="polite" sx={{ fontSize: 14, fontVariantNumeric: "tabular-nums", fontWeight: 600, color: "text.secondary" }}>
            {page + 1} / {pages}
          </Typography>
          <Tooltip title={next}><span><IconButton data-testid="meeting-gallery-next" aria-label={next} disabled={page === pages - 1} onClick={() => go(page + 1)}>
            <ChevronRightIcon />
          </IconButton></span></Tooltip>
        </Stack>
      )}
    </Box>
  );
}
