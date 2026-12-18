#include <cassert>
#include <vector>
#include "platform/display_pixels.h"

using namespace DisplayPixels;
using Frame = std::vector<uint16_t>;
constexpr int side = 480;
constexpr Area full{0, 0, 479, 479};
constexpr Area viewport{0, 82, 479, 479};

void check(uint16_t rotation, bool vertical, bool cached = false) {
  PowerRows rows;
  SolidTiles tiles;
  Frame logical(side * side), front(side * side);
  // Broad solid patches, alternating colours and fine detail inside some tiles.
  for (int y = 0; y < side; ++y) for (int x = 0; x < side; ++x) {
    logical[y * side + x] = (x / 96 + y / 80) % 3;
    if ((x + y) % 157 == 0) logical[y * side + x] = x + 101;
  }
  for (int y = 0; y < side; y += 16)
    tiles.observe(logical.data() + y * side, {0, int16_t(y), 479, int16_t(y + 15)});
  writeArea(logical.data(), front.data(), side, full, rotation);
  if (cached) rows.observe(front.data(), full, false);
  // An ordinary partial refresh must revoke a previously solid tile.
  logical[117 * side + 42] = 0x9abc;
  tiles.observe(&logical[117 * side + 42], {42,117,42,117});
  writeArea(logical.data(), front.data(), side, full, rotation);
  if (cached) rows.observe(front.data(), panelArea({42,117,42,117}, side, rotation), false);
  Frame idle = front;
  int previous = 0, shared = 0;
  uint32_t saved = 0;
  for (int position : {9,21,52,60,36,17,85,174,96,32,7,215,222,3,390,383,17,1}) {
    const Frame visible = front;
    Frame reference = idle;
    Area strip{};
    const int delta = position - previous;
    if (vertical) {
      assert(copyScrolledArea(front.data(), reference.data(), side, viewport, delta, rotation));
      assert(copyScrolledArea(front.data(), idle.data(), side, viewport, delta, rotation,
                              &tiles, cached ? &rows : nullptr));
      strip = {0, int16_t(delta > 0 ? side - delta : 82), 479, int16_t(delta > 0 ? 479 : 81 - delta)};
    } else {
      slidePage(front.data(), reference.data(), side, previous, position, rotation, shared);
      strip = slidePage(front.data(), idle.data(), side, previous, position, rotation, shared, &tiles, &saved);
      shared = previous < position ? previous : position;
    }
    assert(front == visible && idle == reference);
    // Paint different data on each reversal, even when revisiting a coordinate.
    Frame paint((strip.x2 - strip.x1 + 1) * (strip.y2 - strip.y1 + 1), 0x1000 + position);
    writeArea(paint.data(), idle.data(), side, strip, rotation);
    if (cached) rows.observe(idle.data(), panelArea(strip, side, rotation), true);
    idle.swap(front);
    if (cached && position == 85) {
      rows.move(front.data(), idle.data(), panelArea(viewport, side, rotation), 0);
      assert(idle == front);
      const auto label = panelArea({113,163,248,205}, side, rotation);
      for (int y = label.y1; y <= label.y2; ++y)
        for (int x = label.x1; x <= label.x2; ++x)
          idle[y * side + x] = front[y * side + x] = x < label.x1 + 40 ? y : 0xabcd;
      rows.observe(front.data(), label, false);
    }
    previous = position;
  }
  if (!vertical) assert(saved > 0);
  tiles.clear();
  saved = 0;
  slidePage(front.data(), idle.data(), side, 0, 16, rotation, 0, &tiles, &saved);
  assert(!saved);
}

// Straight borders repeat across draw strips. A label edit invalidates only
// its own span. Repeated but different pixels can be copied from the pattern.
void repeatedBorders() {
  PowerRows rows;
  Frame source(side * side);
  for (int i = 0; i < side * side; ++i) source[i] = i % 32 ? 17 : 21;
  for (int y = 0; y < side; y += 16)
    rows.observe(source.data(), {0, int16_t(y), 479, int16_t(y + 15)}, false);
  source[128 * side + 33] = 0x1234;
  rows.observe(source.data(), {33,128,33,128}, false);
  Frame idle = source, expected = source;
  assert(copyScrolledArea(source.data(), expected.data(), side, viewport, 1, 0));
  assert(copyScrolledArea(source.data(), idle.data(), side, viewport, 1, 0, nullptr, &rows));
  assert(rows.skipped == 397 * side - 64 && rows.from_pattern == 32);
  assert(idle == expected);
}

void fullCache() {
  PowerRows rows;
  Frame source(side * side);
  for (int i = 0; i < side * side; ++i) source[i] = (i / 32) % 67;
  rows.observe(source.data(), full, false);
  Frame idle = source, expected = source;
  assert(copyScrolledArea(source.data(), expected.data(), side, viewport, -37, 180));
  assert(copyScrolledArea(source.data(), idle.data(), side, viewport, -37, 180, nullptr, &rows));
  assert(rows.from_pattern > 0 && rows.from_pattern < 361 * side);
  assert(idle == expected);
}

int main() {
  repeatedBorders();
  fullCache();
  check(0, true, true);
  check(180, true, true);
  for (uint16_t rotation : {0, 90, 180, 270}) {
    check(rotation, false);
    check(rotation, true);
  }
}
