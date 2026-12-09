#include "platform/touch_samples.h"
#include <Arduino.h>

namespace TouchSamples {
namespace {
struct Sample { Board::TouchPoint point{}; int count = 0; };
Sample samples[48];
unsigned first = 0, count = 0;
uint32_t last_sample = 0;
struct Trace { int x, y, end_x, end_y, duration; uint32_t start; } trace{};

Sample sample() {
  Sample s;
  s.count = Board::readTouches(&s.point, 1);
  if (trace.duration && s.count <= 0) {
    const uint32_t elapsed = millis() - trace.start;
    if (elapsed < unsigned(trace.duration)) {
      const int t = min(int(elapsed), trace.duration * 3 / 4);
      const int span = trace.duration * 3 / 4;
      s.point.x = trace.x + (trace.end_x - trace.x) * t / span;
      s.point.y = trace.y + (trace.end_y - trace.y) * t / span;
      s.count = 1;
    } else trace.duration = 0;
  } else if (s.count > 0) trace.duration = 0;
  last_sample = millis();
  return s;
}
}

void sampleDuringPlayback() {
  if (millis() - last_sample < 8 || count == 48) return;
  samples[(first + count) % 48] = sample();
  ++count;
}

int read(Board::TouchPoint &point, bool &more) {
  Sample s;
  if (count) {
    s = samples[first];
    first = (first + 1) % 48;
    --count;
  } else s = sample();
  more = count > 0;
  point = s.point;
  return s.count;
}

// Local USB diagnostics use the same logical coordinates as rotated touch
// input. Real FT6336U contacts take precedence over a replay.
bool replayAlbumContact(int x, int y, int end_x, int end_y, int duration_ms) {
  if (trace.duration || x < 0 || x >= 480 || y < 0 || y >= 480 ||
      end_x < 0 || end_x >= 480 || end_y < 0 || end_y >= 480 ||
      duration_ms < 50 || duration_ms > 2000) return false;
  trace = {x, y, end_x, end_y, duration_ms, millis()};
  return true;
}
}
