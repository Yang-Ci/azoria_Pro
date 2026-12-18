#pragma once

#include <lvgl.h>

namespace DisplayControl::Motion {

// LVGL replaces an animation with the same target and callback on start.
inline void animate(void *target, lv_anim_exec_xcb_t callback, int32_t from, int32_t to,
                    uint32_t duration, uint32_t delay = 0, lv_anim_ready_cb_t ready = nullptr) {
  lv_anim_t animation;
  lv_anim_init(&animation);
  lv_anim_set_var(&animation, target);
  lv_anim_set_exec_cb(&animation, callback);
  lv_anim_set_values(&animation, from, to);
  lv_anim_set_time(&animation, duration);
  lv_anim_set_delay(&animation, delay);
  lv_anim_set_path_cb(&animation, lv_anim_path_ease_out);
  lv_anim_set_ready_cb(&animation, ready);
  if (!lv_anim_start(&animation)) {
    callback(target, to);
    if (ready) ready(&animation);
  }
}

// Animate individual labels so the opaque page and its hit targets stay fixed.
inline void textMotion(void *target, int32_t progress) {
  auto *label = static_cast<lv_obj_t *>(target);
  lv_obj_set_style_translate_y(label, (255 - progress) * 8 / 255, 0);
  lv_obj_set_style_text_opa(label, 175 + progress * 80 / 255, 0);
}

inline void reveal(lv_obj_t *label) {
  animate(label, textMotion, 0, 255, 180);
}

inline void settle(lv_obj_t *label) {
  if (lv_anim_del(label, textMotion)) textMotion(label, 255);
}

// A quick press and a slightly longer release, without the theme's release delay.
inline void pressFeedback(lv_obj_t *button) {
  static const lv_style_prop_t properties[] = {
      LV_STYLE_BG_OPA, LV_STYLE_BG_COLOR, LV_STYLE_COLOR_FILTER_OPA, LV_STYLE_PROP_INV};
  static lv_style_transition_dsc_t press, release;
  lv_style_transition_dsc_init(&press, properties, lv_anim_path_ease_out, 60, 0, nullptr);
  lv_style_transition_dsc_init(&release, properties, lv_anim_path_ease_out, 120, 0, nullptr);
  lv_obj_set_style_transition(button, &press, LV_STATE_PRESSED);
  lv_obj_set_style_transition(button, &release, 0);
}

}  // namespace DisplayControl::Motion
