#pragma once
#include "platform/board.h"

// Reading and decoding a frame can occupy the UI task for longer than a tap.
// Collect samples between SD chunks and JPEG blocks, then run them through the
// contact filter and LVGL input device when control returns to the UI loop.
namespace TouchSamples {
void sampleDuringPlayback();
int read(Board::TouchPoint &point, bool &more);
bool replayAlbumContact(int x, int y, int end_x, int end_y, int duration_ms);
}
