#pragma once
#include "platform/board.h"

// JPEG decoding can occupy the UI task for longer than a quick tap. Collect
// raw contact samples between JPEG blocks, then pass them through the normal
// contact filter and LVGL input device when control returns to the UI loop.
namespace TouchSamples {
void sampleDuringDecode();
int read(Board::TouchPoint &point, bool &more);
bool replayAlbumContact(int x, int y, int end_x, int end_y, int duration_ms);
}
