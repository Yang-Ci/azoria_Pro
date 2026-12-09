#include "features/wallpaper/pet_visit.h"
#include "features/touch_extras/store.h"
#include "platform/display_pixels.h"
#include <esp_random.h>
#include <algorithm>

namespace Wallpaper::PetVisit {
namespace {
constexpr int screen = 480;
constexpr int scale = 4;
constexpr int rows = 15;  // Show the head; the body stays below the screen.
constexpr uint32_t slideMs = 500;
constexpr uint32_t lingerMs = 7000;
enum class Phase { Waiting, Rising, Peeking, Retreating };
Phase phase;
const uint8_t *sprite;
uint32_t due, started;
int left, height, retreatFrom;

void schedule(uint32_t now, bool first) {
  phase = Phase::Waiting;
  due = now + (first ? 8000 + esp_random() % 8001 : 45000 + esp_random() % 45001);
  height = 0;
}

void retreat(uint32_t now) {
  phase = Phase::Retreating;
  started = now;
  retreatFrom = height;
}
}

void start(const uint8_t *pet_frames) {
  sprite = pet_frames;
  height = 0;
  if (sprite) schedule(millis(), true);
}

bool visible() { return height > 0; }

bool advance(uint32_t now) {
  if (!sprite) return false;
  int previous = height;
  if (phase == Phase::Waiting) {
    if (static_cast<int32_t>(now - due) < 0) return false;
    left = 16 + esp_random() % (screen - TouchExtras::kPetSide * scale - 31);
    started = now;
    phase = Phase::Rising;
  }
  const uint32_t elapsed = now - started;
  switch (phase) {
    case Phase::Rising:
      height = scale * (rows * std::min(elapsed, slideMs) / slideMs);
      if (elapsed >= slideMs) {
        phase = Phase::Peeking;
        started = now;
        Serial.printf("WALLPAPER_PET,peek,x=%d,y=%d\n", left + 12 * scale, screen - height + 10 * scale);
      }
      break;
    case Phase::Peeking:
      if (elapsed >= lingerMs) retreat(now);
      break;
    case Phase::Retreating:
      if (elapsed >= slideMs) {
        schedule(now, false);
        Serial.println("WALLPAPER_PET,hidden");
      } else height = retreatFrom - scale * ((retreatFrom / scale) * elapsed / slideMs);
      break;
    case Phase::Waiting: break;
  }
  return height != previous;
}

bool dismissAt(int x, int y) {
  const int dx = x - left, dy = y - (screen - height);
  if (!sprite || dx < 0 || dx >= TouchExtras::kPetSide * scale || dy < 0 || dy >= height ||
      !sprite[(dy / scale) * TouchExtras::kPetSide + dx / scale]) return false;
  if (phase != Phase::Retreating) retreat(millis());
  Serial.println("WALLPAPER_PET,tap=retreat");
  return true;
}

void draw(uint16_t *target, uint16_t rotation) {
  // Draw only opaque runs in the idle framebuffer, over the finished JPEG.
  for (int row = 0; row < height / scale; ++row) {
    const int16_t y = screen - height + row * scale;
    const uint8_t *line = sprite + row * TouchExtras::kPetSide;
    for (int x = 0; x < TouchExtras::kPetSide;) {
      const int first = x;
      const uint8_t color = line[x++];
      while (x < TouchExtras::kPetSide && line[x] == color) ++x;
      if (!color) continue;
      const DisplayPixels::Area logical{int16_t(left + first * scale), y,
                                         int16_t(left + x * scale - 1), int16_t(y + scale - 1)};
      const auto area = DisplayPixels::panelArea(logical, screen, rotation);
      for (int py = area.y1; py <= area.y2; ++py)
        std::fill_n(target + py * screen + area.x1, area.x2 - area.x1 + 1, TouchExtras::petPalette[color]);
    }
  }
}
}
