import assert from "node:assert/strict";
import test from "node:test";
import { GALLERY_GAP, GALLERY_PAGER_HEIGHT, galleryLayout } from "../src/components/meeting/galleryLayout";

test("the tenth member gets a real row and the narrow 15-person stage fits without paging", () => {
  for (const [w, h, members, columns, rows] of [
    [1050, 680, 9, 3, 3],
    [1050, 680, 10, 4, 3],
    [598, 455, 15, 4, 4],
    [1050, 680, 20, 5, 4],
  ]) {
    const grid = galleryLayout(w, h, members, 0);
    assert.deepEqual([grid.columns, grid.rows, grid.pages, grid.visible], [columns, rows, 1, members]);
  }
});

test("a focused member stays reachable across rotation and departures clamp the page", () => {
  const phone = galleryLayout(354, 582, 20, 18);
  assert.deepEqual([phone.start, phone.pageSize, phone.visible, phone.pages], [16, 8, 4, 3]);
  assert.equal(galleryLayout(1050, 680, 20, 18).page, 0);
  assert.equal(galleryLayout(354, 582, 10, 18).page, 1);
  assert.equal(galleryLayout(354, 582, 8, 18).page, 0);
  assert.equal(galleryLayout(0, 0, 0, 0).visible, 0);
});

test("tiles and pager fit the actual stage and every member appears exactly once", () => {
  for (const w of [278, 320, 390, 479, 480, 598, 720, 1040, 1760]) {
    for (const h of [148, 225, 304, 420, 464, 590, 850]) {
      for (let members = 1; members <= 50; members++) {
        let anchor = 0;
        while (anchor < members) {
          const g = galleryLayout(w, h, members, anchor);
          assert.equal(g.start, anchor);
          assert.ok(g.visible > 0 && g.visible <= g.columns * g.rows);
          assert.ok(g.columns * 140 + (g.columns - 1) * GALLERY_GAP <= w);
          const pager = g.pages > 1 ? GALLERY_PAGER_HEIGHT : 0;
          assert.ok(g.rows * 96 + (g.rows - 1) * GALLERY_GAP + pager <= h);
          anchor += g.visible;
        }
        assert.equal(anchor, members);
      }
    }
  }
});
