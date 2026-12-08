#pragma once

#include "ui/assets/app_fonts.h"

namespace AlbumControls {
constexpr uint32_t background = 0x000000;
constexpr uint32_t ink = 0xF6F1E9;
constexpr uint32_t secondary = 0xBAC6C8;
constexpr uint32_t accent = 0x85CDD5;

inline lv_obj_t *button(lv_obj_t *parent, const char *text, int x, int y, int w, int h,
                        lv_event_cb_t click, const lv_font_t *font = &azoria_font_zh_16) {
  lv_obj_t *obj = lv_btn_create(parent);
  lv_obj_remove_style_all(obj);
  lv_obj_set_pos(obj, x, y);
  lv_obj_set_size(obj, w, h);
  lv_obj_clear_flag(obj, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_GESTURE_BUBBLE);
  lv_obj_set_style_opa(obj, LV_OPA_60, LV_STATE_PRESSED);
  lv_obj_t *label = lv_label_create(obj);
  lv_obj_set_style_text_font(label, font, 0);
  lv_obj_set_style_text_color(label, lv_color_hex(ink), 0);
  lv_label_set_text(label, text);
  lv_obj_center(label);
  lv_obj_add_event_cb(obj, click, LV_EVENT_CLICKED, nullptr);
  return obj;
}
}
