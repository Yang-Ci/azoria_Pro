#pragma once
#include "platform/board.h"

// Reading and decoding a frame can occupy the UI task for longer than a tap.
// Collect samples between SD chunks, JPEG blocks and LVGL strips, then run them through the
// contact filter and LVGL input device when control returns to the UI loop.
namespace TouchSamples {
struct Sample {
  Board::TouchPoint point{};
  int count = 0;
  uint32_t sampled_at = 0;
};
void sampleDuringRender();
Sample read(bool &more);
bool replayAlbumContact(int x, int y, int end_x, int end_y, int duration_ms);
}
