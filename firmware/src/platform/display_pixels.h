#pragma once

#include <stdint.h>
#include <string.h>

namespace DisplayPixels {

struct Area { int16_t x1, y1, x2, y2; };

inline Area panelArea(Area area, int side, uint16_t rotation) {
  if (rotation == 90) return {static_cast<int16_t>(side - 1 - area.y2), area.x1,
                             static_cast<int16_t>(side - 1 - area.y1), area.x2};
  if (rotation == 180) return {static_cast<int16_t>(side - 1 - area.x2),
                              static_cast<int16_t>(side - 1 - area.y2),
                              static_cast<int16_t>(side - 1 - area.x1),
                              static_cast<int16_t>(side - 1 - area.y1)};
  if (rotation == 270) return {area.y1, static_cast<int16_t>(side - 1 - area.x2),
                              area.y2, static_cast<int16_t>(side - 1 - area.x1)};
  return area;
}

// Input is a packed LVGL draw area in internal RAM. Only the idle panel buffer
// is written. Build physical rows locally, including the 90/270-degree paths.
inline void __attribute__((optimize("O3"))) writeArea(const uint16_t *source, uint16_t *target, int side,
                      Area logical, uint16_t rotation) {
  const int width = logical.x2 - logical.x1 + 1;
  const int height = logical.y2 - logical.y1 + 1;
  const Area physical = panelArea(logical, side, rotation);
  uint16_t row[480];
  const int physical_width = physical.x2 - physical.x1 + 1;
  for (int y = physical.y1; y <= physical.y2; ++y) {
    const int local_y = y - physical.y1;
    uint16_t *destination = target + y * side + physical.x1;
    if (rotation == 0) {
      memcpy(destination, source + local_y * width, width * sizeof(uint16_t));
      continue;
    }
    if (rotation == 180) {
      const uint16_t *input = source + (height - local_y) * width;
      for (int x = 0; x < physical_width; ++x) row[x] = *--input;
    } else if (rotation == 90) {
      const uint16_t *input = source + (height - 1) * width + local_y;
      for (int x = 0; x < physical_width; ++x) {
        row[x] = *input;
        if (x + 1 < physical_width) input -= width;
      }
    } else {
      const uint16_t *input = source + width - 1 - local_y;
      for (int x = 0; x < physical_width; ++x) {
        row[x] = *input;
        if (x + 1 < physical_width) input += width;
      }
    }
    memcpy(destination, row, physical_width * sizeof(uint16_t));
  }
}

// Coordinates are already in scanout order. The two buffers are distinct.
inline void copyRect(const uint16_t *source, uint16_t *target, int side, Area dst, int source_delta) {
  const int start = dst.y1 * side + dst.x1;
  const int width = dst.x2 - dst.x1 + 1;
  const int rows = dst.y2 - dst.y1 + 1;
  if (width == side) {
    memcpy(target + start, source + (start + source_delta), width * rows * sizeof(uint16_t));
  } else {
    for (int row = 0; row < rows; ++row) {
      const int index = start + row * side;
      memcpy(target + index, source + (index + source_delta), width * sizeof(uint16_t));
    }
  }
}

// A tag names an exact 64-byte pixel span, never a hash. Tags are immutable
// while either buffer can refer to them. Zero means "copy from the panel".
// Keep separate maps so reversing direction and newly exposed rows never
// invalidate the rest of the scroll surface.
class PowerRows {
  static constexpr int side = 480, span = 32, groups = side / span;
  static constexpr int capacity = 48;
  uint8_t tags[2][side][groups]{};
  uint16_t patterns[capacity][span]{};
  int used = 0, front = 0;

  uint8_t identify(const uint16_t *pixels, bool has_previous, uint8_t above) {
    if (above && !memcmp(patterns[above - 1], pixels, sizeof(patterns[0]))) return above;
    // Keep scarce pattern slots for backgrounds and straight borders.
    int transitions = 0;
    for (int i = 1; i < span; ++i)
      if (pixels[i] != pixels[i - 1] && ++transitions > 3) return 0;
    for (int i = 0; i < used; ++i) {
      if (patterns[i][0] == pixels[0] && !memcmp(patterns[i], pixels, sizeof(patterns[i])))
        return i + 1;
    }
    // Avoid filling the table with glyph edges and rounded corners.
    if (used == capacity || (transitions && (!has_previous ||
        memcmp(pixels, pixels - side, sizeof(patterns[0]))))) return 0;
    memcpy(patterns[used], pixels, sizeof(patterns[used]));
    return ++used;
  }

 public:
  uint32_t skipped = 0, from_pattern = 0;

