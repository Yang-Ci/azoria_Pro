#pragma once

#include "features/display_control/motion.h"

namespace DisplayControl::Navigation {

// Home panels stay mounted. A second level is used by lyrics and TF details.
struct Page {
  lv_obj_t *view;
  void (*close)();
  lv_obj_t *overlay;
};

inline Page pages[2]{};
inline int depth = 0;
inline bool tracking = false, dragging = false, down = false;
inline int offset = 0;
inline lv_point_t origin{};

inline lv_obj_t *currentView() {
  return depth ? pages[depth - 1].view : nullptr;
}

inline void translate(void *target, int32_t x) {
  if ((offset == 0) != (x == 0)) {
    // Request the next frame promptly while dragging or rebounding. The
    // panel's scan boundary still controls when the buffers may be swapped.
    lv_timer_set_period(lv_disp_get_default()->refr_timer, x ? 12 : LV_DISP_DEF_REFR_PERIOD);
  }
  offset = x;
  lv_obj_set_x(static_cast<lv_obj_t *>(target), x);
}

inline void reset() {
  if (depth) {
    auto *view = pages[depth - 1].view;
    lv_anim_del(view, translate);
    if (offset) {
      translate(view, 0);
      lv_obj_invalidate(lv_scr_act());
    }
  }
  tracking = dragging = false;
}

inline void remove(lv_obj_t *view) {
  for (int i = 0; i < depth; ++i) {
    if (pages[i].view != view) continue;
    reset();
    depth = i;
    return;
  }
}

// Register a gesture target without moving it. Button navigation is immediate.
inline void enter(lv_obj_t *view, void (*close)(), lv_obj_t *overlay = nullptr, bool nested = false) {
  reset();
  if (!nested) depth = 0;
  if (depth > 1) depth = 1;
  pages[depth++] = {view, close, overlay};
}

inline void back(lv_event_t *) {
  if (!depth) return;
  reset();
  const auto page = pages[--depth];
  page.close();
}

inline void reboundFinished(lv_anim_t *) {
  lv_obj_invalidate(lv_scr_act());
}

// Called after contact filtering, before LVGL dispatches gestures or clicks.
// Once the edge drag wins, LVGL sends PRESS_LOST instead of a stray click.
inline void contact(const lv_indev_data_t &data, lv_point_t start, uint32_t released_duration_ms) {
  const bool pressed = data.state == LV_INDEV_STATE_PR;
  const bool first = pressed && !down;
  down = pressed;
  if (!depth) return;
  if (first) {
    const auto &page = pages[depth - 1];
    if (offset) {
      reset();
      lv_obj_update_layout(lv_scr_act());
    }
    origin = start;
    tracking = origin.x < 24 && (!page.overlay || lv_obj_has_flag(page.overlay, LV_OBJ_FLAG_HIDDEN));
    return;
  }
  if (!tracking) return;
  if (!pressed) {
    tracking = false;
    if (dragging) {
      dragging = false;
      if (offset >= 136 || (offset >= 72 && released_duration_ms <= 240)) {
        back(nullptr);
      } else if (offset) {
        Motion::animate(pages[depth - 1].view, translate, offset, 0, 130, 0, reboundFinished);
      }
    }
    return;
  }
  const int dx = data.point.x - origin.x;
  const int dy = LV_ABS(data.point.y - origin.y);
  if (!dragging) {
    if (lv_indev_get_scroll_obj(lv_indev_get_act())) { tracking = false; return; }
    if (dx < -8 || (dy >= 9 && dx < 2 * dy)) { tracking = false; return; }
    if (dx < 10) return;
    dragging = true;
    lv_indev_wait_release(lv_indev_get_act());
  }
  translate(pages[depth - 1].view, dx > 0 ? dx : 0);
}

}  // namespace DisplayControl::Navigation
