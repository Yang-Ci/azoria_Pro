#include "features/display_control/screen.h"
#include "features/display_control/navigation.h"
#include "features/display_control/input_icons.h"

#include <Arduino.h>
#include <Preferences.h>
#include <esp_heap_caps.h>
#include <WiFi.h>
#include <lvgl.h>
#include <time.h>

#include "features/display_control/service.h"
#include "features/display_control/usage_view.h"
#include "features/display_control/computer_view.h"
#include "features/display_control/power_view.h"
#include "features/wallpaper/wallpaper.h"
#include "features/touch_extras/view.h"
#include "platform/board.h"
#include "ui/assets/app_fonts.h"
#include "ui/assets/icons.h"
#include "ui/image.h"

namespace DisplayControl {
namespace {

lv_color_t color(uint32_t value) {
  return lv_color_hex(value);
}

lv_obj_t *controls = nullptr;
lv_obj_t *status_dot = nullptr;
lv_obj_t *brightness_slider = nullptr;
lv_obj_t *brightness_value = nullptr;
lv_obj_t *volume_slider = nullptr;
lv_obj_t *volume_value = nullptr;
lv_obj_t *music_volume_panel = nullptr;
lv_obj_t *music_volume_slider = nullptr;
lv_obj_t *music_volume_value = nullptr;
lv_obj_t *music_volume_icon = nullptr;
bool music_volume_swipe_from_top = false;
lv_obj_t *mute_button = nullptr;
lv_obj_t *mute_icon = nullptr;
lv_obj_t *clock_label = nullptr;
lv_obj_t *weekday_label = nullptr;
lv_obj_t *date_label = nullptr;
constexpr int kBrightnessSegmentCount = 40;
lv_obj_t *brightness_segments[kBrightnessSegmentCount]{};
int lit_segments = 0;
constexpr int kInputOrder[kInputCount] = {3, 1, 2, 0, 4};
lv_obj_t *input_strip = nullptr;
lv_obj_t *input_buttons[kInputCount]{};
lv_obj_t *input_icons[kInputCount]{};
lv_obj_t *footer_text = nullptr;
lv_obj_t *backlight_panel = nullptr;
lv_obj_t *backlight_slider = nullptr;
lv_obj_t *backlight_value = nullptr;
uint32_t shown_revision = UINT32_MAX;
bool local_muted = false;
bool brightness_dragging = false;
bool volume_dragging = false;
uint32_t brightness_last_sent = 0;
uint32_t volume_last_sent = 0;
uint32_t post_interaction_redraw_due = 0;
uint32_t next_clock_update = 0;
uint16_t active_input = 3;
InputTargets input_targets;
bool desktop_online = false;
const char *input_notice = nullptr;
uint32_t input_notice_at = 0;
constexpr uint32_t kInputNoticeMs = 2600;
int16_t pending_input = -1;
bool reveal_input_due = false;
bool revealing_input = false;
int16_t pressed_input = -1;
lv_point_t input_press_point{};
uint32_t input_click_block_until = 0;
lv_obj_t *navigation_press_target = nullptr;
lv_point_t navigation_press_point{};
bool navigation_tap_pending = false;
constexpr int kNavigationTapSlop = 10;
bool controls_enabled = false;
int current_backlight_percent = 86;
uint32_t last_interaction_at = 0;
bool touch_sleep_applied = false;
uint32_t touch_sleep_wake_until = 0;
lv_obj_t *music_view = nullptr;
lv_obj_t *wallpaper_hint = nullptr;
uint32_t wallpaper_hint_until = 0;
bool wallpaper_open_pending = false;
lv_obj_t *music_title = nullptr;
lv_obj_t *music_artist = nullptr;
lv_obj_t *music_particles = nullptr;
uint16_t particle_phase = 0;
lv_obj_t *music_empty_view = nullptr;
lv_obj_t *music_empty_connection = nullptr;
lv_obj_t *music_empty_heading = nullptr;
lv_obj_t *music_play_label = nullptr;
lv_obj_t *music_mode_label = nullptr;
lv_obj_t *music_immersive_extra[4]{};
lv_obj_t *music_cover = nullptr;
lv_obj_t *music_cover_placeholder = nullptr;
lv_obj_t *immersive_cover = nullptr;
lv_obj_t *immersive_cover_placeholder = nullptr;
lv_obj_t *immersive_title = nullptr;
constexpr size_t kMusicCoverBytes = 64 * 64 * 2;
uint8_t *music_cover_pixels = nullptr;
lv_img_dsc_t music_cover_descriptor{};
lv_color_t *artwork_from = nullptr, *artwork_to = nullptr;
lv_color_t accent_from{}, accent_to{}, current_accent{};
lv_obj_t *track_tint = nullptr, *immersive_tint = nullptr;
bool artwork_visible = false;
uint32_t artwork_clear_due = 0;
uint32_t shown_artwork_revision = UINT32_MAX;
bool music_seeking = false;
uint32_t music_seek_duration = 0;

lv_obj_t *music_lyric_previous = nullptr;
lv_obj_t *music_lyric_current = nullptr;
int lyric_entry_offset = 0;
lv_obj_t *music_lyric_next = nullptr;
lv_obj_t *music_progress_bar = nullptr;
lv_obj_t *music_elapsed_label = nullptr;
lv_obj_t *music_duration_label = nullptr;
lv_obj_t *music_buttons[4]{};
lv_obj_t *music_immersive_view = nullptr;
lv_obj_t *music_immersive_previous = nullptr;
lv_obj_t *music_immersive_current = nullptr;
lv_obj_t *music_immersive_next = nullptr;
lv_obj_t *music_immersive_indicator = nullptr;
bool music_view_active = false;
uint16_t wallpaper_idle_minutes = 5;

constexpr char kBacklightNamespace[] = "azoria.ui";
constexpr char kBacklightKey[] = "screen";
constexpr int kDefaultBacklightPercent = 86;
constexpr int kMinBacklightPercent = 5;
constexpr char kWallpaperIdleKey[] = "wall_idle";
constexpr uint16_t kDefaultWallpaperIdleMinutes = 5;

// LG USB VCP needs roughly 300 ms per preview on this monitor. Producing updates
// faster only keeps Wi-Fi/HTTP continuously busy; the local slider remains
// immediate and release still queues the final value without delay.
constexpr uint32_t kDragSendIntervalMs = 400;
// Native DDC and Linux backlight control no longer enumerate all displays for
// each write. Brightness can follow the finger at 12.5 Hz; Desktop coalesces
// previews if a particular display's hardware route is slower.
constexpr uint32_t kBrightnessDragSendIntervalMs = 80;
constexpr uint32_t kPostInteractionRedrawDelayMs = 2000;
constexpr uint32_t kLightAccent = 0xE8C58A;
constexpr uint32_t kSoundAccent = 0xA9D2FF;
constexpr const char *kInputLabels[] = {
    "DP", "HDMI 1", "HDMI 2", "USB-C", "内屏",
};
constexpr int kInternalInput = 4;
constexpr int kInputButtonWidth = 108;
constexpr int kInputButtonHeight = 98;
constexpr int kInputStride = 116;
constexpr int kInputStripWidth = 3 * kInputStride + kInputButtonWidth;
constexpr int kInputStripHeight = 109;
constexpr int kInputTapSlop = 10;
constexpr uint32_t kInputClickBlockMs = 250;
constexpr int kPanelPageScrollX =
    kInputStride * (kInputCount - 1) + kInputButtonWidth - kInputStripWidth;

int loadBacklightSetting() {
  Preferences preferences;
  if (!preferences.begin(kBacklightNamespace, true)) return kDefaultBacklightPercent;
  const int value = preferences.getInt(kBacklightKey, kDefaultBacklightPercent);
  preferences.end();
  return constrain(value, kMinBacklightPercent, 100);
}

void saveBacklightSetting(int value) {
  Preferences preferences;
  preferences.begin(kBacklightNamespace, false);
  preferences.putInt(kBacklightKey, constrain(value, kMinBacklightPercent, 100));
  preferences.end();
}

bool validWallpaperIdleMinutes(uint16_t minutes) {
  return minutes == 0 || minutes == 1 || minutes == 5 ||
         minutes == 10 || minutes == 30;
}

uint16_t loadWallpaperIdleMinutes() {
  Preferences preferences;
  if (!preferences.begin(kBacklightNamespace, true)) {
    return kDefaultWallpaperIdleMinutes;
  }
  const uint16_t value = preferences.getUShort(
      kWallpaperIdleKey, kDefaultWallpaperIdleMinutes);
  preferences.end();
  return validWallpaperIdleMinutes(value) ? value
                                         : kDefaultWallpaperIdleMinutes;
}

void saveWallpaperIdleMinutes(uint16_t minutes) {
  Preferences preferences;
  if (!preferences.begin(kBacklightNamespace, false)) return;
  preferences.putUShort(kWallpaperIdleKey, minutes);
  preferences.end();
}

bool validRotation(uint16_t degrees) {
  return degrees == 0 || degrees == 90 || degrees == 180 || degrees == 270;
}

void applyRotation(uint16_t degrees) {
  if (!validRotation(degrees) || Board::rotation() == degrees) return;
  if (!Board::setRotation(degrees)) return;
  Navigation::reset();
  lv_obj_invalidate(lv_scr_act());
  Serial.printf("TOUCH_ROTATION=%u\n", degrees);
}

bool applyBacklight(int value) {
  current_backlight_percent = constrain(value, kMinBacklightPercent, 100);
  const int scaled = (current_backlight_percent * 255 + 50) / 100;
  return Board::setBacklight(static_cast<uint8_t>(scaled));
}

void applyTouchSleep(bool active) {
  if (touch_sleep_applied == active) return;
  if (active ? !Board::setBacklight(0) : !applyBacklight(current_backlight_percent)) return;
  touch_sleep_applied = active;
  reportBacklight(!active);
}

bool touchSleepActive(const RemoteState &state) {
  if (!state.touch_sleep_enabled ||
      state.touch_sleep_start_minutes == state.touch_sleep_end_minutes) {
    return false;
  }
  time_t now = time(nullptr);
  struct tm local_time;
  localtime_r(&now, &local_time);
  if (local_time.tm_year < 120) return state.touch_sleep_active;
  const uint16_t current_minutes =
      static_cast<uint16_t>(local_time.tm_hour * 60 + local_time.tm_min);
  if (state.touch_sleep_start_minutes < state.touch_sleep_end_minutes) {
    return current_minutes >= state.touch_sleep_start_minutes &&
           current_minutes < state.touch_sleep_end_minutes;
  }
  return current_minutes >= state.touch_sleep_start_minutes ||
         current_minutes < state.touch_sleep_end_minutes;
}

void disableScrolling(lv_obj_t *object) {
  lv_obj_clear_flag(
      object, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_SCROLL_CHAIN |
                  LV_OBJ_FLAG_SCROLL_ELASTIC | LV_OBJ_FLAG_SCROLL_MOMENTUM);
}

lv_obj_t *label(lv_obj_t *parent, const char *text, int x, int y,
                const lv_font_t *font = &lv_font_montserrat_18) {
  lv_obj_t *object = lv_label_create(parent);
  lv_label_set_text(object, text);
  lv_obj_set_pos(object, x, y);
  lv_obj_set_style_text_font(object, font, 0);
  return object;
}

lv_obj_t *card(lv_obj_t *parent, int x, int y, int width, int height) {
  lv_obj_t *object = lv_obj_create(parent);
  lv_obj_set_pos(object, x, y);
  lv_obj_set_size(object, width, height);
  lv_obj_set_style_bg_color(object, color(0x111827), 0);
  lv_obj_set_style_border_width(object, 0, 0);
  lv_obj_set_style_radius(object, 12, 0);
  lv_obj_set_style_pad_all(object, 0, 0);
  lv_obj_set_style_shadow_width(object, 0, 0);
  disableScrolling(object);
  return object;
}

lv_obj_t *staticLabel(lv_obj_t *parent, const char *text, int x, int y,
                      const lv_font_t *font, uint32_t text_color) {
  lv_obj_t *object = label(parent, text, x, y, font);
  lv_obj_set_style_text_color(object, color(text_color), 0);
  return object;
}

void updateClock() {
  if (!clock_label || !weekday_label || !date_label) return;
  time_t now = time(nullptr);
  struct tm local_time;
  localtime_r(&now, &local_time);
  if (local_time.tm_year < 120) {
    lv_label_set_text(clock_label, "--:--:--");
    lv_label_set_text(weekday_label, "星期--");
    lv_label_set_text(date_label, "----/--/--");
    return;
  }
  char time_text[12];
  char date_text[16];
  snprintf(time_text, sizeof(time_text), "%02d:%02d:%02d", local_time.tm_hour,
           local_time.tm_min, local_time.tm_sec);
  snprintf(date_text, sizeof(date_text), "%04d/%d/%d", local_time.tm_year + 1900,
           local_time.tm_mon + 1, local_time.tm_mday);
  static const char *weekdays[] = {"星期日", "星期一", "星期二", "星期三",
                                   "星期四", "星期五", "星期六"};
  lv_label_set_text(clock_label, time_text);
  lv_label_set_text(weekday_label, weekdays[local_time.tm_wday]);
  lv_label_set_text(date_label, date_text);
}

// Only touch segments crossed since the last frame. The numeric value and
// slider always reflect the actual request, even while a remote update eases in.
void paintBrightness(void *, int32_t count) {
  for (int index = LV_MIN(lit_segments, count); index < LV_MAX(lit_segments, count); ++index) {
    lv_obj_set_style_bg_color(brightness_segments[index],
                              color(index < count ? 0xE1F4FF : 0x555555), 0);
  }
  lit_segments = count;
}

void updateBrightnessSegments(int value, bool smooth = false) {
  const int count = (constrain(value, 0, 100) * kBrightnessSegmentCount + 99) / 100;
  if (smooth && abs(count - lit_segments) > 1) {
    Motion::animate(brightness_slider, paintBrightness, lit_segments, count, 160);
  } else {
    lv_anim_del(brightness_slider, paintBrightness);
    paintBrightness(brightness_slider, count);
  }
}

lv_obj_t *createWindowsIcon(lv_obj_t *parent, int x, int y,
                            lv_color_t icon_color) {
  lv_obj_t *root = lv_obj_create(parent);
  lv_obj_set_pos(root, x, y);
  lv_obj_set_size(root, 34, 30);
  lv_obj_set_style_bg_opa(root, LV_OPA_TRANSP, 0);
  lv_obj_set_style_border_width(root, 0, 0);
  lv_obj_set_style_pad_all(root, 0, 0);
  lv_obj_clear_flag(root, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
  const int widths[] = {15, 15, 15, 15};
  const int heights[] = {12, 12, 12, 12};
  const int positions[][2] = {{0, 0}, {18, 0}, {0, 15}, {18, 15}};
  for (int index = 0; index < 4; ++index) {
    lv_obj_t *pane = lv_obj_create(root);
    lv_obj_set_pos(pane, positions[index][0], positions[index][1]);
    lv_obj_set_size(pane, widths[index], heights[index]);
    lv_obj_set_style_bg_color(pane, icon_color, 0);
    lv_obj_set_style_bg_opa(pane, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(pane, 0, 0);
    lv_obj_set_style_radius(pane, 1, 0);
    lv_obj_clear_flag(pane, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
  }
  return root;
}

void styleSlider(lv_obj_t *slider, int width, uint32_t accent) {
  lv_obj_set_size(slider, width, 22);
  lv_obj_set_style_bg_color(slider, color(0x000000), LV_PART_MAIN);
  lv_obj_set_style_bg_opa(slider, LV_OPA_COVER, LV_PART_MAIN);
  lv_obj_set_style_height(slider, 6, LV_PART_MAIN);
  lv_obj_set_style_radius(slider, 3, LV_PART_MAIN);
  lv_obj_set_style_bg_color(slider, color(accent), LV_PART_INDICATOR);
  lv_obj_set_style_height(slider, 6, LV_PART_INDICATOR);
  lv_obj_set_style_radius(slider, 3, LV_PART_INDICATOR);
  lv_obj_set_style_bg_color(slider, color(0xFFFFFF), LV_PART_KNOB);
  lv_obj_set_style_width(slider, 22, LV_PART_KNOB);
  lv_obj_set_style_height(slider, 22, LV_PART_KNOB);
  lv_obj_set_style_radius(slider, LV_RADIUS_CIRCLE, LV_PART_KNOB);
}

void styleAdjustmentSlider(lv_obj_t *slider, int width, uint32_t accent) {
  const lv_style_selector_t pressed_knob = static_cast<lv_style_selector_t>(LV_PART_KNOB) |
                                           static_cast<lv_style_selector_t>(LV_STATE_PRESSED);
  lv_obj_set_size(slider, width, 8);
  lv_obj_set_ext_click_area(slider, 18);
  lv_obj_set_style_pad_all(slider, 0, LV_PART_MAIN);
  lv_obj_set_style_border_width(slider, 0, LV_PART_MAIN);
  lv_obj_set_style_bg_color(slider, color(0x303035), LV_PART_MAIN);
  lv_obj_set_style_bg_opa(slider, LV_OPA_COVER, LV_PART_MAIN);
  lv_obj_set_style_radius(slider, LV_RADIUS_CIRCLE, LV_PART_MAIN);
  lv_obj_set_style_bg_color(slider, color(accent), LV_PART_INDICATOR);
  lv_obj_set_style_bg_opa(slider, LV_OPA_COVER, LV_PART_INDICATOR);
  lv_obj_set_style_radius(slider, LV_RADIUS_CIRCLE, LV_PART_INDICATOR);
  lv_obj_set_style_bg_color(slider, color(0xF6F1E9), LV_PART_KNOB);
  lv_obj_set_style_pad_all(slider, 9, LV_PART_KNOB);
  lv_obj_set_style_pad_all(slider, 12, pressed_knob);
  lv_obj_set_style_border_width(slider, 2, LV_PART_KNOB);
  lv_obj_set_style_border_color(slider, color(accent), LV_PART_KNOB);
  lv_obj_set_style_radius(slider, LV_RADIUS_CIRCLE, LV_PART_KNOB);
  lv_obj_set_style_shadow_color(slider, color(accent), LV_PART_KNOB);
  lv_obj_set_style_shadow_width(slider, 0, LV_PART_KNOB);
  lv_obj_set_style_shadow_width(slider, 14, pressed_knob);
  lv_obj_set_style_shadow_opa(slider, LV_OPA_30, LV_PART_KNOB);
  static const lv_style_prop_t properties[] = {
      LV_STYLE_PAD_TOP, LV_STYLE_PAD_BOTTOM, LV_STYLE_PAD_LEFT,
      LV_STYLE_PAD_RIGHT, LV_STYLE_SHADOW_WIDTH, LV_STYLE_PROP_INV};
  static lv_style_transition_dsc_t transition;
  lv_style_transition_dsc_init(&transition, properties, lv_anim_path_ease_out, 90, 0, nullptr);
  lv_obj_set_style_transition(slider, &transition, LV_PART_KNOB);
  lv_obj_set_style_transition(slider, &transition, pressed_knob);
}

constexpr int kPanelTop = 13;
constexpr int kPanelHeight = 180;
constexpr int kPanelHiddenY = -(kPanelTop + kPanelHeight);

// Slide the opaque card as one surface. Blending its entire subtree would
// allocate a temporary layer and mix the panel text with the page underneath.
void adjustmentPanelMotion(void *target, int32_t y) {
  lv_obj_set_style_translate_y(static_cast<lv_obj_t *>(target), y, 0);
}

void adjustmentPanelClosed(lv_anim_t *animation) {
  auto *panel = static_cast<lv_obj_t *>(animation->var);
  lv_obj_add_flag(panel, LV_OBJ_FLAG_HIDDEN);
  adjustmentPanelMotion(panel, 0);
}

void animateAdjustmentPanel(lv_obj_t *panel, bool opening) {
  if (!panel) return;
  const bool hidden = lv_obj_has_flag(panel, LV_OBJ_FLAG_HIDDEN);
  if (hidden && !opening) return;
  const int from = hidden ? kPanelHiddenY : lv_obj_get_style_translate_y(panel, 0);
  if (opening) {
    lv_obj_clear_flag(panel, LV_OBJ_FLAG_HIDDEN);
    lv_obj_move_foreground(panel);
  }
  const int to = opening ? 0 : kPanelHiddenY;
  // A reversal travels only the remaining distance, from the currently drawn frame.
  const int duration = LV_MAX(60, abs(to - from) * (opening ? 190 : 150) / -kPanelHiddenY);
  Motion::animate(panel, adjustmentPanelMotion, from, to, duration, 0,
                  opening ? nullptr : adjustmentPanelClosed);
}

void hideAdjustmentPanel(lv_obj_t *panel) {
  if (!panel || lv_obj_has_flag(panel, LV_OBJ_FLAG_HIDDEN)) return;
  lv_anim_del(panel, adjustmentPanelMotion);
  lv_obj_add_flag(panel, LV_OBJ_FLAG_HIDDEN);
  adjustmentPanelMotion(panel, 0);
}

lv_obj_t *adjustmentPanel(lv_obj_t *parent, const char *title, const char *subtitle,
                          const lv_img_dsc_t *icon, uint32_t accent,
                          lv_obj_t **value, lv_obj_t **slider, lv_event_cb_t close_callback,
                          int minimum = 0, lv_obj_t **panel_icon = nullptr) {
  lv_obj_t *panel = card(parent, 13, kPanelTop, 454, kPanelHeight);
  lv_obj_set_style_bg_color(panel, color(0x151518), 0);
  lv_obj_set_style_border_width(panel, 1, 0);
  lv_obj_set_style_border_color(panel, lv_color_mix(color(accent), color(0x242428), 35), 0);
  lv_obj_set_style_radius(panel, 20, 0);
  lv_obj_clear_flag(panel, LV_OBJ_FLAG_GESTURE_BUBBLE);
  lv_obj_add_flag(panel, LV_OBJ_FLAG_HIDDEN);
  lv_obj_t *handle = card(panel, 202, 9, 50, 4);
  lv_obj_set_style_bg_color(handle, color(0x4A4A50), 0);
  lv_obj_clear_flag(handle, LV_OBJ_FLAG_CLICKABLE);
  lv_obj_add_flag(handle, LV_OBJ_FLAG_GESTURE_BUBBLE);
  lv_obj_t *image = createUiImage(panel, icon, 26, 35, color(accent));
  if (panel_icon) *panel_icon = image;
  lv_obj_add_flag(image, LV_OBJ_FLAG_GESTURE_BUBBLE);
  lv_obj_t *caption = staticLabel(panel, title, 52, 33, &lv_font_montserrat_16, 0xB0B0B8);
  lv_obj_set_style_text_letter_space(caption, 2, 0);
  *value = staticLabel(panel, "--%", 248, 20, &azoria_font_din_condensed_48, 0xF6F1E9);
  lv_obj_set_width(*value, 124);
  lv_obj_set_style_text_align(*value, LV_TEXT_ALIGN_RIGHT, 0);
  *slider = lv_slider_create(panel);
  lv_obj_set_pos(*slider, 28, 88);
  styleAdjustmentSlider(*slider, 398, accent);
  lv_obj_clear_flag(*slider, LV_OBJ_FLAG_GESTURE_BUBBLE);
  for (int index = 0; index <= 20; ++index) {
    lv_obj_t *tick = card(panel, 28 + index * 398 / 20, 110, 1, index % 5 == 0 ? 7 : 3);
    lv_obj_set_style_bg_color(tick, color(0x4A4A50), 0);
    lv_obj_clear_flag(tick, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_add_flag(tick, LV_OBJ_FLAG_GESTURE_BUBBLE);
  }
  lv_obj_t *minimum_label = staticLabel(panel, "0", 28, 138, &lv_font_montserrat_14, 0x74747E);
  lv_label_set_text_fmt(minimum_label, "%d", minimum);
  lv_obj_t *maximum = staticLabel(panel, "100", 394, 138, &lv_font_montserrat_14, 0x74747E);
  lv_obj_set_width(maximum, 32);
  lv_obj_set_style_text_align(maximum, LV_TEXT_ALIGN_RIGHT, 0);
  lv_obj_t *hint = staticLabel(panel, subtitle, 100, 138, &azoria_font_zh_16, 0x92929C);
  lv_obj_set_width(hint, 254);
  lv_obj_set_style_text_align(hint, LV_TEXT_ALIGN_CENTER, 0);
  lv_obj_t *close = lv_btn_create(panel);
  lv_obj_set_pos(close, 388, 24);
  lv_obj_set_size(close, 44, 44);
  lv_obj_set_ext_click_area(close, 12);
  lv_obj_set_style_bg_color(close, color(0x242428), 0);
  lv_obj_set_style_bg_color(close, color(0x3A3A40), LV_STATE_PRESSED);
  lv_obj_set_style_border_width(close, 0, 0);
  lv_obj_set_style_shadow_width(close, 0, 0);
  lv_obj_set_style_radius(close, LV_RADIUS_CIRCLE, 0);
  lv_obj_set_style_pad_all(close, 0, 0);
  disableScrolling(close);
  Motion::pressFeedback(close);
  lv_obj_add_event_cb(close, close_callback, LV_EVENT_CLICKED, nullptr);
  lv_obj_t *close_label = staticLabel(close, LV_SYMBOL_CLOSE, 0, 0, &lv_font_montserrat_16, 0xB0B0B8);
  lv_obj_center(close_label);
  return panel;
}

void setFooter(const char *text) {
  if (footer_text) {
    lv_label_set_text(footer_text, text);
    lv_obj_set_style_text_color(footer_text, color(0xFF6B6B), 0);
  }
}

void showInputNotice(const char *text) {
  input_notice = text;
  input_notice_at = millis();
  setFooter(text);
}

const char *pendingInputMessage() {
  return pending_input >= 0 && input_targets.values[pending_input] == '1'
             ? "正在选择显示器" : "正在检查通道";
}

void scheduleFullRedraw() {
  post_interaction_redraw_due =
      millis() + kPostInteractionRedrawDelayMs;
}

const char *localizedMessage(const char *message) {
  if (!message) return "";
  if (strstr(message, "Saving") || strstr(message, "Saved") ||
      strstr(message, "DDC connected") ||
      strstr(message, "Input command sent") ||
      strstr(message, "Power command sent")) {
    return "";
  }
  if (strstr(message, "Desktop offline") ||
      strstr(message, "Wi-Fi offline")) return "离线";
  if (strstr(message, "Finding Mac") ||
      strstr(message, "Connecting")) return "连接中";
  if (strstr(message, "input verification failed")) return "切换失败";
  if (strstr(message, "verification failed")) return "操作失败";
  if (strstr(message, "queue full")) return "请稍后";
  return "";
}

void updateInputButtons(bool pending = false) {
  const bool detected = pending && pending_input >= 0 && input_targets.values[pending_input] == '1';
  const int selected_input = detected ? pending_input : active_input;
  for (int index = 0; index < kInputCount; ++index) {
    if (!input_buttons[index]) continue;
    const bool missing = input_targets.values[index] == '0';
    const bool selected = desktop_online && index == selected_input && input_targets.selectableAsCurrent(index);
    lv_color_t button_color =
        color(selected ? 0xE1F4FF : 0x1D1D1D);
    lv_obj_set_style_bg_color(input_buttons[index], button_color, 0);
    lv_obj_set_style_bg_color(input_buttons[index], button_color,
                              LV_STATE_DISABLED);
    lv_obj_set_style_bg_opa(input_buttons[index], LV_OPA_COVER,
                            LV_STATE_DISABLED);
    // An inset outline never shifts the glyph and caption while waiting for ACK.
    lv_obj_set_style_outline_width(input_buttons[index],
                                   pending && index == pending_input ? 2 : 0, 0);

    lv_obj_t *caption = lv_obj_get_child(input_buttons[index],
                                         lv_obj_get_child_cnt(input_buttons[index]) - 1);
    if (caption) {
      lv_obj_set_style_text_color(
          caption, color(selected ? 0x1B2C38 : missing ? 0x9CA4AE : 0xD1DBE5), 0);
    }
    lv_obj_t *icon = input_icons[index];
    if (!icon) continue;
    // Every selected source sits on the light selected tile, so its glyph must
    // switch to the dark optical color. Windows previously stayed light and
    // nearly disappeared against its selected background.
    lv_color_t icon_color = color(selected ? 0x050505 : 0xEBF4FF);
    lv_obj_set_style_img_recolor(icon, icon_color, 0);
    lv_obj_set_style_img_recolor_opa(icon, LV_OPA_COVER, 0);
    lv_obj_set_style_opa(icon, missing ? LV_OPA_40 : LV_OPA_COVER, 0);
  }
}

void updateMuteVisual() {
  if (!mute_button || !mute_icon) return;
  const bool muted = local_muted;
  const lv_color_t background = color(muted ? 0x3A1E2B : 0x1D1D1D);
  const lv_color_t foreground = color(muted ? 0xF04438 : 0xEBF4FF);
  lv_obj_set_style_bg_color(mute_button, background, 0);
  lv_obj_set_style_bg_color(mute_button, background, LV_STATE_DISABLED);
  lv_obj_set_style_bg_opa(mute_button, LV_OPA_COVER, LV_STATE_DISABLED);
  lv_obj_set_style_border_width(mute_button, muted ? 1 : 0, 0);
  lv_obj_set_style_border_width(mute_button, muted ? 1 : 0, LV_STATE_DISABLED);
  lv_obj_set_style_border_color(mute_button, color(0xF04438), 0);
  lv_obj_set_style_border_color(mute_button, color(0xF04438), LV_STATE_DISABLED);
  lv_obj_set_style_img_recolor(mute_icon, foreground, 0);
  lv_obj_set_style_img_recolor_opa(mute_icon, LV_OPA_COVER, 0);
}

void brightnessPressed(lv_event_t *) {
  if (input_notice) { input_notice = nullptr; setFooter(""); }
  brightness_dragging = true;
  updateBrightnessSegments(lv_slider_get_value(brightness_slider));
  post_interaction_redraw_due = 0;
}

void brightnessChanged(lv_event_t *) {
  int value = lv_slider_get_value(brightness_slider);
  lv_label_set_text_fmt(brightness_value, "%d%%", value);
  updateBrightnessSegments(value);
  if (brightness_dragging &&
      millis() - brightness_last_sent >= kBrightnessDragSendIntervalMs) {
    if (!queueNumericControl("brightness", value, false)) {
      setFooter("亮度失败");
    }
    brightness_last_sent = millis();
  }
}

void brightnessReleased(lv_event_t *) {
  if (!brightness_dragging) return;
  brightness_dragging = false;
  int value = lv_slider_get_value(brightness_slider);
  if (!queueNumericControl("brightness", value, true)) {
    setFooter("亮度失败");
  }
  brightness_last_sent = millis();
  scheduleFullRedraw();
}

void updateVolumeVisual(int value) {
  if (volume_slider) lv_slider_set_value(volume_slider, value, LV_ANIM_OFF);
  if (volume_value) lv_label_set_text_fmt(volume_value, "%d", value);
  if (music_volume_slider) lv_slider_set_value(music_volume_slider, value, LV_ANIM_OFF);
  if (music_volume_value) lv_label_set_text_fmt(music_volume_value, "%d%%", value);
}

void volumePressed(lv_event_t *) {
  if (input_notice) { input_notice = nullptr; setFooter(""); }
  volume_dragging = true;
  post_interaction_redraw_due = 0;
}

void volumeChanged(lv_event_t *event) {
  int value = lv_slider_get_value(lv_event_get_target(event));
  updateVolumeVisual(value);
  if (volume_dragging &&
      millis() - volume_last_sent >= kDragSendIntervalMs) {
    if (!queueNumericControl("volume", value, false)) {
      setFooter("音量失败");
    }
    volume_last_sent = millis();
  }
}

void volumeReleased(lv_event_t *event) {
  if (!volume_dragging) return;
  volume_dragging = false;
  int value = lv_slider_get_value(lv_event_get_target(event));
  if (!queueNumericControl("volume", value, true)) {
    setFooter("音量失败");
  }
  volume_last_sent = millis();
  scheduleFullRedraw();
}

void muteClicked(lv_event_t *) {
  input_notice = nullptr;
  bool requested = !local_muted;
  if (!queueBooleanControl("mute", requested)) {
    setFooter("静音失败");
    return;
  }
  local_muted = requested;
  updateMuteVisual();
  setFooter("");
  scheduleFullRedraw();
}

void inputPressed(lv_event_t *event) {
  pressed_input = static_cast<int16_t>(
      reinterpret_cast<intptr_t>(lv_event_get_user_data(event)));
  lv_indev_t *input = lv_indev_get_act();
  if (input) lv_indev_get_point(input, &input_press_point);
}

void inputClicked(lv_event_t *event) {
  int index = static_cast<int>(
      reinterpret_cast<intptr_t>(lv_event_get_user_data(event)));
  lv_indev_t *input = lv_indev_get_act();
  lv_point_t release_point = input_press_point;
  if (input) lv_indev_get_point(input, &release_point);
  const bool dragged = abs(release_point.x - input_press_point.x) > kInputTapSlop ||
                       abs(release_point.y - input_press_point.y) > kInputTapSlop;
  const bool click_blocked =
      static_cast<int32_t>(input_click_block_until - millis()) > 0;
  if (index != pressed_input || dragged || click_blocked) {
    pressed_input = -1;
    return;
  }
  pressed_input = -1;
  const int selected_input = pending_input >= 0 ? pending_input : active_input;
  if (index < 0 || index >= kInputCount) return;
  if (brightness_dragging || volume_dragging) return;
  if (!desktop_online) return showInputNotice("请先连接电脑");
  if (const char *notice = inputNotice(input_targets.values[index])) return showInputNotice(notice);
  if (!controls_enabled) return showInputNotice("显示器控制暂不可用");
  if (index == selected_input && (pending_input >= 0 || input_targets.selectableAsCurrent(index))) return;
  input_notice = nullptr;
  if (!queueStringControl("input", kInputValues[index])) {
    showInputNotice("切换失败");
    return;
  }
  pending_input = static_cast<int16_t>(index);
  reveal_input_due = true;  // A failed switch may leave the old source off-screen.
  updateInputButtons(true);
  setFooter(pendingInputMessage());
  lv_obj_set_style_text_color(footer_text, color(0xFFC166), 0);
  Serial.printf("INPUT_COMMIT,INDEX=%d,VALUE=%s\n",
                index, kInputValues[index]);
  scheduleFullRedraw();
}

void inputGesture(lv_event_t *) {
  lv_indev_t *input = lv_indev_get_act();
  if (!input || !input_strip) return;
  const lv_dir_t direction = lv_indev_get_gesture_dir(input);
  if (direction == LV_DIR_LEFT) {
    lv_obj_scroll_to_x(input_strip, kPanelPageScrollX, LV_ANIM_ON);
  } else if (direction == LV_DIR_RIGHT) {
    lv_obj_scroll_to_x(input_strip, 0, LV_ANIM_ON);
  } else {
    return;
  }
  input_click_block_until = millis() + kInputClickBlockMs;
  pressed_input = -1;
  lv_indev_wait_release(input);
  scheduleFullRedraw();
}

void inputStripScrolled(lv_event_t *) {
  if (revealing_input) return;
  reveal_input_due = false;  // A manual swipe takes priority over a queued reveal.
  input_click_block_until = millis() + kInputClickBlockMs;
  pressed_input = -1;
}

void revealCurrentInput() {
  if (!desktop_online || !input_targets.selectableAsCurrent(active_input) ||
      lv_obj_is_scrolling(input_strip) || lv_anim_get(input_strip, nullptr)) return;
  // Only the two end buttons can be hidden on either snapped page.
  int destination;
  if (active_input == kInputOrder[0]) destination = 0;
  else if (active_input == kInputOrder[kInputCount - 1]) destination = kPanelPageScrollX;
  else return;
  if (lv_obj_get_scroll_x(input_strip) == destination) return;
  // LVGL sends scroll events even for an immediate jump. Keep the next tap live.
  revealing_input = true;
  lv_obj_scroll_to_x(input_strip, destination, LV_ANIM_OFF);
  revealing_input = false;
}

void showBacklightPanel() {
  if (!backlight_panel) return;
  animateAdjustmentPanel(backlight_panel, true);
  scheduleFullRedraw();
}

void hideBacklightPanel() {
  if (!backlight_panel) return;
  hideAdjustmentPanel(backlight_panel);
  scheduleFullRedraw();
}

void panelSwipeToClose(lv_event_t *event) {
  lv_indev_t *input = lv_indev_get_act();
  if (!input || lv_indev_get_gesture_dir(input) != LV_DIR_TOP) return;
  auto *panel = static_cast<lv_obj_t *>(lv_event_get_user_data(event));
  if (!panel) return;
  animateAdjustmentPanel(panel, false);
  if (panel == music_volume_panel) music_volume_swipe_from_top = false;
  // Consume this gesture so releasing cannot click controls underneath.
  lv_indev_wait_release(input);
  scheduleFullRedraw();
}

void backlightChanged(lv_event_t *) {
  if (!backlight_slider || !backlight_value) return;
  const int value = lv_slider_get_value(backlight_slider);
  applyBacklight(value);
  lv_label_set_text_fmt(backlight_value, "%d%%", current_backlight_percent);
}

void backlightReleased(lv_event_t *) {
  if (!backlight_slider) return;
  saveBacklightSetting(lv_slider_get_value(backlight_slider));
  scheduleFullRedraw();
}

void closeBacklightPanel(lv_event_t *) {
  animateAdjustmentPanel(backlight_panel, false);
  scheduleFullRedraw();
}

void screenGesture(lv_event_t *) {
  lv_indev_t *input = lv_indev_get_act();
  if (!input) return;
  if (lv_indev_get_gesture_dir(input) != LV_DIR_BOTTOM) return;
  if (backlight_panel && !lv_obj_has_flag(backlight_panel, LV_OBJ_FLAG_HIDDEN)) {
    auto *motion = lv_anim_get(backlight_panel, adjustmentPanelMotion);
    if (!motion || motion->end_value != kPanelHiddenY) return;
  }
  navigation_tap_pending = false;
  showBacklightPanel();
  // Opening an overlay must consume the contact: LVGL otherwise emits CLICKED
  // on the original button at release, which can immediately open another view.
  lv_indev_wait_release(input);
}

void tryOpenWallpaper() {
  const auto result = Wallpaper::show();
  wallpaper_open_pending = result == Wallpaper::OpenResult::Waiting ||
                           result == Wallpaper::OpenResult::Syncing;
  if (result == Wallpaper::OpenResult::Opened) {
    scheduleFullRedraw();
    lv_obj_add_flag(wallpaper_hint, LV_OBJ_FLAG_HIDDEN);
  } else {
    const char *hint = "等待 YangCi 同步壁纸";
    if (result == Wallpaper::OpenResult::Empty) hint = "可在 YangCi 添加壁纸";
    if (result == Wallpaper::OpenResult::Syncing) hint = "壁纸同步中，完成后播放";
    if (result == Wallpaper::OpenResult::Unavailable) hint = "壁纸暂时无法播放";
    if (strcmp(lv_label_get_text(wallpaper_hint), hint) != 0) lv_label_set_text(wallpaper_hint, hint);
    lv_obj_clear_flag(wallpaper_hint, LV_OBJ_FLAG_HIDDEN);
    wallpaper_hint_until = millis() + (wallpaper_open_pending ? 1000 : 2500);
  }
}

void wallpaperClicked(lv_event_t *) {
  Wallpaper::hide();
  last_interaction_at = millis();
  scheduleFullRedraw();
}

const char *musicModeButtonText(const char *mode) {
  if (!strcmp(mode, "order")) return LV_SYMBOL_LOOP "\n顺序";
  if (!strcmp(mode, "list")) return LV_SYMBOL_LOOP "\n列表";
  if (!strcmp(mode, "track")) return LV_SYMBOL_LOOP "\n单曲";
  if (!strcmp(mode, "shuffle")) return LV_SYMBOL_SHUFFLE "\n随机";
  return LV_SYMBOL_LOOP;
}

void formatMusicTime(uint32_t milliseconds, char *output,
                     size_t output_size) {
  const uint32_t total_seconds = milliseconds / 1000;
  snprintf(output, output_size, "%lu:%02lu",
           static_cast<unsigned long>(total_seconds / 60),
          static_cast<unsigned long>(total_seconds % 60));
}

String normalizeMusicText(const char *text) {
  String result;
  if (!text) return result;
  for (size_t index = 0; text[index];) {
    const unsigned char first = static_cast<unsigned char>(text[index]);
    const unsigned char second = static_cast<unsigned char>(text[index + 1]);
    const unsigned char third = second ? static_cast<unsigned char>(text[index + 2]) : 0;
    if (first == 0xe2 && second == 0x80 &&
        (third == 0x98 || third == 0x99 || third == 0xb2)) {
      result += '\'';
      index += 3;
    } else if (first == 0xe2 && second == 0x80 &&
               (third == 0x9c || third == 0x9d)) {
      result += '"';
      index += 3;
    } else if ((first == 0xc2 && second == 0xb4) ||
               (first == 0xca && second == 0xbc) ||
               (first == 0xef && second == 0xbc && third == 0x87)) {
      result += '\'';
      index += first == 0xef ? 3 : 2;
    } else {
      result += text[index];
      ++index;
    }
  }
  return result;
}

bool setMusicLabel(lv_obj_t *object, const char *text) {
  if (!object || !text || !strcmp(lv_label_get_text(object), text)) return false;
  const String normalized = normalizeMusicText(text);
  if (strcmp(lv_label_get_text(object), normalized.c_str())) {
    lv_label_set_text(object, normalized.c_str());
    const bool lyric = object == music_lyric_previous || object == music_lyric_current ||
        object == music_lyric_next || object == music_immersive_previous ||
        object == music_immersive_current || object == music_immersive_next ||
        object == music_immersive_extra[0] || object == music_immersive_extra[1] ||
        object == music_immersive_extra[2] || object == music_immersive_extra[3];
    if (lyric) {
      // Invalidation follows label bounds. Keep short lines narrow while
      // preserving the full slot for wrapping, truncation and touch input.
      const int slot_width = lv_obj_get_style_width(lv_obj_get_parent(object), 0);
      const int text_width = lv_txt_get_width(normalized.c_str(), normalized.length(),
          lv_obj_get_style_text_font(object, 0), 0, LV_TEXT_FLAG_NONE);
      lv_obj_set_width(object, min(slot_width, text_width + 2));
      lv_obj_center(object);
    }
    return true;
  }
  return false;
}

// Keep the active line and its accent on the same clock. Fade the neighboring
// lines in place so wrapped text remains inside its slot.
void lyricMotion(void *target, int32_t progress) {
  const bool immersive = target == music_immersive_current;
  auto *line = static_cast<lv_obj_t *>(target);
  const int offset = lyric_entry_offset * (255 - progress) / 255;
  const lv_opa_t opacity = 180 + progress * 75 / 255;
  lv_obj_set_style_translate_y(line, offset, 0);
  lv_obj_set_style_text_opa(line, opacity, 0);
  lv_obj_set_style_text_opa(immersive ? music_immersive_previous : music_lyric_previous, opacity, 0);
  lv_obj_set_style_text_opa(immersive ? music_immersive_next : music_lyric_next, opacity, 0);
  if (immersive) {
    lv_obj_set_style_translate_y(music_immersive_indicator, offset, 0);
    lv_obj_set_style_bg_opa(music_immersive_indicator, opacity, 0);
  }
}

void settleLyrics() {
  for (auto *line : {music_lyric_current, music_immersive_current}) {
    if (lv_anim_del(line, lyricMotion)) lyricMotion(line, 255);
  }
}

void revealLyrics(bool switching_layout = false) {
  const bool immersive = !lv_obj_has_flag(music_immersive_view, LV_OBJ_FLAG_HIDDEN);
  auto *line = immersive ? music_immersive_current : music_lyric_current;
  // Approach the new center from the old layout. Full-width lyrics can wrap
  // to the slot edges, so only blend their text and leave the baseline fixed.
  lyric_entry_offset = switching_layout ? (immersive ? -16 : 12) : 8;
  if (lv_obj_get_style_width(line, 0) >= lv_obj_get_style_width(lv_obj_get_parent(line), 0)) {
    lyric_entry_offset = 0;
  }
  Motion::animate(line, lyricMotion, 0, 255, 200);
}

void musicControlClicked(lv_event_t *event) {
  const char *action = static_cast<const char *>(lv_event_get_user_data(event));
  if (!action || !queueMusicControl(action)) {
    setFooter("请稍后");
    return;
  }
  last_interaction_at = millis();
  scheduleFullRedraw();
}

void hideMusicVolume(lv_event_t *event = nullptr) {
  if (event) animateAdjustmentPanel(music_volume_panel, false);
  else hideAdjustmentPanel(music_volume_panel);
  music_volume_swipe_from_top = false;
  scheduleFullRedraw();
}

void musicVolumePressed(lv_event_t *) {
  lv_indev_t *input = lv_indev_get_act();
  if (!input) return;
  lv_point_t point;
  lv_indev_get_point(input, &point);
  music_volume_swipe_from_top = point.y <= 100;
}

void musicVolumeGesture(lv_event_t *) {
  lv_indev_t *input = lv_indev_get_act();
  if (!input || !music_volume_panel || !music_volume_swipe_from_top ||
      lv_indev_get_gesture_dir(input) != LV_DIR_BOTTOM) return;
  music_volume_swipe_from_top = false;
  // The panel is shared by both views and sits above the immersive exit layer.
  animateAdjustmentPanel(music_volume_panel, true);
  last_interaction_at = millis();
  lv_indev_wait_release(input);
  scheduleFullRedraw();
}

void installMusicVolumeGesture(lv_obj_t *object) {
  if (object == music_progress_bar) {
    lv_obj_clear_flag(object, LV_OBJ_FLAG_GESTURE_BUBBLE);
    return;
  }
  lv_obj_add_flag(object, LV_OBJ_FLAG_GESTURE_BUBBLE);
  lv_obj_add_event_cb(object, musicVolumePressed, LV_EVENT_PRESSED, nullptr);
  for (uint32_t index = 0; index < lv_obj_get_child_cnt(object); ++index) {
    installMusicVolumeGesture(lv_obj_get_child(object, index));
  }
}

// Only blend the cover and its title band. Both layouts read the same
// RGB565 image, so a layout change or another skip can pick up mid-fade.
void artworkMotion(void *, int32_t mix) {
  auto *pixels = reinterpret_cast<lv_color_t *>(music_cover_pixels);
  if (artwork_visible && artwork_to) {
    if (mix == 255) memcpy(pixels, artwork_to, kMusicCoverBytes);
    else if (mix) {
      for (size_t i = 0; i < kMusicCoverBytes / sizeof(lv_color_t); ++i)
        pixels[i] = lv_color_mix(artwork_to[i], artwork_from[i], mix);
    }
    lv_obj_invalidate(music_cover);
    lv_obj_invalidate(immersive_cover);
  }
  current_accent = lv_color_mix(accent_to, accent_from, mix);
  for (auto *band : {track_tint, immersive_tint}) {
    const auto tint = lv_color_mix(current_accent, color(0x08090B), 40);
    if (lv_obj_get_style_bg_color(band, 0).full != tint.full)
      lv_obj_set_style_bg_color(band, tint, 0);
  }
  lv_obj_set_style_bg_color(music_immersive_indicator, current_accent, 0);
}

void settleArtwork() {
  if (lv_anim_del(music_cover, artworkMotion)) artworkMotion(nullptr, 255);
}

lv_obj_t *createTrackTint(lv_obj_t *parent, int top) {
  auto *band = lv_obj_create(parent);
  lv_obj_remove_style_all(band);
  lv_obj_set_pos(band, 12, top);
  lv_obj_set_size(band, 456, 84);
  lv_obj_clear_flag(band, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
  lv_obj_set_style_radius(band, 16, 0);
  lv_obj_set_style_bg_opa(band, LV_OPA_COVER, 0);
  lv_obj_set_style_bg_grad_color(band, lv_obj_get_style_bg_color(parent, 0), 0);
  lv_obj_set_style_bg_grad_dir(band, LV_GRAD_DIR_HOR, 0);
  return band;
}

void hideMusicView(lv_event_t *) {
  if (!music_view_active) return;
  Navigation::remove(music_view);
  settleArtwork();
  hideMusicVolume();
  settleLyrics();
  Motion::settle(music_title);
  Motion::settle(music_empty_heading);
  Motion::settle(immersive_title);
  if (music_immersive_view) {
    lv_obj_add_flag(music_immersive_view, LV_OBJ_FLAG_HIDDEN);
  }
  music_view_active = false;
  lv_obj_add_flag(music_view, LV_OBJ_FLAG_HIDDEN);
  noteInteraction();
  scheduleFullRedraw();
}

void showMusicView(lv_event_t *) {
  if (!music_view) return;
  hideBacklightPanel();
  UsageView::hide();
  ComputerView::hide();
  PowerView::hide();
  music_view_active = true;
  lv_obj_clear_flag(music_view, LV_OBJ_FLAG_HIDDEN);
  lv_obj_move_foreground(music_view);
  Navigation::enter(music_view, [] { hideMusicView(nullptr); }, music_volume_panel);
  if (lv_obj_has_flag(music_empty_view, LV_OBJ_FLAG_HIDDEN)) {
    Motion::reveal(music_title);
    revealLyrics();
  } else {
    Motion::reveal(music_empty_heading);
  }
  last_interaction_at = millis();
  scheduleFullRedraw();
}

void showUsageView(lv_event_t *) {
  openUsagePage(0);
}

void showComputerView(lv_event_t *) {
  hideBacklightPanel();
  hideMusicView(nullptr);
  UsageView::hide();
  PowerView::hide();
  ComputerView::show();
  last_interaction_at = millis();
  scheduleFullRedraw();
}

void showPowerView(lv_event_t *) {
  hideBacklightPanel(); hideMusicView(nullptr); UsageView::hide(); ComputerView::hide();
  PowerView::show(); last_interaction_at=millis(); scheduleFullRedraw();
}

struct HomeEntry {
  const char *title;
  const char *symbol;
  const lv_font_t *font;
  uint32_t accent;
  int width;
  lv_event_cb_t open;
};

void navigationEntryEvent(lv_event_t *event) {
  const lv_event_code_t code = lv_event_get_code(event);
  lv_obj_t *target = lv_event_get_target(event);
  lv_indev_t *input = lv_indev_get_act();
  if (code == LV_EVENT_PRESSED) {
    navigation_press_target = target;
    navigation_tap_pending = input != nullptr;
    if (input) lv_indev_get_point(input, &navigation_press_point);
    return;
  }
  if (target != navigation_press_target) return;
  if (code == LV_EVENT_PRESS_LOST) {
    navigation_tap_pending = false;
    navigation_press_target = nullptr;
    return;
  }
  if (code == LV_EVENT_LONG_PRESSED && navigation_tap_pending && input &&
      !strcmp(static_cast<HomeEntry *>(lv_event_get_user_data(event))->title, "壁纸")) {
    navigation_tap_pending = false;
    lv_indev_wait_release(input);
    openTouchExtras();
    return;
  }
  if (code != LV_EVENT_PRESSING && code != LV_EVENT_RELEASED &&
      code != LV_EVENT_CLICKED) return;
  if (input) {
    lv_point_t point;
    lv_indev_get_point(input, &point);
    if (abs(point.x - navigation_press_point.x) > kNavigationTapSlop ||
        abs(point.y - navigation_press_point.y) > kNavigationTapSlop) {
      // Keep cancellation latched even if the finger returns to its start.
      navigation_tap_pending = false;
    }
  }
  if (code != LV_EVENT_CLICKED) return;
  const bool open = navigation_tap_pending;
  navigation_tap_pending = false;
  navigation_press_target = nullptr;
  if (!open) return;
  auto *entry = static_cast<HomeEntry *>(lv_event_get_user_data(event));
  entry->open(event);
}

void createHomeNavigation() {
  static HomeEntry entries[] = {
      {"Codex / API", ">_", &lv_font_montserrat_16, 0xE8B875, 146, showUsageView},
      {"PC Status", nullptr, &lv_font_montserrat_16, 0x85CDD5, 130, showComputerView},
      {"电源", LV_SYMBOL_POWER, &azoria_font_zh_16, 0xBAC6C8, 88, showPowerView},
      {"壁纸", LV_SYMBOL_IMAGE, &azoria_font_zh_16, 0xBAC6C8, 94, [](lv_event_t *) { openHomeWallpaper(); }},
  };
  int left = 13;
  for (HomeEntry &entry : entries) {
    lv_obj_t *button = lv_btn_create(controls);
    lv_obj_set_pos(button, left, 94);
    lv_obj_set_size(button, entry.width, 44);
    left += entry.width;
    lv_obj_set_style_bg_color(button, color(0x252929), 0);
    lv_obj_set_style_bg_opa(button, LV_OPA_TRANSP, 0);
    lv_obj_set_style_bg_opa(button, LV_OPA_COVER, LV_STATE_PRESSED);
    lv_obj_set_style_border_width(button, 0, 0);
    lv_obj_set_style_shadow_width(button, 0, 0);
    lv_obj_set_style_pad_all(button, 0, 0);
    Motion::pressFeedback(button);
    lv_obj_set_style_pad_column(button, 7, 0);
    lv_obj_set_flex_flow(button, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(button, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    disableScrolling(button);
    lv_obj_add_flag(button, LV_OBJ_FLAG_PRESS_LOCK | LV_OBJ_FLAG_GESTURE_BUBBLE);
    lv_obj_add_event_cb(button, navigationEntryEvent, LV_EVENT_ALL, &entry);
    if (entry.symbol) {
      staticLabel(button, entry.symbol, 0, 0, &lv_font_montserrat_16, entry.accent);
    } else {
      static constexpr lv_point_t pulse[] = {{1, 9}, {5, 9}, {8, 2}, {11, 16}, {14, 9}, {17, 9}};
      lv_obj_t *wave = lv_line_create(button);
      lv_obj_set_size(wave, 19, 19);
      lv_line_set_points(wave, pulse, sizeof(pulse) / sizeof(pulse[0]));
      lv_obj_set_style_line_color(wave, color(entry.accent), 0);
      lv_obj_set_style_line_width(wave, 2, 0);
      lv_obj_set_style_line_rounded(wave, true, 0);
      lv_obj_clear_flag(wave, LV_OBJ_FLAG_CLICKABLE);
    }
    staticLabel(button, entry.title, 0, 0, entry.font, 0xEBF0F1);
  }
}

void hideImmersiveLyrics(lv_event_t *) {
  if (!music_immersive_view) return;
  Navigation::remove(music_immersive_view);
  hideMusicVolume();
  lv_obj_add_flag(music_immersive_view, LV_OBJ_FLAG_HIDDEN);
  Motion::settle(immersive_title);
  settleLyrics();
  revealLyrics(true);
  scheduleFullRedraw();
}

void showImmersiveLyrics(lv_event_t *) {
  if (!music_immersive_view) return;
  hideMusicVolume();
  lv_obj_clear_flag(music_immersive_view, LV_OBJ_FLAG_HIDDEN);
  lv_obj_move_foreground(music_immersive_view);
  Navigation::enter(music_immersive_view, [] { hideImmersiveLyrics(nullptr); }, music_volume_panel, true);
  Motion::settle(music_title);
  settleLyrics();
  Motion::reveal(immersive_title);
  revealLyrics(true);
  last_interaction_at = millis();
  scheduleFullRedraw();
}

lv_obj_t *musicButton(lv_obj_t *parent, int x, const char *text,
                      const char *action, lv_obj_t **button_label = nullptr) {
  lv_obj_t *button = lv_btn_create(parent);
  lv_obj_set_pos(button, x - 31, 380);
  lv_obj_set_size(button, 62, 62);
  lv_obj_set_style_bg_opa(button, LV_OPA_TRANSP, 0);
  lv_obj_set_style_bg_color(button, color(0x0A1A2E), 0);
  lv_obj_set_style_bg_opa(button, LV_OPA_COVER, LV_STATE_PRESSED);
  lv_obj_set_style_shadow_width(button, 0, 0);
  lv_obj_set_style_radius(button, 16, 0);
  lv_obj_set_style_border_width(button, 0, 0);
  lv_obj_set_style_pad_all(button, 0, 0);
  disableScrolling(button);
  Motion::pressFeedback(button);
  if (action) lv_obj_add_event_cb(button, musicControlClicked, LV_EVENT_CLICKED,
                                  const_cast<char *>(action));
  else lv_obj_add_event_cb(button, [](lv_event_t *) { animateAdjustmentPanel(music_volume_panel, true); },
                           LV_EVENT_CLICKED, nullptr);
  lv_obj_t *caption = label(button, text, 0, 0, &lv_font_montserrat_22);
  lv_obj_set_width(caption, 62);
  lv_obj_set_style_text_align(caption, LV_TEXT_ALIGN_CENTER, 0);
  lv_obj_set_style_text_line_space(caption, 8, 0);
  lv_obj_set_style_text_color(caption, color(0xF8FAFC), 0);
  lv_obj_center(caption);
  if (button_label) *button_label = caption;
  return button;
}

void createMusicVolume(lv_obj_t *parent) {
  music_volume_panel = adjustmentPanel(parent, "VOLUME", "系统音量", &icon_sound_16,
                                       kSoundAccent, &music_volume_value,
                                       &music_volume_slider, hideMusicVolume, 0,
                                       &music_volume_icon);
  lv_obj_add_event_cb(music_volume_panel, panelSwipeToClose,
                      LV_EVENT_GESTURE, music_volume_panel);
  lv_slider_set_range(music_volume_slider, 0, 100);
  lv_obj_clear_flag(music_volume_slider, LV_OBJ_FLAG_GESTURE_BUBBLE);
  lv_obj_add_event_cb(music_volume_slider, volumePressed, LV_EVENT_PRESSED, nullptr);
  lv_obj_add_event_cb(music_volume_slider, volumeChanged, LV_EVENT_VALUE_CHANGED, nullptr);
  lv_obj_add_event_cb(music_volume_slider, volumeReleased, LV_EVENT_RELEASED, nullptr);
  lv_obj_add_event_cb(music_volume_slider, volumeReleased, LV_EVENT_PRESS_LOST, nullptr);
  updateVolumeVisual(lv_slider_get_value(volume_slider));
}

// Center the measured text inside a fixed slot, including wrapped lines.
lv_obj_t *musicLyricSlot(lv_obj_t *parent, int x, int y, int width, int height,
                         uint32_t text_color) {
  lv_obj_t *slot = lv_obj_create(parent);
  lv_obj_set_pos(slot, x, y);
  lv_obj_set_size(slot, width, height);
  lv_obj_set_style_bg_opa(slot, LV_OPA_TRANSP, 0);
  lv_obj_set_style_border_width(slot, 0, 0);
  lv_obj_set_style_pad_all(slot, 0, 0);
  disableScrolling(slot);
  lv_obj_clear_flag(slot, LV_OBJ_FLAG_CLICKABLE);
  lv_obj_t *line = label(slot, "", 0, 0, &azoria_font_zh_28);
  lv_obj_set_width(line, width);
  lv_obj_set_height(line, LV_SIZE_CONTENT);
  lv_label_set_long_mode(line, LV_LABEL_LONG_WRAP);
  lv_obj_set_style_text_align(line, LV_TEXT_ALIGN_CENTER, 0);
  lv_obj_set_style_text_color(line, color(text_color), 0);
  lv_obj_set_style_text_line_space(line, 5, 0);
  lv_obj_center(line);
  return line;
}

void musicSeekChanged(lv_event_t *event) {
  const auto code = lv_event_get_code(event);
  if (code == LV_EVENT_PRESSED) {
    RemoteState state = getRemoteState();
    music_seeking = state.music_can_seek && state.music_duration_ms > 0;
    if (music_seeking) Navigation::tracking = false;
    music_seek_duration = state.music_duration_ms;
  }
  if (music_seeking && (code == LV_EVENT_VALUE_CHANGED || code == LV_EVENT_RELEASED)) {
    const uint32_t position = static_cast<uint64_t>(
        lv_slider_get_value(music_progress_bar)) * music_seek_duration / 1000;
    char time[16];
    formatMusicTime(position, time, sizeof(time));
    setMusicLabel(music_elapsed_label, time);
    last_interaction_at = millis();
    if (code == LV_EVENT_RELEASED) {
      music_seeking = false;
      if (!queueMusicControl("seek", position)) setFooter("跳转失败，请重试");
      shown_revision = UINT32_MAX;
    }
  }
  if (code == LV_EVENT_PRESS_LOST) {
    music_seeking = false;
    shown_revision = UINT32_MAX;
  }
}

void drawMusicParticles(lv_event_t *event) {
  lv_area_t bounds;
  lv_obj_get_coords(lv_event_get_target(event), &bounds);
  const int cx = (bounds.x1 + bounds.x2) / 2, cy = (bounds.y1 + bounds.y2) / 2;
  lv_draw_rect_dsc_t dot;
  lv_draw_rect_dsc_init(&dot);
  dot.radius = LV_RADIUS_CIRCLE;
  auto *ctx = lv_event_get_draw_ctx(event);
  for (int i = 0; i < 112; ++i) {
    const int angle = (i * 137 + particle_phase) % 360;
    const int depth = lv_trigo_sin(angle);
    int x, y;
    int opacity = 158 + depth * 62 / 32768;
    if (i < 56) {
      const int radius = 67 + i * 37 % 94;
      x = lv_trigo_cos(angle) * radius / 32768;
      y = depth * (34 + i * 13 % 44) / 32768 - x / 5;
    } else {
      // Drift through the orbit on gently curved paths. Fade across the wrap.
      const int travel = angle * 420 / 360;
      x = i % 4 ? travel - 210 : 210 - travel;
      y = i * 47 % 141 - 70 + lv_trigo_sin(angle * 2 + i * 9) * 21 / 32768;
      opacity = opacity * min(28, min(travel, 420 - travel)) / 28;
      opacity = opacity * LV_CLAMP(0, abs(x) + abs(y) - 24, 32) / 32;
    }
    const lv_coord_t px = cx + x, py = cy + y;
    const int size = 2 + i % 3 + (depth > 18000);
    lv_area_t core = {px, py, static_cast<lv_coord_t>(px + size - 1),
                      static_cast<lv_coord_t>(py + size - 1)};
    lv_area_t halo = core;
    lv_area_increase(&halo, 4, 4);
    if (!_lv_area_is_on(&halo, ctx->clip_area)) continue;
    dot.bg_color = color(i % 5 ? 0x85CDD5 : 0xDBF4EF);
    if (size >= 4) {
      dot.bg_opa = opacity / 12;
      lv_draw_rect(ctx, &dot, &halo);
      lv_area_increase(&halo, -2, -2);
      dot.bg_opa = opacity / 5;
      lv_draw_rect(ctx, &dot, &halo);
    }
    dot.bg_opa = opacity;
    lv_draw_rect(ctx, &dot, &core);
  }
}

void createMusicEmptyView() {
  music_empty_view = card(music_view, 0, 0, 480, 480);
  lv_obj_set_style_bg_color(music_empty_view, color(0x050505), 0);
  lv_obj_set_style_radius(music_empty_view, 0, 0);
  createUiImage(music_empty_view, &music_wordmark, 26, 18, color(0xF6F1E9));

  music_particles = lv_obj_create(music_empty_view);
  lv_obj_remove_style_all(music_particles);
  lv_obj_set_pos(music_particles, 20, 94);
  lv_obj_set_size(music_particles, 440, 214);
  lv_obj_clear_flag(music_particles, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
  lv_obj_add_event_cb(music_particles, drawMusicParticles, LV_EVENT_DRAW_MAIN, nullptr);
  auto *note = staticLabel(music_particles, LV_SYMBOL_AUDIO, 0, 0, &lv_font_montserrat_36, 0xBBE8E8);
  lv_obj_center(note);

  music_empty_heading = staticLabel(music_empty_view, "暂无音乐", 24, 324,
                                   &azoria_font_zh_28, 0xF6F1E9);
  lv_obj_set_width(music_empty_heading, 432);
  lv_obj_set_style_text_align(music_empty_heading, LV_TEXT_ALIGN_CENTER, 0);
  lv_obj_t *hint = staticLabel(music_empty_view, "在电脑上播放音乐后自动同步", 24, 369,
                                &azoria_font_zh_16, 0x92929C);
  lv_obj_set_width(hint, 432);
  lv_obj_set_style_text_align(hint, LV_TEXT_ALIGN_CENTER, 0);
  music_empty_connection = staticLabel(music_empty_view, "", 24, 438,
                                        &azoria_font_zh_16, 0x85CDD5);
  lv_obj_set_width(music_empty_connection, 432);
  lv_obj_set_style_text_align(music_empty_connection, LV_TEXT_ALIGN_CENTER, 0);
}

void updateMusicEmptyView(const RemoteState &state) {
  if (state.music_available) {
    if (!lv_obj_has_flag(music_empty_view, LV_OBJ_FLAG_HIDDEN)) {
      lv_obj_add_flag(music_empty_view, LV_OBJ_FLAG_HIDDEN);
      Motion::settle(music_empty_heading);
      if (music_view_active) Motion::reveal(music_title);
    }
    return;
  }
  if (lv_obj_has_flag(music_empty_view, LV_OBJ_FLAG_HIDDEN)) {
    Navigation::remove(music_immersive_view);
    lv_obj_clear_flag(music_empty_view, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_flag(music_immersive_view, LV_OBJ_FLAG_HIDDEN);
    settleLyrics();
    Motion::settle(music_title);
    Motion::settle(immersive_title);
    if (music_view_active) Motion::reveal(music_empty_heading);
  }
  setMusicLabel(music_empty_connection, state.online ? "电脑已连接" : "等待电脑连接");
}

void createMusicView(lv_obj_t *parent) {
  music_view = lv_obj_create(parent);
  lv_obj_set_pos(music_view, 0, 0);
  lv_obj_set_size(music_view, 480, 480);
  lv_obj_set_style_radius(music_view, 0, 0);
  lv_obj_set_style_bg_color(music_view, color(0x050505), 0);
  lv_obj_set_style_bg_opa(music_view, LV_OPA_COVER, 0);
  lv_obj_set_style_border_width(music_view, 0, 0);
  lv_obj_set_style_pad_all(music_view, 0, 0);
  disableScrolling(music_view);

  lv_obj_t *back = lv_btn_create(music_view);
  // Match PC Status's visible return button while enlarging only its hit area.
  lv_obj_set_pos(back, 418, 15);
  lv_obj_set_size(back, 44, 44);
  lv_obj_set_ext_click_area(back, 16);
  lv_obj_clear_flag(back, LV_OBJ_FLAG_SCROLLABLE);
  lv_obj_set_style_bg_opa(back, LV_OPA_TRANSP, 0);
  lv_obj_set_style_bg_color(back, color(0x252929), 0);
  lv_obj_set_style_bg_opa(back, LV_OPA_COVER, LV_STATE_PRESSED);
  Motion::pressFeedback(back);
  lv_obj_set_style_border_width(back, 0, 0);
  lv_obj_set_style_shadow_width(back, 0, 0);
  lv_obj_add_event_cb(back, Navigation::back, LV_EVENT_CLICKED, nullptr);
  lv_obj_t *back_label = staticLabel(back, LV_SYMBOL_LEFT, 0, 0,
                                    &lv_font_montserrat_18, 0xF6F1E9);
  lv_obj_center(back_label);

  createUiImage(music_view, &music_wordmark, 26, 18, color(0xF6F1E9));
  track_tint = createTrackTint(music_view, 74);
  music_title = label(music_view, "暂无音乐", 114, 87, &azoria_font_zh_28);
  lv_obj_set_width(music_title, 338);
  lv_label_set_long_mode(music_title, LV_LABEL_LONG_SCROLL_CIRCULAR);
  lv_obj_set_style_text_color(music_title, color(0xFFFFFF), 0);
  lv_obj_set_style_text_opa(music_title, LV_OPA_COVER, 0);
  music_artist = label(music_view, "", 114, 126, &azoria_font_zh_16);
  lv_obj_set_width(music_artist, 338);
  lv_label_set_long_mode(music_artist, LV_LABEL_LONG_SCROLL_CIRCULAR);
  lv_obj_set_style_text_color(music_artist, color(0xCBD5E1), 0);
  lv_obj_set_style_text_opa(music_artist, LV_OPA_COVER, 0);
  music_lyric_previous = musicLyricSlot(music_view, 28, 166, 424, 43, 0x71717A);
  music_lyric_current = musicLyricSlot(music_view, 24, 206, 432, 64, 0xF6F1E9);
  lv_obj_t *current_panel = lv_obj_get_parent(music_lyric_current);
  lv_obj_add_flag(current_panel, LV_OBJ_FLAG_CLICKABLE);
  lv_obj_add_event_cb(current_panel, showImmersiveLyrics, LV_EVENT_CLICKED, nullptr);
  music_lyric_next = musicLyricSlot(music_view, 28, 270, 424, 43, 0x71717A);

  for (auto *line : {music_lyric_previous, music_lyric_next}) {
    lv_obj_set_style_text_font(line, &azoria_font_zh_16, 0);
    lv_obj_center(line);
  }
  music_elapsed_label = staticLabel(music_view, "0:00", 28, 347,
                                    &lv_font_montserrat_14, 0x94A3B8);
  music_duration_label = staticLabel(music_view, "0:00", 402, 347,
                                     &lv_font_montserrat_14, 0x94A3B8);
  lv_obj_set_width(music_duration_label, 50);
  lv_obj_set_style_text_align(music_duration_label, LV_TEXT_ALIGN_RIGHT, 0);
  music_progress_bar = lv_slider_create(music_view);
  lv_obj_set_pos(music_progress_bar, 28, 329);
  lv_obj_set_size(music_progress_bar, 424, 3);
  lv_slider_set_range(music_progress_bar, 0, 1000);
  lv_slider_set_value(music_progress_bar, 0, LV_ANIM_OFF);
  lv_obj_set_style_bg_color(music_progress_bar, color(0x27272A), LV_PART_MAIN);
  lv_obj_set_style_bg_opa(music_progress_bar, LV_OPA_COVER, LV_PART_MAIN);
  lv_obj_set_style_radius(music_progress_bar, 3, LV_PART_MAIN);
  lv_obj_set_style_radius(music_progress_bar, 3, LV_PART_INDICATOR);

  lv_obj_set_style_bg_color(music_progress_bar, color(0x85CDD5), LV_PART_INDICATOR);
  lv_obj_set_style_bg_color(music_progress_bar, color(0x85CDD5), LV_PART_KNOB);
  lv_obj_set_style_pad_all(music_progress_bar, 6, LV_PART_KNOB);
  lv_obj_set_ext_click_area(music_progress_bar, 18);
  lv_obj_add_event_cb(music_progress_bar, musicSeekChanged, LV_EVENT_ALL, nullptr);

  musicButton(music_view, 48, LV_SYMBOL_VOLUME_MAX, nullptr);
  music_buttons[0] = musicButton(music_view, 145, LV_SYMBOL_PREV, "previous");
  music_buttons[1] = musicButton(music_view, 240, LV_SYMBOL_PLAY, "toggle-play", &music_play_label);
  lv_obj_set_style_radius(music_buttons[1], LV_RADIUS_CIRCLE, 0);
  lv_obj_set_style_bg_color(music_buttons[1], color(0x85CDD5), 0);
  lv_obj_set_style_bg_color(music_buttons[1], color(0x71ADB4), LV_STATE_PRESSED);
  lv_obj_set_style_bg_opa(music_buttons[1], LV_OPA_COVER, 0);
  lv_obj_set_style_text_color(music_play_label, color(0x101819), 0);
  music_buttons[2] = musicButton(music_view, 335, LV_SYMBOL_NEXT, "next");
  music_buttons[3] = musicButton(music_view, 432, LV_SYMBOL_LOOP, "cycle-mode", &music_mode_label);
  lv_obj_set_style_text_font(music_mode_label, &azoria_font_zh_16, 0);

  music_immersive_view = lv_obj_create(music_view);
  lv_obj_set_pos(music_immersive_view, 0, 0);
  lv_obj_set_size(music_immersive_view, 480, 480);
  lv_obj_set_style_radius(music_immersive_view, 0, 0);
  lv_obj_set_style_bg_color(music_immersive_view, color(0x000000), 0);
  lv_obj_set_style_bg_opa(music_immersive_view, LV_OPA_COVER, 0);
  lv_obj_set_style_border_width(music_immersive_view, 0, 0);
  lv_obj_set_style_pad_all(music_immersive_view, 0, 0);
  disableScrolling(music_immersive_view);

  music_immersive_previous = musicLyricSlot(music_immersive_view, 28, 182, 424, 44, 0x71717A);
  music_immersive_current = musicLyricSlot(music_immersive_view, 24, 228, 432, 76, 0xFFFFFF);
  music_immersive_next = musicLyricSlot(music_immersive_view, 28, 306, 424, 44, 0x71717A);
  music_immersive_indicator = lv_obj_create(music_immersive_view);
  lv_obj_set_pos(music_immersive_indicator, 14, 236);
  lv_obj_set_size(music_immersive_indicator, 4, 60);
  lv_obj_set_style_bg_color(music_immersive_indicator, color(0x168BFF), 0);
  lv_obj_set_style_bg_opa(music_immersive_indicator, LV_OPA_COVER, 0);
  lv_obj_set_style_border_width(music_immersive_indicator, 0, 0);
  lv_obj_set_style_radius(music_immersive_indicator, 2, 0);
  lv_obj_clear_flag(music_immersive_indicator,
                    LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
  const int extra_y[] = {90, 136, 352, 398};
  for (int i = 0; i < 4; ++i) {
    music_immersive_extra[i] = musicLyricSlot(music_immersive_view, 28, extra_y[i], 424, 44,
                                             i == 0 || i == 3 ? 0x3F3F46 : 0x52525B);
  }
  // Keep context to a single line so seven rows remain compact.
  for (auto *line : {music_immersive_previous, music_immersive_next,
                    music_immersive_extra[0], music_immersive_extra[1],
                    music_immersive_extra[2], music_immersive_extra[3]}) {
    lv_obj_set_height(line, 34);
    lv_label_set_long_mode(line, LV_LABEL_LONG_DOT);
  }
  immersive_tint = createTrackTint(music_immersive_view, 8);
  immersive_title = label(music_immersive_view, "暂无音乐", 104, 39, &azoria_font_zh_16);
  lv_obj_set_width(immersive_title, 344);
  lv_label_set_long_mode(immersive_title, LV_LABEL_LONG_DOT);
  lv_obj_set_style_text_color(immersive_title, color(0xFFFFFF), 0);
  lv_obj_set_style_text_opa(immersive_title, LV_OPA_COVER, 0);

  music_cover_pixels = static_cast<uint8_t *>(
      heap_caps_calloc(kMusicCoverBytes, 1,
                       MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  if (music_cover_pixels) {
    artwork_from = static_cast<lv_color_t *>(heap_caps_calloc(2, kMusicCoverBytes,
                                         MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (artwork_from) artwork_to = artwork_from + kMusicCoverBytes / sizeof(lv_color_t);
  }
  music_cover_descriptor.header.cf = LV_IMG_CF_TRUE_COLOR;
  music_cover_descriptor.header.w = 64;
  music_cover_descriptor.header.h = 64;
  music_cover_descriptor.data_size = music_cover_pixels ? kMusicCoverBytes : 0;
  music_cover_descriptor.data = music_cover_pixels;
  auto create_cover = [](lv_obj_t *parent, int x, int y, lv_obj_t **placeholder) {
    lv_obj_t *frame = lv_obj_create(parent);
    lv_obj_set_pos(frame, x, y);
    lv_obj_set_size(frame, 64, 64);
    lv_obj_set_style_pad_all(frame, 0, 0);
    lv_obj_set_style_border_width(frame, 0, 0);
    lv_obj_set_style_radius(frame, 10, 0);
    lv_obj_set_style_clip_corner(frame, true, 0);
    lv_obj_set_style_bg_color(frame, color(0x202024), 0);
    disableScrolling(frame);
    *placeholder = staticLabel(frame, LV_SYMBOL_AUDIO, 0, 0, &lv_font_montserrat_28, 0x85CDD5);
    lv_obj_center(*placeholder);
    lv_obj_t *cover = lv_img_create(frame);
    if (music_cover_descriptor.data) {
      lv_img_set_src(cover, &music_cover_descriptor);
    }
    lv_obj_add_flag(cover, LV_OBJ_FLAG_HIDDEN);
    return cover;
  };
  music_cover = create_cover(music_view, 26, 84, &music_cover_placeholder);
  immersive_cover = create_cover(music_immersive_view, 24, 18, &immersive_cover_placeholder);
  lv_obj_move_foreground(music_immersive_view);

  lv_obj_t *immersive_exit = lv_btn_create(music_immersive_view);
  lv_obj_set_pos(immersive_exit, 0, 0);
  lv_obj_set_size(immersive_exit, 480, 480);
  lv_obj_set_style_bg_opa(immersive_exit, LV_OPA_TRANSP, 0);
  lv_obj_set_style_shadow_width(immersive_exit, 0, 0);
  lv_obj_set_style_border_width(immersive_exit, 0, 0);
  lv_obj_set_style_pad_all(immersive_exit, 0, 0);
  disableScrolling(immersive_exit);
  lv_obj_add_event_cb(immersive_exit, Navigation::back, LV_EVENT_CLICKED,
                      nullptr);
  createMusicEmptyView();
  lv_obj_move_foreground(back);
  installMusicVolumeGesture(music_view);
  // Stop music gestures here so they cannot open the home backlight panel.
  lv_obj_clear_flag(music_view, LV_OBJ_FLAG_GESTURE_BUBBLE);
  lv_obj_add_event_cb(music_view, musicVolumeGesture, LV_EVENT_GESTURE, nullptr);
  createMusicVolume(music_view);
  lv_obj_add_flag(music_immersive_view, LV_OBJ_FLAG_HIDDEN);
  lv_obj_add_flag(music_view, LV_OBJ_FLAG_HIDDEN);
}

void createBacklightPanel(lv_obj_t *parent) {
  backlight_panel = adjustmentPanel(parent, "TOUCH LIGHT", "Touch 屏幕亮度", &icon_sun_16,
                                    kLightAccent, &backlight_value,
                                    &backlight_slider, closeBacklightPanel,
                                    kMinBacklightPercent);
  lv_obj_add_event_cb(backlight_panel, panelSwipeToClose,
                      LV_EVENT_GESTURE, backlight_panel);
  lv_label_set_text_fmt(backlight_value, "%d%%", current_backlight_percent);
  lv_slider_set_range(backlight_slider, kMinBacklightPercent, 100);
  lv_slider_set_value(backlight_slider, current_backlight_percent, LV_ANIM_OFF);
  lv_obj_clear_flag(backlight_slider, LV_OBJ_FLAG_GESTURE_BUBBLE);
  lv_obj_add_event_cb(
      backlight_slider, backlightChanged, LV_EVENT_VALUE_CHANGED, nullptr);
  lv_obj_add_event_cb(
      backlight_slider, backlightReleased, LV_EVENT_RELEASED, nullptr);
  lv_obj_add_event_cb(
      backlight_slider, backlightReleased, LV_EVENT_PRESS_LOST, nullptr);

}

struct InputGlyph {
  const lv_img_dsc_t *image;
  int x, y;
};

InputGlyph inputGlyph(char kind) {
  switch (kind) {
    case 'w': return {&icon_windows_36, 39, 23};
    case 'm': return {&icon_apple_36, 39, 22};
    case 'l': return {&icon_linux_40, 37, 20};
    default: return {&icon_tv_active_48, 30, 12};
  }
}

void drawLaptop(lv_event_t *event) {
  auto *icon = lv_event_get_target(event);
  auto *ctx = lv_event_get_draw_ctx(event);
  lv_area_t base;
  lv_obj_get_coords(icon, &base);
  lv_area_t display = base;
  display.x1 += 4;
  display.x2 -= 4;
  display.y2 -= 5;
  lv_draw_rect_dsc_t rect;
  lv_draw_rect_dsc_init(&rect);
  rect.bg_opa = LV_OPA_TRANSP;
  rect.border_color = lv_obj_get_style_img_recolor(icon, 0);
  rect.border_width = 3;
  rect.radius = 4;
  lv_draw_rect(ctx, &rect, &display);
  base.y1 = base.y2 - 3;
  rect.bg_color = rect.border_color;
  rect.bg_opa = LV_OPA_COVER;
  rect.border_width = 0;
  rect.radius = 2;
  lv_draw_rect(ctx, &rect, &base);
}

lv_obj_t *createInputButton(lv_obj_t *parent, int index, int slot) {
  lv_obj_t *button = lv_btn_create(parent);
  lv_obj_set_pos(button, slot * kInputStride, 0);
  lv_obj_set_size(button, kInputButtonWidth, kInputButtonHeight);
  bool selected = index == active_input;
  lv_obj_set_style_bg_color(
      button, color(selected ? 0xE1F4FF : 0x1D1D1D),
      0);
  lv_obj_set_style_shadow_width(button, 0, 0);
  lv_obj_set_style_radius(button, 12, 0);
  lv_obj_set_style_pad_all(button, 0, 0);
  disableScrolling(button);
  lv_obj_clear_flag(button, LV_OBJ_FLAG_SCROLL_ON_FOCUS);
  // A fast flick must still land on a complete row of four inputs.
  if (slot * kInputStride > kPanelPageScrollX) lv_obj_clear_flag(button, LV_OBJ_FLAG_SNAPPABLE);
  lv_obj_set_ext_click_area(button, 3);
  lv_obj_set_style_outline_color(button, color(0xA5B4FC), 0);
  lv_obj_set_style_outline_pad(button, -2, 0);
  Motion::pressFeedback(button);
  lv_obj_add_event_cb(
      button, inputPressed, LV_EVENT_PRESSED,
      reinterpret_cast<void *>(static_cast<intptr_t>(index)));
  lv_obj_add_event_cb(
      button, inputClicked, LV_EVENT_CLICKED,
      reinterpret_cast<void *>(static_cast<intptr_t>(index)));
  lv_obj_clear_flag(button, LV_OBJ_FLAG_GESTURE_BUBBLE);
  lv_obj_add_event_cb(button, inputGesture, LV_EVENT_GESTURE, nullptr);
  lv_obj_add_event_cb(button, screenGesture, LV_EVENT_GESTURE, nullptr);

  if (index == kInternalInput) {
    auto *icon = input_icons[index] = lv_obj_create(button);
    lv_obj_remove_style_all(icon);
    lv_obj_set_pos(icon, 33, 24);
    lv_obj_set_size(icon, 42, 29);
    lv_obj_clear_flag(icon, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_add_event_cb(icon, drawLaptop, LV_EVENT_DRAW_MAIN, nullptr);
  } else {
    const InputGlyph glyph = inputGlyph(kDefaultInputIcons[index]);
    input_icons[index] = createUiImage(button, glyph.image, glyph.x, glyph.y,
                                       color(selected ? 0x050505 : 0xEBF4FF));
  }
  lv_obj_t *caption = label(button, kInputLabels[index], 0, index == kInternalInput ? 63 : 65,
                            index == kInternalInput ? &azoria_font_zh_16 : &lv_font_montserrat_14);
  lv_obj_set_width(caption, kInputButtonWidth);
  lv_obj_set_style_text_align(caption, LV_TEXT_ALIGN_CENTER, 0);
  return button;
}

void setControlsEnabled(bool enabled) {
  if (controls_enabled == enabled) return;
  controls_enabled = enabled;
  lv_obj_t *interactive[] = {
      brightness_slider, volume_slider,
      music_volume_slider,
  };
  for (lv_obj_t *object : interactive) {
    if (!object) continue;
    if (enabled) {
      lv_obj_clear_state(object, LV_STATE_DISABLED);
    } else {
      lv_obj_add_state(object, LV_STATE_DISABLED);
    }
  }
  // The input and mute tiles remain visually faithful while Desktop is
  // reconnecting. Their handlers still surface a localized failure message.
  if (mute_button) lv_obj_clear_state(mute_button, LV_STATE_DISABLED);
  for (lv_obj_t *button : input_buttons) {
    if (button) lv_obj_clear_state(button, LV_STATE_DISABLED);
  }
}

}  // namespace

void openTouchExtras() {
  if (!controls) return;
  Wallpaper::hide();
  hideBacklightPanel();
  noteInteraction();
  TouchExtras::show(controls);
  scheduleFullRedraw();
}

void openUsagePage(uint8_t page) {
  if (!controls) return;
  Wallpaper::hide();
  if (music_view_active) hideMusicView(nullptr);
  hideBacklightPanel();
  if (ComputerView::active()) ComputerView::hide();
  if (PowerView::active()) PowerView::hide();
  UsageView::show(page);
  noteInteraction();
  scheduleFullRedraw();
}

void openHomeWallpaper() {
  if (!wallpaper_hint || Wallpaper::active() || music_view_active ||
      UsageView::active() || ComputerView::active() || PowerView::active()) return;
  hideBacklightPanel();
  last_interaction_at = millis();
  tryOpenWallpaper();
}

void showScreen() {
  Navigation::reset();
  Navigation::depth = 0;
  shown_revision = UINT32_MAX;
  desktop_online = false;
  reveal_input_due = false;
  navigation_press_target = nullptr;
  navigation_tap_pending = false;
  lv_obj_clean(lv_scr_act());
  controls = lv_scr_act();
  disableScrolling(controls);
  lv_obj_set_scroll_dir(controls, LV_DIR_NONE);
  current_backlight_percent = loadBacklightSetting();
  wallpaper_idle_minutes = loadWallpaperIdleMinutes();
  if (applyBacklight(current_backlight_percent)) reportBacklight(true);
  lv_obj_add_event_cb(
      controls, screenGesture, LV_EVENT_GESTURE, nullptr);

  lv_obj_t *music_open_button = lv_btn_create(controls);
  lv_obj_set_pos(music_open_button, 20, 28);
  lv_obj_set_size(music_open_button, 118, 46);
  lv_obj_set_style_bg_opa(music_open_button, LV_OPA_TRANSP, 0);
  lv_obj_set_style_shadow_width(music_open_button, 0, 0);
  lv_obj_set_style_border_width(music_open_button, 0, 0);
  lv_obj_set_style_pad_all(music_open_button, 0, 0);
  disableScrolling(music_open_button);
  lv_obj_set_style_bg_color(music_open_button, color(0x252929), 0);
  lv_obj_set_style_bg_opa(music_open_button, LV_OPA_COVER, LV_STATE_PRESSED);
  Motion::pressFeedback(music_open_button);
  lv_obj_add_event_cb(music_open_button, showMusicView, LV_EVENT_CLICKED, nullptr);
  lv_obj_center(createUiImage(music_open_button, &music_wordmark, 0, 0, color(0xF6F1E9)));
  createHomeNavigation();
  wallpaper_hint = staticLabel(controls, "", 28, 73,
                               &azoria_font_zh_16, 0xBAC6C8);
  lv_obj_add_flag(wallpaper_hint, LV_OBJ_FLAG_HIDDEN);

  status_dot = lv_obj_create(controls);
  lv_obj_set_pos(status_dot, 318, 41);
  lv_obj_set_size(status_dot, 8, 8);
  lv_obj_set_style_radius(status_dot, LV_RADIUS_CIRCLE, 0);
  lv_obj_set_style_border_width(status_dot, 0, 0);
  lv_obj_set_style_bg_color(status_dot, color(0x70FF00), 0);
  clock_label = label(controls, "--:--:--", 338, 19,
                      &azoria_font_din_condensed_48);
  lv_obj_set_style_text_color(clock_label, color(0xF8FAFC), 0);
  weekday_label = staticLabel(controls, "星期--", 339, 64,
                              &azoria_font_zh_16, 0xF8FAFC);
  date_label = staticLabel(controls, "----/--/--", 411, 67,
                           &azoria_font_din_condensed_16, 0xF8FAFC);
  lv_obj_set_style_text_opa(weekday_label, LV_OPA_70, 0);
  lv_obj_set_style_text_opa(date_label, LV_OPA_70, 0);
  updateClock();

  lv_obj_t *brightness_card = card(controls, 13, 166, 458, 102);
  lv_obj_set_style_bg_color(brightness_card, color(0x1D1D1D), 0);
  lv_obj_add_flag(brightness_card, LV_OBJ_FLAG_GESTURE_BUBBLE);
  createUiImage(brightness_card, &icon_sun_16, 18, 27, color(0xEBF4FF));
  lv_obj_t *brightness_title =
      staticLabel(brightness_card, "LIGHT", 41, 24, &lv_font_montserrat_16, 0xF8FAFC);
  lv_obj_set_style_text_opa(brightness_title, LV_OPA_50, 0);
  brightness_value = label(brightness_card, "50%", 374, 34,
                            &azoria_font_din_condensed_48);
  lv_obj_set_width(brightness_value, 72);
  lv_obj_set_style_text_align(brightness_value, LV_TEXT_ALIGN_RIGHT, 0);
  lv_obj_set_style_text_color(brightness_value, color(0xF8FAFC), 0);
  lv_obj_set_style_text_opa(brightness_value, LV_OPA_COVER, 0);
  for (int index = 0; index < kBrightnessSegmentCount; ++index) {
    lv_obj_t *segment = lv_obj_create(brightness_card);
    brightness_segments[index] = segment;
    lv_obj_set_pos(segment, 19 + static_cast<int>(index * 8.85f), 57);
    lv_obj_set_size(segment, 3, 22);
    lv_obj_set_style_bg_color(segment, color(0x555555), 0);
    lv_obj_set_style_bg_opa(segment, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(segment, 0, 0);
    lv_obj_set_style_radius(segment, 2, 0);
    lv_obj_clear_flag(segment, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
  }
  brightness_slider = lv_slider_create(brightness_card);
  lv_obj_add_flag(brightness_slider, LV_OBJ_FLAG_GESTURE_BUBBLE);
  lv_obj_set_pos(brightness_slider, 15, 48);
  lv_obj_set_size(brightness_slider, 340, 38);
  lv_slider_set_range(brightness_slider, 0, 100);
  lv_slider_set_value(brightness_slider, 50, LV_ANIM_OFF);
  lv_obj_set_style_bg_opa(brightness_slider, LV_OPA_TRANSP, LV_PART_MAIN);
  lv_obj_set_style_bg_opa(brightness_slider, LV_OPA_TRANSP, LV_PART_INDICATOR);
  lv_obj_set_style_bg_opa(brightness_slider, LV_OPA_TRANSP, LV_PART_KNOB);
  lv_obj_set_style_border_width(brightness_slider, 0, LV_PART_MAIN);
  lv_obj_add_event_cb(
      brightness_slider, brightnessPressed, LV_EVENT_PRESSED, nullptr);
  lv_obj_add_event_cb(
      brightness_slider, brightnessChanged, LV_EVENT_VALUE_CHANGED, nullptr);
  lv_obj_add_event_cb(
      brightness_slider, brightnessReleased, LV_EVENT_RELEASED, nullptr);
  lv_obj_add_event_cb(
      brightness_slider, brightnessReleased, LV_EVENT_PRESS_LOST, nullptr);

  lv_obj_t *volume_card = card(controls, 13, 274, 374, 77);
  lv_obj_set_style_bg_color(volume_card, color(0x1D1D1D), 0);
  lv_obj_add_flag(volume_card, LV_OBJ_FLAG_GESTURE_BUBBLE);
  createUiImage(volume_card, &icon_sound_16, 15, 20, color(0xEBF4FF));
  lv_obj_t *volume_title =
      staticLabel(volume_card, "SOUND", 39, 17, &lv_font_montserrat_16, 0xF8FAFC);
  lv_obj_set_style_text_opa(volume_title, LV_OPA_50, 0);
  volume_slider = lv_slider_create(volume_card);
  lv_obj_add_flag(volume_slider, LV_OBJ_FLAG_GESTURE_BUBBLE);
  lv_obj_set_pos(volume_slider, 15, 53);
  lv_slider_set_range(volume_slider, 0, 100);
  lv_slider_set_value(volume_slider, 20, LV_ANIM_OFF);
  styleSlider(volume_slider, 340, 0xA9D2FF);
  lv_obj_set_ext_click_area(volume_slider, 16);
  lv_obj_add_event_cb(
      volume_slider, volumePressed, LV_EVENT_PRESSED, nullptr);
  lv_obj_add_event_cb(
      volume_slider, volumeChanged, LV_EVENT_VALUE_CHANGED, nullptr);
  lv_obj_add_event_cb(
      volume_slider, volumeReleased, LV_EVENT_RELEASED, nullptr);
  lv_obj_add_event_cb(
      volume_slider, volumeReleased, LV_EVENT_PRESS_LOST, nullptr);

  mute_button = lv_btn_create(controls);
  lv_obj_set_pos(mute_button, 391, 276);
  lv_obj_set_size(mute_button, 79, 77);
  lv_obj_set_style_bg_color(mute_button, color(0x1D1D1D), 0);
  lv_obj_set_style_shadow_width(mute_button, 0, 0);
  lv_obj_set_style_radius(mute_button, 12, 0);
  lv_obj_set_style_pad_all(mute_button, 0, 0);
  disableScrolling(mute_button);
  Motion::pressFeedback(mute_button);
  lv_obj_add_flag(mute_button, LV_OBJ_FLAG_GESTURE_BUBBLE);
  lv_obj_add_event_cb(mute_button, muteClicked, LV_EVENT_CLICKED, nullptr);
  mute_icon = createUiImage(mute_button, &icon_mute_24, 27, 26,
                               color(0xF04438));
  footer_text = staticLabel(controls, "", 0, 0, &azoria_font_zh_16,
                            0xFF6B6B);
  lv_obj_set_width(footer_text, 200);
  lv_obj_set_style_text_align(footer_text, LV_TEXT_ALIGN_RIGHT, 0);
  lv_obj_align(footer_text, LV_ALIGN_TOP_RIGHT, -16, 141);
  next_clock_update = 0;
  input_strip = lv_obj_create(controls);
  lv_obj_set_pos(input_strip, 13, 360);
  lv_obj_set_size(input_strip, kInputStripWidth, kInputStripHeight);
  lv_obj_set_style_bg_opa(input_strip, LV_OPA_TRANSP, 0);
  lv_obj_set_style_border_width(input_strip, 0, 0);
  lv_obj_set_style_radius(input_strip, 0, 0);
  lv_obj_set_style_pad_all(input_strip, 0, 0);
  lv_obj_set_scroll_dir(input_strip, LV_DIR_HOR);
  lv_obj_set_scroll_snap_x(input_strip, LV_SCROLL_SNAP_START);
  lv_obj_set_scrollbar_mode(input_strip, LV_SCROLLBAR_MODE_OFF);
  lv_obj_clear_flag(input_strip, LV_OBJ_FLAG_SCROLL_CHAIN);
  lv_obj_add_flag(input_strip, LV_OBJ_FLAG_SCROLLABLE |
                               LV_OBJ_FLAG_SCROLL_MOMENTUM |
                               LV_OBJ_FLAG_SCROLL_ELASTIC);
  lv_obj_add_event_cb(
      input_strip, inputStripScrolled, LV_EVENT_SCROLL_BEGIN, nullptr);
  lv_obj_add_event_cb(
      input_strip, inputStripScrolled, LV_EVENT_SCROLL_END, nullptr);
  for (int slot = 0; slot < kInputCount; ++slot) {
    int index = kInputOrder[slot];
    input_buttons[index] = createInputButton(input_strip, index, slot);
    lv_obj_add_state(input_buttons[index], LV_STATE_DISABLED);
  }
  createBacklightPanel(controls);
  Wallpaper::createView(controls, wallpaperClicked);
  createMusicView(controls);
  UsageView::create(controls);
  ComputerView::create(controls);
  PowerView::create(controls);
  updateInputButtons();
  updateMuteVisual();
  lit_segments = 0;
  updateBrightnessSegments(50);

  controls_enabled = true;
  setControlsEnabled(false);
  last_interaction_at = millis();
  wallpaper_open_pending = false;
  touch_sleep_applied = false;
}

void refresh() {
  if (!controls || !brightness_slider) return;
  RemoteState state = getRemoteState();
  applyRotation(state.touch_rotation_degrees);
  applyTouchSleep(touchSleepActive(state) &&
      (touch_sleep_wake_until==0 || static_cast<int32_t>(millis()-touch_sleep_wake_until)>=0));
  if (touch_sleep_applied) return;
  if (TouchExtras::visible()) { TouchExtras::refresh(state.online && state.music_playing); return; }
  if (!lv_obj_has_flag(wallpaper_hint, LV_OBJ_FLAG_HIDDEN) &&
      static_cast<int32_t>(millis() - wallpaper_hint_until) >= 0) {
    if (wallpaper_open_pending && !Wallpaper::active() && !music_view_active &&
        !UsageView::active() && !ComputerView::active() && !PowerView::active()) {
      tryOpenWallpaper();
    } else {
      wallpaper_open_pending = false;
      lv_obj_add_flag(wallpaper_hint, LV_OBJ_FLAG_HIDDEN);
    }
  }
  if (!Wallpaper::active() && !music_view_active && !UsageView::active() && !ComputerView::active() && !PowerView::active() &&
      wallpaper_idle_minutes > 0 &&
      millis() - last_interaction_at >=
          static_cast<uint32_t>(wallpaper_idle_minutes) * 60UL * 1000UL &&
      Wallpaper::show(Wallpaper::OpenMode::Idle) == Wallpaper::OpenResult::Opened) {
    scheduleFullRedraw();
  }
  if (Wallpaper::active()) {
    Wallpaper::refresh();
    return;
  }
  if (UsageView::active()) {
    UsageView::refresh(state);
    return;
  }
  if (ComputerView::active()) {
    ComputerView::refresh(state);
    return;
  }
  if (PowerView::active()) {
    PowerView::refresh(state);
    return;
  }
  if (music_view_active && !state.music_available &&
      lv_obj_has_flag(music_volume_panel, LV_OBJ_FLAG_HIDDEN)) {
    const uint16_t phase = (millis() / 80 % 120) * 3;
    if (phase != particle_phase) {
      particle_phase = phase;
      lv_obj_invalidate(music_particles);
    }
  }
  if (!music_view_active && static_cast<int32_t>(millis() - next_clock_update) >= 0) {
    updateClock();
    next_clock_update = millis() + 1000;
  }
  bool brightness_needs_reconcile =
      !brightness_dragging && !state.brightness_pending &&
      lv_slider_get_value(brightness_slider) != state.brightness;
  bool volume_needs_reconcile =
      !volume_dragging && !state.volume_pending &&
      lv_slider_get_value(volume_slider) != state.volume;
  bool mute_needs_reconcile =
      !state.mute_pending && local_muted != state.muted;
  int reported_input = inputIndex(state.input);
  bool input_needs_reconcile =
      !state.input_pending && reported_input >= 0 &&
      active_input != static_cast<uint16_t>(reported_input);
  const bool can_reveal_input = !state.input_pending && !Navigation::down;
  bool enabled_needs_reconcile = controls_enabled != state.ready;
  const bool notice_expired = input_notice && millis() - input_notice_at >= kInputNoticeMs;
  if (notice_expired) input_notice = nullptr;
  // The transport clears the old cover before fetching the next one.
  // Bridge a short gap, but never keep stale art indefinitely.
  const bool artwork_changed = shown_artwork_revision != state.music_artwork_revision;
  if (artwork_changed && !state.music_has_artwork && artwork_visible &&
      music_view_active && state.music_available && !artwork_clear_due)
    artwork_clear_due = millis() + 420;
  const bool update_artwork = artwork_changed && (state.music_has_artwork || !state.music_available ||
      !music_view_active || !artwork_clear_due || static_cast<int32_t>(millis() - artwork_clear_due) >= 0);
  if (!notice_expired && !update_artwork && state.revision == shown_revision &&
      !brightness_needs_reconcile && !volume_needs_reconcile &&
      !mute_needs_reconcile &&
      !input_needs_reconcile && !(reveal_input_due && can_reveal_input) &&
      !enabled_needs_reconcile) {
    return;
  }
  shown_revision = state.revision;
  const bool was_selected = desktop_online && input_targets.selectableAsCurrent(active_input);
  const bool online_changed = desktop_online != state.online;
  desktop_online = state.online;
  const bool targets_changed = input_targets.update(state.input_targets);
  setControlsEnabled(state.ready);

  const lv_color_t status_color = color(!state.ready ? 0xF59E0B : state.online ? 0x70FF00 : 0xEF4444);
  if (lv_obj_get_style_bg_color(status_dot, 0).full != status_color.full) {
    lv_obj_set_style_bg_color(status_dot, status_color, 0);
  }

  if (brightness_needs_reconcile) {
    lv_slider_set_value(
        brightness_slider, state.brightness, LV_ANIM_OFF);
    lv_label_set_text_fmt(brightness_value, "%d%%", state.brightness);
    updateBrightnessSegments(state.brightness, !music_view_active);
  }
  if (volume_needs_reconcile) {
    updateVolumeVisual(state.volume);
  }
  if (mute_needs_reconcile) {
    local_muted = state.muted;
    updateMuteVisual();
  }
  if (input_needs_reconcile) {
    active_input = static_cast<uint16_t>(reported_input);
  }
  const bool pending_cleared = !state.input_pending && pending_input >= 0;
  if (pending_cleared) {
    pending_input = -1;
    const char *notice = inputNotice(state.input_rejection);
    if (notice && !input_notice) showInputNotice(notice);
  }
  for (int index = 0; index < kInternalInput; ++index) {
    const InputGlyph glyph = inputGlyph(state.input_icons[index]);
    if (lv_img_get_src(input_icons[index]) != glyph.image) {
      lv_img_set_src(input_icons[index], glyph.image);
      lv_obj_set_pos(input_icons[index], glyph.x, glyph.y);
    }
  }
  if (targets_changed || online_changed || input_needs_reconcile || pending_cleared) updateInputButtons(state.input_pending);
  // Follow changes in the confirmed selection only. An ACK uses the request's
  // existing flag so swiping while waiting for it does not move the row back.
  if (!state.input_pending && !pending_cleared && reported_input >= 0 &&
      (input_needs_reconcile || !was_selected) && desktop_online &&
      input_targets.selectableAsCurrent(active_input)) reveal_input_due = true;
  if (reveal_input_due && can_reveal_input) {
    reveal_input_due = false;
    revealCurrentInput();
  }

  if (update_artwork) {
    artwork_clear_due = 0;
    shown_artwork_revision = state.music_artwork_revision;
    const bool show_artwork = state.music_has_artwork && music_cover_pixels;
    const bool crossfade = show_artwork && music_view_active && state.music_available && artwork_to;
    lv_anim_del(music_cover, artworkMotion);
    if (show_artwork) {
      if (artwork_to) {
        if (artwork_visible) memcpy(artwork_from, music_cover_pixels, kMusicCoverBytes);
        else {
          memset(artwork_from, 0, kMusicCoverBytes);
          memset(music_cover_pixels, 0, kMusicCoverBytes);
        }
      }
      copyMusicArtwork(artwork_to ? reinterpret_cast<uint8_t *>(artwork_to) : music_cover_pixels,
                       kMusicCoverBytes);
      lv_img_cache_invalidate_src(&music_cover_descriptor);
    }
    artwork_visible = show_artwork;
    accent_from = current_accent;
    accent_to = color(state.music_artwork_accent);
    if (crossfade) Motion::animate(music_cover, artworkMotion, 0, 255, 320);
    else artworkMotion(nullptr, 255);
    for (auto *cover : {music_cover, immersive_cover}) {
      if (show_artwork) lv_obj_clear_flag(cover, LV_OBJ_FLAG_HIDDEN);
      else lv_obj_add_flag(cover, LV_OBJ_FLAG_HIDDEN);
      lv_obj_invalidate(cover);
    }
    for (auto *placeholder : {music_cover_placeholder, immersive_cover_placeholder}) {
      if (show_artwork) lv_obj_add_flag(placeholder, LV_OBJ_FLAG_HIDDEN);
      else lv_obj_clear_flag(placeholder, LV_OBJ_FLAG_HIDDEN);
    }
    const lv_color_t accent = color(state.music_artwork_accent);

    lv_obj_set_style_bg_color(music_volume_slider, accent, LV_PART_INDICATOR);
    lv_obj_set_style_border_color(music_volume_slider, accent, LV_PART_KNOB);
    lv_obj_set_style_shadow_color(music_volume_slider, accent, LV_PART_KNOB);
    lv_obj_set_style_img_recolor(music_volume_icon, accent, 0);
    lv_obj_set_style_border_color(music_volume_panel, lv_color_mix(accent, color(0x242428), 35), 0);
    for (auto *cover : {music_cover, immersive_cover}) {
      lv_obj_t *frame = lv_obj_get_parent(cover);
      lv_obj_set_style_shadow_color(frame, accent, 0);
      lv_obj_set_style_shadow_width(frame, show_artwork ? 16 : 0, 0);
      lv_obj_set_style_shadow_opa(frame, show_artwork ? LV_OPA_30 : LV_OPA_TRANSP, 0);
    }
  }
  updateMusicEmptyView(state);
  for (int i = 0; i < 4; ++i) {
    setMusicLabel(music_immersive_extra[i], state.music_available ? state.music_lyric_extra[i] : "");
  }
  setMusicLabel(immersive_title, state.music_available ? state.music_title : "暂无音乐");
  const bool title_changed = setMusicLabel(music_title,
                state.music_available ? state.music_title : "暂无音乐");
  if (title_changed && music_view_active && state.music_available)
    Motion::reveal(lv_obj_has_flag(music_immersive_view, LV_OBJ_FLAG_HIDDEN) ? music_title : immersive_title);
  setMusicLabel(music_artist,
                state.music_available ? state.music_artist
                                      : "打开播放器后自动同步");
  setMusicLabel(music_lyric_previous,
                state.music_available ? state.music_lyric_previous : "");
  const bool regular_lyric_changed = setMusicLabel(music_lyric_current,
                state.music_available && state.music_lyric_current[0]
                    ? state.music_lyric_current
                    : (state.music_available ? "暂无同步歌词" : "等待歌词"));
  setMusicLabel(music_lyric_next,
                state.music_available ? state.music_lyric_next : "");
  setMusicLabel(music_immersive_previous,
                state.music_available ? state.music_lyric_previous : "");
  const bool immersive_lyric_changed = setMusicLabel(music_immersive_current,
                state.music_available && state.music_lyric_current[0]
                    ? state.music_lyric_current
                    : (state.music_available ? "暂无同步歌词" : "等待歌词"));
  setMusicLabel(music_immersive_next,
                state.music_available ? state.music_lyric_next : "");
  if (music_view_active && state.music_available && (regular_lyric_changed || immersive_lyric_changed)) {
    revealLyrics();
  }
  setMusicLabel(music_play_label,
                state.music_playing ? LV_SYMBOL_PAUSE
                                    : LV_SYMBOL_PLAY);
  setMusicLabel(music_mode_label, musicModeButtonText(state.music_mode));
  char elapsed_text[16];
  char duration_text[16];
  formatMusicTime(state.music_position_ms, elapsed_text,
                  sizeof(elapsed_text));
  formatMusicTime(state.music_duration_ms, duration_text,
                  sizeof(duration_text));
  if (!music_seeking) setMusicLabel(music_elapsed_label, elapsed_text);
  setMusicLabel(music_duration_label, duration_text);
  if (music_progress_bar && !music_seeking) {
    if (state.music_can_seek && state.music_duration_ms > 0) lv_obj_clear_state(music_progress_bar, LV_STATE_DISABLED);
    else lv_obj_add_state(music_progress_bar, LV_STATE_DISABLED);
    const uint64_t scaled_progress = state.music_duration_ms > 0
        ? static_cast<uint64_t>(state.music_position_ms) * 1000 /
              state.music_duration_ms
        : 0;
    const uint32_t progress = static_cast<uint32_t>(
        scaled_progress > 1000 ? 1000 : scaled_progress);
    lv_slider_set_value(music_progress_bar, static_cast<int32_t>(progress),
                     LV_ANIM_OFF);
  }
  for (lv_obj_t *button : music_buttons) {
    const bool visible = !lv_obj_has_flag(button, LV_OBJ_FLAG_HIDDEN);
    if (visible == state.music_available) continue;
    if (state.music_available) lv_obj_clear_flag(button, LV_OBJ_FLAG_HIDDEN);
    else lv_obj_add_flag(button, LV_OBJ_FLAG_HIDDEN);
  }

  const char *message = input_notice ? input_notice :
      state.input_pending ? pendingInputMessage() : localizedMessage(state.message);
  if (footer_text && strcmp(lv_label_get_text(footer_text), message)) {
    lv_obj_set_style_text_color(footer_text, color(state.input_pending && !input_notice ? 0xFFC166 : 0xFF6B6B), 0);
    lv_label_set_text(footer_text, message);
    lv_obj_align(footer_text, LV_ALIGN_TOP_RIGHT, -16, 141);
  }
}

bool takeFullRedrawRequest() {
  if (UsageView::active() || ComputerView::active() || PowerView::active() || post_interaction_redraw_due == 0 ||
      brightness_dragging || volume_dragging ||
      static_cast<int32_t>(millis() - post_interaction_redraw_due) < 0) {
    return false;
  }
  post_interaction_redraw_due = 0;
  return true;
}

void noteInteraction() {
  last_interaction_at = millis();
  if (wallpaper_open_pending) {
    wallpaper_open_pending = false;
    lv_obj_add_flag(wallpaper_hint, LV_OBJ_FLAG_HIDDEN);
  }
  if (touch_sleep_wake_until) touch_sleep_wake_until=millis()+30000;
}

void wakeScreenTemporarily() { touch_sleep_wake_until=millis()+30000; applyTouchSleep(false); noteInteraction(); }

bool screenSleeping() {
  return touch_sleep_applied;
}

void setWallpaperIdleMinutes(uint16_t minutes) {
  if (!validWallpaperIdleMinutes(minutes) ||
      wallpaper_idle_minutes == minutes) return;
  wallpaper_idle_minutes = minutes;
  saveWallpaperIdleMinutes(minutes);
  Serial.printf("WALLPAPER_IDLE_MINUTES=%u\n", minutes);
}

}  // namespace DisplayControl