  // Called after writing the draw strip, in physical coordinates. A normal
  // flush synchronizes both buffers. A scroll updates only the new front.
  void observe(const uint16_t *frame, Area area, bool scrolling) {
    for (int y = area.y1; y <= area.y2; ++y) {
      for (int g = area.x1 / span; g <= area.x2 / span; ++g) {
        const int x = g * span;
        // An incomplete span may include pixels outside this flush.
        const uint8_t id = x < area.x1 || x + span - 1 > area.x2
            ? 0 : identify(frame + y * side + x, y > area.y1, y ? tags[front][y - 1][g] : 0);
        tags[front][y][g] = id;
        if (!scrolling) tags[1 - front][y][g] = id;
      }
    }
  }

  // Full physical rows only. A zero delta reconciles the idle buffer
  // before a partial redraw, leaving the two tag maps interchangeable.
  void move(const uint16_t *source, uint16_t *target, Area dst, int delta) {
    uint32_t saved = 0, cached = 0;
    for (int y = dst.y1; y <= dst.y2; ++y) {
      const int sy = y + delta;
      const auto *in = tags[front][sy];
      auto *out = tags[1 - front][y];
      for (int g = 0; g < groups;) {
        const uint8_t id = in[g];
        const int x = g * span;
        if (!id) {
          const int first = g;
          do { out[g++] = 0; } while (g < groups && !in[g]);
          memcpy(target + y * side + x, source + sy * side + x,
                 (g - first) * sizeof(patterns[0]));
          continue;
        }
        if (id == out[g]) saved += span;
        else {
          memcpy(target + y * side + x, patterns[id - 1], sizeof(patterns[0]));
          cached += span;
          out[g] = id;
        }
        ++g;
      }
    }
    skipped = saved;
    from_pattern = cached;
    front = 1 - front;
  }
};

// A small map of proven solid RGB565 tiles in the last stationary frame.
// Both panel buffers start in sync. During a slide they contain that frame at
// two different offsets. Only skip a write when both projections of a tile
// are entirely the same colour. No framebuffer reads are needed to decide.
class SolidTiles {
  static constexpr int tile = 16, side = 480, grid = side / tile;
  uint16_t colors[grid][grid]{};
  uint32_t known[grid]{};
  int visible = 0, idle = 0, first = 0, end = side;

  bool solid(int x, int y, uint16_t color) const {
    return (known[y] & (1u << x)) && colors[y][x] == color;
  }

  // A translated tile spans at most two tiles along the motion axis.
  bool matches(int x, int y, bool vertical, int shift, uint16_t &color) const {
    const int start = (vertical ? y : x) * tile - shift;
    if (start < first || start + tile > end) return false;
    const int a = start / tile, b = (start + tile - 1) / tile;
    const int col = vertical ? x : a, row = vertical ? a : y;
    if (!(known[row] & (1u << col))) return false;
    color = colors[row][col];
    return a == b || solid(vertical ? x : b, vertical ? b : y, color);
  }

 public:
  void clear() {
    memset(known, 0, sizeof(known));
    visible = idle = first = 0;
    end = side;
  }

  // Inspect packed LVGL strips while they are still hot in the CPU cache.
  // Partial writes conservatively discard any intersecting tile.
  void observe(const uint16_t *pixels, Area area) {
    const int width = area.x2 - area.x1 + 1;
    for (int y = area.y1 / tile; y <= area.y2 / tile; ++y) {
      for (int x = area.x1 / tile; x <= area.x2 / tile; ++x) {
        known[y] &= ~(1u << x);
        const int top = y * tile, left = x * tile;
        if (left < area.x1 || top < area.y1 || left + tile - 1 > area.x2 ||
            top + tile - 1 > area.y2) continue;
        const auto *p = pixels + (top - area.y1) * width + left - area.x1;
        const uint16_t color = *p;
        bool uniform = true;
        for (int row = 0; row < tile && uniform; ++row) {
          for (int col = 0; col < tile; ++col) {
            if (p[row * width + col] != color) { uniform = false; break; }
          }
        }
        if (uniform) {
          colors[y][x] = color;
          known[y] |= 1u << x;
        }
      }
    }
  }

