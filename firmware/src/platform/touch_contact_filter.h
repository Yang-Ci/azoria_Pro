#pragma once

#include "platform/board.h"

// Reject isolated reports without requiring a swipe to stop moving first.
class TouchContactFilter {
 public:
  void reset() { pressed_ = false; press_samples_ = 0; release_samples_ = 0; }
  bool update(int count, const Board::TouchPoint &point, uint32_t sampled_at) {
    if (count > 0) {
      point_ = point;
      release_samples_ = 0;
      // Preserve the first sample for edge recognition. LVGL still sees
      // the latest position only after confirmation, never a noise sample.
      if (!pressed_ && ++press_samples_ < 2) {
        origin_ = point;
        started_at_ = sampled_at;
        return false;
      }
      pressed_ = true;
      press_samples_ = 0;
      return true;
    }
    press_samples_ = 0;
    if (pressed_) {
      // Measure to the first missing contact in the confirmed release.
      // A brief gap is discarded when the next valid sample arrives.
      if (!release_samples_) duration_ms_ = sampled_at - started_at_;
      if (++release_samples_ < 3) return true;
    }
    reset();
    return false;
  }
  const Board::TouchPoint &origin() const { return origin_; }
  uint32_t releasedDurationMs() const { return duration_ms_; }
  const Board::TouchPoint &point() const { return point_; }

 private:
  Board::TouchPoint point_{}, origin_{};
  uint32_t started_at_ = 0, duration_ms_ = 0;
  uint8_t press_samples_ = 0;
  uint8_t release_samples_ = 0;
  bool pressed_ = false;
};
