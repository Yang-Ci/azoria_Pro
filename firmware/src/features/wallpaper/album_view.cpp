#include "features/wallpaper/album_view.h"
#include "ui/album_controls.h"
#include "features/display_control/navigation.h"

namespace Wallpaper::AlbumView {
namespace {
lv_obj_t *panel, *counter, *pin_label, *back, *forward;
lv_obj_t *cards[2], *covers[2], *captions[2];
AlbumPage page;
using namespace AlbumControls;

lv_obj_t *box(lv_obj_t *parent, int x, int y, int w, int h) {
  lv_obj_t *obj = lv_obj_create(parent);
  lv_obj_remove_style_all(obj);
  lv_obj_clear_flag(obj, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_GESTURE_BUBBLE);
  lv_obj_set_pos(obj, x, y);
  lv_obj_set_size(obj, w, h);
  return obj;
}

lv_obj_t *label(lv_obj_t *parent, const char *text, const lv_font_t *font, uint32_t color) {
  lv_obj_t *obj = lv_label_create(parent);
  lv_obj_set_style_text_font(obj, font, 0);
  lv_obj_set_style_text_color(obj, lv_color_hex(color), 0);
  lv_label_set_text(obj, text);
  return obj;
}

void turnPage(lv_event_t *event) {
  const int step = lv_event_get_target(event) == back ? -1 : 1;
  show(lv_obj_get_parent(panel), page.first / 2 + step);
}

void build(lv_obj_t *parent) {
  panel = box(parent, 0, 0, 480, 480);
  lv_obj_set_style_bg_color(panel, lv_color_hex(background), 0);
  lv_obj_set_style_bg_opa(panel, LV_OPA_COVER, 0);
  lv_obj_set_pos(label(panel, "动态相册", &azoria_font_zh_28, ink), 24, 24);
  button(panel, LV_SYMBOL_LEFT, 365, 16, 92, 50, DisplayControl::Navigation::back, &lv_font_montserrat_18);
  for (int i = 0; i < 2; ++i) {
    cards[i] = box(panel, 20 + i * 226, 96, 214, 220);
    lv_obj_set_style_opa(cards[i], LV_OPA_60, LV_STATE_PRESSED);
    covers[i] = lv_img_create(cards[i]);
    lv_obj_clear_flag(covers[i], LV_OBJ_FLAG_CLICKABLE);
    captions[i] = label(cards[i], "", &azoria_font_zh_16, ink);
    lv_obj_set_pos(captions[i], 14, 185);
    lv_obj_add_event_cb(cards[i], [](lv_event_t *e) {
      const int slot = lv_event_get_target(e) == cards[0] ? 0 : 1;
      chooseAlbumTile(page.tiles[slot].hash);
    }, LV_EVENT_CLICKED, nullptr);
  }
  back = button(panel, "上一页", 20, 332, 74, 50, turnPage);
  forward = button(panel, "下一页", 386, 332, 74, 50, turnPage);
  counter = label(panel, "", &lv_font_montserrat_18, secondary);
  lv_obj_t *pin = button(panel, "", 20, 402, 440, 56, [](lv_event_t *) { toggleAlbumPin(); });
  pin_label = lv_obj_get_child(pin, 0);
  lv_obj_set_style_text_color(pin_label, lv_color_hex(accent), 0);
}
}  // namespace

bool visible() { return panel && !lv_obj_has_flag(panel, LV_OBJ_FLAG_HIDDEN); }

bool show(lv_obj_t *parent, int requested) {
  AlbumPage next;
  if (!readAlbumPage(requested, next)) return false;
  const bool opening = !visible();
  if (!panel) build(parent);
  for (auto &tile : page.tiles) lv_img_cache_invalidate_src(&tile.preview);
  page = std::move(next);
  for (int i = 0; i < 2; ++i) {
    const auto &tile = page.tiles[i];
    if (tile.hash.isEmpty()) { lv_obj_add_flag(cards[i], LV_OBJ_FLAG_HIDDEN); continue; }
    lv_obj_clear_flag(cards[i], LV_OBJ_FLAG_HIDDEN);
    if (tile.preview.data) {
      lv_img_set_src(covers[i], &tile.preview);
      const int side = tile.preview.header.w;
      lv_img_set_zoom(covers[i], 172 * 256 / side);
      lv_obj_set_pos(covers[i], (214 - side) / 2, (184 - side) / 2);
      lv_obj_clear_flag(covers[i], LV_OBJ_FLAG_HIDDEN);
    } else lv_obj_add_flag(covers[i], LV_OBJ_FLAG_HIDDEN);
    lv_label_set_text_fmt(captions[i], tile.selected ? "%02d   当前" : "%02d", page.first + i + 1);
    lv_obj_set_style_text_color(captions[i], lv_color_hex(tile.selected ? accent : ink), 0);
  }
  lv_label_set_text(pin_label, page.pinned ? "解除锁定" : "锁定当前壁纸");
  lv_obj_center(pin_label);
  lv_label_set_text_fmt(counter, "%d / %d", page.first / 2 + 1, (page.count + 1) / 2);
  lv_obj_align(counter, LV_ALIGN_TOP_MID, 0, 347);
  if (page.count <= 2) lv_obj_add_flag(counter, LV_OBJ_FLAG_HIDDEN);
  else lv_obj_clear_flag(counter, LV_OBJ_FLAG_HIDDEN);
  if (page.first == 0) lv_obj_add_flag(back, LV_OBJ_FLAG_HIDDEN);
  else lv_obj_clear_flag(back, LV_OBJ_FLAG_HIDDEN);
  if (page.first + 2 >= page.count) lv_obj_add_flag(forward, LV_OBJ_FLAG_HIDDEN);
  else lv_obj_clear_flag(forward, LV_OBJ_FLAG_HIDDEN);
  lv_obj_clear_flag(panel, LV_OBJ_FLAG_HIDDEN);
  lv_obj_move_foreground(panel);
  if (opening) DisplayControl::Navigation::enter(panel, resumeAlbumPlayback, nullptr, true);
  Serial.printf("WALLPAPER_ALBUM,picker=1,first=%d,count=%d,pinned=%d\n", page.first, page.count, page.pinned);
  return true;
}
void hide() {
  if (!panel) return;
  DisplayControl::Navigation::remove(panel);
  lv_obj_add_flag(panel, LV_OBJ_FLAG_HIDDEN);
}
}  // namespace Wallpaper::AlbumView