  // Copy retained pixels only. LVGL paints the newly exposed strip. Narrow
  // the original coordinate range on every step so reversals cannot reuse
  // content that scrolled out of view and has since been repainted.
  uint32_t move(const uint16_t *source, uint16_t *target, Area destination,
                bool vertical, int step, uint16_t rotation) {
    const int next = visible + step;
    const int lo = (vertical ? destination.y1 : destination.x1) - next;
    const int hi = (vertical ? destination.y2 : destination.x2) + 1 - next;
    if (first < lo) first = lo;
    if (end > hi) end = hi;
    // Merge writes along physical rows, including on a quarter-turned panel.
    Area previous = destination;
    if (vertical) { previous.y1 -= step; previous.y2 -= step; }
    else { previous.x1 -= step; previous.x2 -= step; }
    const Area src = panelArea(previous, side, rotation);
    const Area dst = panelArea(destination, side, rotation);
    const int delta = (src.y1 - dst.y1) * side + src.x1 - dst.x1;
    uint32_t skipped = 0;
    for (int y = dst.y1 / tile; y <= dst.y2 / tile; ++y) {
      const int top = y * tile < dst.y1 ? dst.y1 : y * tile;
      const int bottom = (y + 1) * tile - 1 > dst.y2 ? dst.y2 : (y + 1) * tile - 1;
      int left = dst.x1;
      auto copyUntil = [&](int right) {
        if (right > left) copyRect(source, target, side,
            {int16_t(left), int16_t(top), int16_t(right - 1), int16_t(bottom)}, delta);
      };
      for (int x = (dst.x1 + tile - 1) / tile; x < (dst.x2 + 1) / tile; ++x) {
        const Area logical = panelArea({int16_t(x), int16_t(y), int16_t(x), int16_t(y)},
                                       grid, (360 - rotation) % 360);
        uint16_t a, b;
        if (!matches(logical.x1, logical.y1, vertical, next, a) ||
            !matches(logical.x1, logical.y1, vertical, idle, b) || a != b) continue;
        copyUntil(x * tile);
        left = (x + 1) * tile;
        skipped += tile * (bottom - top + 1);
      }
      copyUntil(dst.x2 + 1);
    }
    idle = visible;
    visible = next;
    return skipped;
  }
};

// Both buffers already contain the same leftmost shared_columns of background.
// Keep them in place, move the foreground and let LVGL draw the exposed strip.
inline Area slidePage(const uint16_t *source, uint16_t *target, int side,
                      int previous, int next, uint16_t rotation, int shared_columns,
                      SolidTiles *tiles = nullptr, uint32_t *saved = nullptr) {
  const int16_t edge = side - 1;
  const int fixed = previous < next ? previous : next;
  const int moving = side - (previous > next ? previous : next);
  auto copy = [&](int from, int to, int count) {
    if (!count) return;
    auto strip = [&](int x) {
      return panelArea({static_cast<int16_t>(x), 0, static_cast<int16_t>(x + count - 1), edge},
                       side, rotation);
    };
    const Area src = strip(from), dst = strip(to);
    copyRect(source, target, side, dst, (src.y1 - dst.y1) * side + src.x1 - dst.x1);
  };
  if (shared_columns < fixed) copy(shared_columns, shared_columns, fixed - shared_columns);
  if (tiles && side == 480 && moving) {
    // The right edge is clipped on a reversal. The moving interval always
    // starts at next and has length side - max(previous, next).
    const Area destination{int16_t(next), 0, int16_t(next + moving - 1), edge};
    const auto count = tiles->move(source, target, destination, false, next - previous, rotation);
    if (saved) *saved += count;
  } else copy(previous, next, moving);
  if (next > previous) return {static_cast<int16_t>(previous), 0, static_cast<int16_t>(next - 1), edge};
  return {static_cast<int16_t>(side - previous + next), 0, edge, edge};
}

// Copy the retained part of a vertically scrolled viewport from the visible
// framebuffer into the idle framebuffer. The exposed rows are rendered by
// LVGL afterwards. Distinct source/target buffers keep scanout untouched.
inline bool copyScrolledArea(const uint16_t *source, uint16_t *target, int side,
                             Area viewport, int delta, uint16_t rotation, SolidTiles *tiles = nullptr,
                             PowerRows *rows = nullptr) {
  const int height = viewport.y2 - viewport.y1 + 1;
  if (delta == 0 || delta <= -height || delta >= height) return false;
  Area destination = viewport;
  if (delta > 0) destination.y2 -= delta;
  else destination.y1 -= delta;
  if (rows && side == 480 && viewport.x1 == 0 && viewport.x2 == side - 1 &&
      (rotation == 0 || rotation == 180)) {
    rows->move(source, target, panelArea(destination, side, rotation), rotation == 180 ? -delta : delta);
    return true;
  }
  if (tiles && side == 480) {
    tiles->move(source, target, destination, true, -delta, rotation);
    return true;
  }
  Area previous = destination;
  previous.y1 += delta;
  previous.y2 += delta;
  const Area to = panelArea(destination, side, rotation);
  const Area from = panelArea(previous, side, rotation);
  copyRect(source, target, side, to, (from.y1 - to.y1) * side + from.x1 - to.x1);
  return true;
}

inline void syncArea(const uint16_t *source, uint16_t *target, int side,
                     Area logical, uint16_t rotation) {
  const Area physical = panelArea(logical, side, rotation);
  const size_t bytes = (physical.x2 - physical.x1 + 1) * sizeof(uint16_t);
  if (physical.x2 - physical.x1 + 1 == side) {
    const size_t offset = physical.y1 * side;
    memcpy(target + offset, source + offset,
           static_cast<size_t>(physical.y2 - physical.y1 + 1) * bytes);
    return;
  }
  for (int y = physical.y1; y <= physical.y2; ++y) {
    const size_t offset = y * side + physical.x1;
    memcpy(target + offset, source + offset, bytes);
  }
}

}  // namespace DisplayPixels
