#include "features/wallpaper/album_view.h"
#include "features/display_control/navigation.h"
#include "ui/album_controls.h"

namespace Wallpaper::AlbumView {
namespace {
using namespace AlbumControls;
namespace Navigation = DisplayControl::Navigation;

struct Card {
  lv_obj_t *button, *frame, *image, *number, *selected, *video, *missing;
};
Card cards[2];
lv_obj_t *panel, *content, *empty, *total, *prev, *next, *counter, *pin, *pinText, *padlock, *shackle;
AlbumPage page;
void (*onChoice)();
uint32_t noticeAt;
bool notice;

void updateCounter() {
  notice = false;
  lv_obj_set_style_text_color(counter, lv_color_hex(secondary), 0);
  if (page.count <= 2) lv_label_set_text(counter, "轻点图片播放");
  else lv_label_set_text_fmt(counter, "%d  /  %d", page.first / 2 + 1, (page.count + 1) / 2);
}

void warn(const char *reason) {
  notice = true;
  noticeAt = lv_tick_get();
  lv_obj_set_style_text_color(counter, lv_color_hex(ink), 0);
  lv_label_set_text(counter, reason);
}

void turn(int step) {
  int first = page.first + step * 2;
  if (first < 0 || first >= page.count) return;
  if (!show(lv_obj_get_parent(panel), first / 2)) warn("暂时无法翻页，请稍后重试");
}

void swipe(lv_event_t *) {
  auto *input = lv_indev_get_act();
  if (!input || start.x < 24 || !moved) return;
  lv_point_t end;
  lv_indev_get_point(input, &end);
  int dx = end.x - start.x, dy = end.y - start.y;
  if (LV_ABS(dx) >= 48 && LV_ABS(dx) * 2 > LV_ABS(dy) * 3) turn(dx < 0 ? 1 : -1);
}

void choose(lv_event_t *event) {
  auto *obj = lv_event_get_target(event);
  if (obj == pin) {
    if (!toggleAlbumPin()) { warn("未能更改锁定，请重试"); return; }
  } else {
    const auto &tile = page.tiles[obj == cards[0].button ? 0 : 1];
    if (!tile.preview.data) return;
    if (!chooseAlbumTile(tile.hash)) { warn("未能播放，请重试"); return; }
  }
  // Both storage operations dismiss the picker. The TF shortcut also needs
  // to open playback, whereas the long-press path is already in the player.
  if (onChoice) onChoice();
}

void buildCard(Card &card, int slot) {
  card.button = button(content, 24 + slot * 222, 82, 210, 248, choose);
  lv_obj_add_event_cb(card.button, swipe, LV_EVENT_RELEASED, nullptr);
  card.frame = box(card.button, 3, 3, 204, 204, 13);
  lv_obj_set_style_clip_corner(card.frame, true, 0);
  lv_obj_set_style_outline_pad(card.frame, 2, 0);
  lv_obj_set_style_outline_color(card.frame, lv_color_hex(accent), 0);
  card.image = lv_img_create(card.frame);
  lv_obj_clear_flag(card.image, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
  card.missing = label(card.frame, "预览不可用", &azoria_font_zh_16, secondary);
  lv_obj_center(card.missing);
  card.video = label(card.button, LV_SYMBOL_PLAY, &lv_font_montserrat_16, secondary);
  lv_obj_align(card.video, LV_ALIGN_LEFT_MID, 54, 105);
  card.number = label(card.button, "", &lv_font_montserrat_18, ink);
  lv_obj_align(card.number, LV_ALIGN_LEFT_MID, 7, 105);
  card.selected = label(card.button, "当前", &azoria_font_zh_16, accent);
  lv_obj_align(card.selected, LV_ALIGN_RIGHT_MID, -7, 105);
}

void build(lv_obj_t *parent) {
  panel = screen(parent);
  clickable(panel);
  lv_obj_add_event_cb(panel, swipe, LV_EVENT_RELEASED, nullptr);
  header(panel, "动态相册", Navigation::back);
  empty = box(panel, 0, 0, 480, 480);
  content = box(panel, 0, 0, 480, 480);
  total = label(content, "", &azoria_font_zh_16, secondary);
  lv_obj_align(total, LV_ALIGN_RIGHT_MID, -26, -197);
  for (int i = 0; i < 2; ++i) buildCard(cards[i], i);
  prev = arrow(content, 24, 328, 80, true, [](lv_event_t *) { turn(-1); });
  next = arrow(content, 376, 328, 80, false, [](lv_event_t *) { turn(1); });
  counter = label(content, "", &azoria_font_zh_16, secondary);
  lv_obj_align(counter, LV_ALIGN_CENTER, 0, 115);
  line(content, 27, 388, 426);
  pin = button(content, 24, 395, 432, 65, choose);
  pinText = label(pin, "", &azoria_font_zh_16, ink);
  lv_obj_align(pinText, LV_ALIGN_CENTER, 17, 0);
  padlock = box(pin, 0, 0, 28, 26);
  shackle = box(padlock, 5, 1, 14, 18, 7);
  auto *body = box(padlock, 2, 10, 20, 15, 4);
  for (auto *part : {shackle, body}) {
    lv_obj_set_style_border_width(part, 2, 0);
    lv_obj_set_style_border_color(part, lv_color_hex(ink), 0);
  }
  lv_obj_set_style_bg_color(body, lv_color_black(), 0);
  lv_obj_set_style_bg_opa(body, LV_OPA_COVER, 0);
}

void populateCard(Card &card, int slot) {
  const auto &tile = page.tiles[slot];
  bool valid = tile.preview.data && tile.preview.header.w;
  hideIf(card.button, page.first + slot >= page.count);
  if (page.first + slot >= page.count) return;
  lv_obj_set_x(card.button, page.count - page.first == 1 ? 135 : 24 + slot * 222);
  lv_obj_set_style_outline_width(card.frame, tile.selected && valid ? 2 : 0, 0);
  hideIf(card.image, !valid);
  hideIf(card.missing, valid);
  hideIf(card.video, !valid || !tile.animated);
  hideIf(card.selected, !tile.selected);
  if (valid) {
    lv_img_set_src(card.image, &tile.preview);
    int side = tile.preview.header.w;
    lv_img_set_zoom(card.image, (206 * 256 + side - 1) / side);
    lv_obj_center(card.image);
  }
  lv_label_set_text_fmt(card.number, "%02d", page.first + slot + 1);
}
}  // namespace

bool visible() { return panel && !lv_obj_has_flag(panel, LV_OBJ_FLAG_HIDDEN); }

bool show(lv_obj_t *parent, int requested, void (*chosen)()) {
  AlbumPage loaded;
  if (!readAlbumPage(requested, loaded)) return false;
  bool opening = !visible();
  if (!panel) build(parent);
  if (lv_obj_get_parent(panel) != parent) lv_obj_set_parent(panel, parent);
  for (auto &tile : page.tiles) lv_img_cache_invalidate_src(&tile.preview);
  page = std::move(loaded);
  if (!page.count) {
    lv_obj_clean(empty);
    if (page.syncing) message(empty, LV_SYMBOL_REFRESH, "正在同步壁纸", "同步完成后会自动显示");
    else message(empty, LV_SYMBOL_IMAGE, "暂无离线壁纸", "请插入 TF 卡并从桌面端同步壁纸");
  }
  hideIf(content, !page.count);
  hideIf(empty, page.count);
  if (page.count) {
    lv_label_set_text_fmt(total, "共 %d 张", page.count);
    for (int i = 0; i < 2; ++i) populateCard(cards[i], i);
    lv_label_set_text_fmt(pinText, page.pinned ? "解除锁定  %02d" : "锁定当前壁纸  %02d", page.current + 1);
    lv_obj_set_x(shackle, page.pinned ? 13 : 5);
    lv_obj_align(padlock, LV_ALIGN_CENTER, page.pinned ? -63 : -79, 0);
    updateCounter();
    hideIf(prev, page.count <= 2);
    hideIf(next, page.count <= 2);
    enable(prev, page.first > 0);
    enable(next, page.first + 2 < page.count);
  }
  hideIf(panel, false);
  lv_obj_move_foreground(panel);
  if (opening) {
    onChoice = chosen;
    Navigation::enter(panel, resumeAlbumPlayback, nullptr, true);
  }
  Serial.printf("WALLPAPER_ALBUM,picker=1,first=%d,count=%d,pinned=%d\n", page.first, page.count, page.pinned);
  return true;
}

void refresh() {
  if (!visible()) return;
  if (notice && lv_tick_elaps(noticeAt) >= 2000) updateCounter();
  if (Navigation::down || Navigation::offset || !albumChanged()) return;
  show(lv_obj_get_parent(panel), page.count ? page.first / 2 : -1);
}

void hide() {
  if (!panel) return;
  Navigation::remove(panel);
  hideIf(panel, true);
}
}  // namespace Wallpaper::AlbumView
