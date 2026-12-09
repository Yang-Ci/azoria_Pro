#pragma once

#include <stdint.h>

namespace Wallpaper::PetVisit {
void start(const uint8_t *pet_frames);
bool visible();
bool advance(uint32_t now);
void draw(uint16_t *target, uint16_t rotation);
bool dismissAt(int x, int y);
}
