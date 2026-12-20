#pragma once

#include "ui/assets/app_fonts.h"

namespace AlbumControls {
constexpr uint32_t ink = 0xF4F6F8, secondary = 0xA0A5AB;
constexpr uint32_t accent = 0xDDF4FF, hairline = 0x28292B;

inline void hideIf(lv_obj_t *obj, bool hidden) {
  if (hidden) lv_obj_add_flag(obj, LV_OBJ_FLAG_HIDDEN);
  else lv_obj_clear_flag(obj, LV_OBJ_FLAG_HIDDEN);
}

inline lv_obj_t *box(lv_obj_t *parent, int x, int y, int w, int h,
                     int radius = 0) {
  auto *obj = lv_obj_create(parent);
  lv_obj_remove_style_all(obj);
  lv_obj_clear_flag(obj, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_GESTURE_BUBBLE | LV_OBJ_FLAG_CLICKABLE);
  lv_obj_set_pos(obj, x, y);
  lv_obj_set_size(obj, w, h);
  if (radius) lv_obj_set_style_radius(obj, radius, 0);
  return obj;
}

// These full-screen roots also cover the previous view during an edge drag.
// All controls and grouping objects are transparent.
inline lv_obj_t *screen(lv_obj_t *parent) {
  auto *root = box(parent, 0, 0, 480, 480);
  lv_obj_set_style_bg_color(root, lv_color_black(), 0);
  lv_obj_set_style_bg_opa(root, LV_OPA_COVER, 0);
  lv_obj_add_flag(root, LV_OBJ_FLAG_CLICKABLE);
  return root;
}

inline void line(lv_obj_t *parent, int x, int y, int width) {
  auto *rule = box(parent, x, y, width, 1);
  lv_obj_set_style_bg_color(rule, lv_color_hex(hairline), 0);
  lv_obj_set_style_bg_opa(rule, LV_OPA_COVER, 0);
}

inline lv_obj_t *label(lv_obj_t *parent, const char *text, const lv_font_t *font, uint32_t color) {
  auto *obj = lv_label_create(parent);
  lv_obj_set_style_text_font(obj, font, 0);
  lv_obj_set_style_text_color(obj, lv_color_hex(color), 0);
  lv_label_set_text(obj, text);
  return obj;
}

// LVGL can send CLICKED even after a horizontal drag on a non-scrolling object.
// Remember the largest excursion, including a drag back to the original point.
inline lv_point_t start;
inline bool moved;
inline void trackPress(lv_event_t *event) {
  const auto code = lv_event_get_code(event);
  if (code == LV_EVENT_CLICKED && moved) lv_event_stop_processing(event);
  if (code != LV_EVENT_PRESSED && code != LV_EVENT_PRESSING && code != LV_EVENT_RELEASED) return;
  auto *input = lv_indev_get_act();
  if (!input) return;
  lv_point_t point;
  lv_indev_get_point(input, &point);
  if (code == LV_EVENT_PRESSED) {
    start = point;
    moved = false;
  } else if (LV_ABS(point.x - start.x) > 14 || LV_ABS(point.y - start.y) > 14) moved = true;
}

inline void clickable(lv_obj_t *obj) {
  lv_obj_add_flag(obj, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_PRESS_LOCK);
  lv_obj_add_event_cb(obj, trackPress, LV_EVENT_ALL, nullptr);
}

inline lv_obj_t *button(lv_obj_t *parent, int x, int y, int w, int h, lv_event_cb_t click) {
  auto *obj = box(parent, x, y, w, h);
  clickable(obj);
  lv_obj_set_style_opa(obj, LV_OPA_50, LV_STATE_PRESSED);
  lv_obj_add_event_cb(obj, click, LV_EVENT_CLICKED, nullptr);
  return obj;
}

inline lv_obj_t *arrow(lv_obj_t *parent, int x, int y, int w, bool left, lv_event_cb_t click) {
  auto *obj = button(parent, x, y, w, 54, click);
  lv_obj_center(label(obj, left ? LV_SYMBOL_LEFT : LV_SYMBOL_RIGHT, &lv_font_montserrat_22, ink));
  lv_obj_set_style_opa(obj, LV_OPA_50, LV_STATE_DISABLED);
  return obj;
}

inline void header(lv_obj_t *parent, const char *title, lv_event_cb_t back) {
  arrow(parent, 20, 16, 54, true, back);
  lv_obj_align(label(parent, title, &azoria_font_zh_28, ink), LV_ALIGN_LEFT_MID, 90, -197);
}

inline void message(lv_obj_t *parent, const char *icon, const char *title, const char *hint) {
  auto *area = box(parent, 24, 92, 432, 364);
  lv_obj_align(label(area, icon, &lv_font_montserrat_48, accent), LV_ALIGN_CENTER, 0, -66);
  lv_obj_align(label(area, title, &azoria_font_zh_28, ink), LV_ALIGN_CENTER, 0, 6);
  lv_obj_align(label(area, hint, &azoria_font_zh_16, secondary), LV_ALIGN_CENTER, 0, 56);
}

inline void enable(lv_obj_t *obj, bool enabled) {
  if (enabled) lv_obj_clear_state(obj, LV_STATE_DISABLED);
  else lv_obj_add_state(obj, LV_STATE_DISABLED);
}
}  // namespace AlbumControls
