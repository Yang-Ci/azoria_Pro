#include "features/touch_extras/view.h"
#include "features/touch_extras/store.h"
#include "features/display_control/navigation.h"
#include "features/wallpaper/album_view.h"
#include "features/wallpaper/wallpaper.h"
#include "ui/album_controls.h"
#include <esp_heap_caps.h>

namespace TouchExtras {
namespace {
using namespace AlbumControls;
namespace Navigation = DisplayControl::Navigation;
enum class Page { Shelf, Memories, Pet };
Page page;
lv_obj_t *shelf, *details, *panel, *art, *status, *shelfHint, *saved;
lv_img_dsc_t graphic{};
uint16_t *bitmap;
const uint8_t *poses;
int current_card, last_pose = -1, savedCount;
uint32_t awake_at, checked_at, hint_at;
String displayed_revision;
Wallpaper::AlbumTile cover;
lv_obj_t *coverImage, *coverFallback;
uint32_t coverRevision;
int coverCount;

void draw(Page target);

void showCount() {
  if (coverCount) lv_label_set_text_fmt(shelfHint, "%d 张壁纸", coverCount);
  else lv_label_set_text(shelfHint, "暂无离线壁纸");
}

void updateCover() {
  if (!Wallpaper::readAlbumCover(cover, coverCount, coverRevision)) return;
  lv_img_cache_invalidate_src(&cover.preview);
  const int side = cover.preview.header.w;
  bool valid = cover.preview.data && side;
  hideIf(coverImage, !valid);
  hideIf(coverFallback, valid);
  if (valid) {
    lv_img_set_src(coverImage, &cover.preview);
    lv_img_set_zoom(coverImage, (166*256 + side-1) / side);
    lv_obj_center(coverImage);
    lv_obj_invalidate(coverImage);
  }
  if (!hint_at) showCount();
}

// Match the small monochrome source icons on Home without loading the TF pet.
void catIcon(lv_event_t *event) {
  constexpr uint16_t mask[] = {0x402,0x606,0x7FE,0x7FE,0xFFF,0xDBB,0xDBB,0xFFF,0x7FE,0x3FC};
  lv_area_t pos;
  lv_obj_get_coords(lv_event_get_target(event), &pos);
  lv_draw_rect_dsc_t style;
  lv_draw_rect_dsc_init(&style);
  style.bg_color = lv_color_hex(accent);
  auto *ctx = lv_event_get_draw_ctx(event);
  for (int row = 0; row < 10; ++row) {
    for (int x = 0; x < 12; ++x) {
      if (!(mask[row] & (1 << x))) continue;
      int left = pos.x1 + x*3, y = pos.y1 + row*3;
      lv_area_t pixel;
      lv_area_set(&pixel, left, y, left+2, y+2);
      lv_draw_rect(ctx, &style, &pixel);
    }
  }
}

void back() {
  hideIf(panel, true);
  if (page != Page::Shelf) {
    panel = shelf;
    page = Page::Shelf;
  }
}

void showHint(const char *hint) {
  lv_label_set_text(shelfHint, hint);
  hint_at = millis();
}

void playSelection() {
  if (Wallpaper::show() == Wallpaper::OpenResult::Opened) hideIf(shelf, true);
  else showHint("暂时无法播放，请重试");
}

lv_obj_t *entry(int y, int h, const char *title, const char *hint, int x, lv_event_cb_t click) {
  auto *row = button(shelf, 24, y, 432, h, click);
  lv_obj_align(label(row, title, &azoria_font_zh_28, ink), LV_ALIGN_LEFT_MID, x, -13);
  lv_obj_align(label(row, hint, &azoria_font_zh_16, secondary), LV_ALIGN_LEFT_MID, x, 21);
  lv_obj_align(label(row, LV_SYMBOL_RIGHT, &lv_font_montserrat_18, secondary), LV_ALIGN_RIGHT_MID, -8, 0);
  return row;
}

void drawShelf() {
  lv_obj_align(label(shelf, "TF 卡已连接", &azoria_font_zh_16, secondary), LV_ALIGN_RIGHT_MID, -28, -197);
  auto *album = entry(76, 186, "动态相册", "正在读取壁纸", 190, [](lv_event_t *) {
    if (!Wallpaper::AlbumView::show(lv_obj_get_parent(shelf), -1, playSelection))
      showHint("暂时无法读取，请重试");
  });
  shelfHint = lv_obj_get_child(album, 1);
  auto *frame = box(album, 4, 11, 164, 164, 14);
  lv_obj_set_style_clip_corner(frame, true, 0);
  coverFallback = label(frame, LV_SYMBOL_IMAGE, &lv_font_montserrat_48, secondary);
  lv_obj_center(coverFallback);
  coverImage = lv_img_create(frame);
  lv_obj_clear_flag(coverImage, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
  hideIf(coverImage, true);
  coverRevision = UINT32_MAX;
  coverCount = 0;
  updateCover();
  line(shelf, 28, 272, 424);
  auto *memories = entry(273, 91, "回忆相册", "", 77, [](lv_event_t *) {
    current_card = 0;
    draw(Page::Memories);
  });
  saved = lv_obj_get_child(memories, 1);
  savedCount = memoryCount();
  lv_label_set_text_fmt(saved, "信息岛收藏 %d 条", savedCount);
  lv_obj_align(label(memories, LV_SYMBOL_IMAGE, &lv_font_montserrat_36, accent), LV_ALIGN_LEFT_MID, 10, 0);
  line(shelf, 101, 364, 351);
  auto *pet = entry(365, 93, "像素宠物", "摸摸小猫", 77, [](lv_event_t *) {
    awake_at = millis();
    draw(Page::Pet);
  });
  lv_obj_add_event_cb(box(pet, 10, 31, 36, 30), catIcon, LV_EVENT_DRAW_MAIN, nullptr);
}

void drawImage(lv_obj_t *parent, int side, int zoom, int cx, int cy) {
  graphic.header.cf = LV_IMG_CF_TRUE_COLOR;
  graphic.header.w = graphic.header.h = side;
  graphic.data_size = side * side * 2;
  graphic.data = reinterpret_cast<uint8_t *>(bitmap);
  art = lv_img_create(parent);
  lv_obj_clear_flag(art, LV_OBJ_FLAG_CLICKABLE);
  lv_img_set_src(art, &graphic);
  lv_img_set_zoom(art, zoom);
  lv_img_set_antialias(art, page != Page::Pet);
  lv_obj_set_pos(art, cx-side/2, cy-side/2);
}

void drawMemories() {
  displayed_revision = memoryHash();
  const int total = memoryCount();
  if (!total) {
    message(panel, LV_SYMBOL_IMAGE, "还没有回忆", "在 YangCi 信息岛点「收藏」后同步到这里");
    return;
  }
  current_card = constrain(current_card, 0, total-1);
  MemoryCard card;
  if (!readMemory(current_card, card, bitmap)) {
    message(panel, LV_SYMBOL_WARNING, "读取收藏失败", "请检查 TF 卡后重试");
    return;
  }
  auto *tile = box(panel, 24, 92, 432, 292);
  if (card.cover) {
    auto *frame = box(tile, 4, 18, 112, 112, 12);
    lv_obj_set_style_clip_corner(frame, true, 0);
    drawImage(frame, kCoverSide, 365, 56, 56);
  }
  int x = card.cover ? 140 : 4;
  lv_obj_set_pos(label(tile, card.date.c_str(), &lv_font_montserrat_16, secondary), x, 26);
  auto *title = label(tile, card.title.c_str(), &azoria_font_zh_28, ink);
  lv_label_set_long_mode(title, LV_LABEL_LONG_DOT);
  lv_obj_set_size(title, 428-x, 76);
  lv_obj_set_pos(title, x, 57);
  line(tile, 4, 148, 424);
  auto *scroll = box(tile, 4, 165, 425, 112);
  lv_obj_add_flag(scroll, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
  lv_obj_set_scroll_dir(scroll, LV_DIR_VER);
  lv_obj_set_scrollbar_mode(scroll, LV_SCROLLBAR_MODE_AUTO);
  lv_obj_set_style_bg_color(scroll, lv_color_hex(secondary), LV_PART_SCROLLBAR);
  lv_obj_set_style_bg_opa(scroll, LV_OPA_COVER, LV_PART_SCROLLBAR);
  lv_obj_set_style_width(scroll, 3, LV_PART_SCROLLBAR);
  auto *body = label(scroll, card.detail.c_str(), &azoria_font_zh_16, ink);
  lv_obj_set_width(body, 414);
  lv_obj_set_style_text_line_space(body, 6, 0);
  enable(arrow(panel, 24, 402, 80, true, [](lv_event_t *) { --current_card; draw(Page::Memories); }), current_card > 0);
  enable(arrow(panel, 376, 402, 80, false, [](lv_event_t *) { ++current_card; draw(Page::Memories); }), current_card+1 < total);
  auto *count = label(panel, "", &lv_font_montserrat_18, secondary);
  lv_label_set_text_fmt(count, "%d / %d", current_card+1, total);
  lv_obj_align(count, LV_ALIGN_CENTER, 0, 189);
  Serial.printf("TOUCH_MEMORY,card=%d,total=%d,cover=%d\n", current_card, total, card.cover);
}

void drawPet() {
  poses = petFrames();
  if (!poses) {
    message(panel, LV_SYMBOL_WARNING, "宠物文件读取失败", "请检查 TF 卡后重试");
    return;
  }
  last_pose = -1;
  auto wake = [](lv_event_t *) { awake_at = millis(); };
  auto *tile = button(panel, 24, 92, 432, 292, wake);
  memset(bitmap, 0, kPetSide*kPetSide*sizeof(*bitmap));
  drawImage(tile, kPetSide, 9*256, 216, 111);
  status = label(tile, "", &azoria_font_zh_28, secondary);
  lv_obj_align(status, LV_ALIGN_CENTER, 0, 99);
  line(panel, 28, 388, 424);
  auto *pet = button(panel, 24, 396, 432, 60, wake);
  lv_obj_center(label(pet, "摸摸", &azoria_font_zh_28, ink));
}

void draw(Page target) {
  if (target != Page::Shelf && panel == shelf) {
    panel = details;
    hideIf(panel, false);
    lv_obj_move_foreground(panel);
    Navigation::enter(panel, back, nullptr, true);
  }
  page = target;
  lv_obj_clean(panel);
  lv_img_cache_invalidate_src(&graphic);
  art = status = nullptr;
  const char *heading = page == Page::Shelf ? "壁纸与收藏" : page == Page::Memories ? "回忆相册" : "像素宠物";
  header(panel, heading, Navigation::back);
  if (!available()) {
    message(panel, LV_SYMBOL_SD_CARD, "未检测到 TF 卡", "插入 TF 卡后请重启 Touch");
    return;
  }
  if (page == Page::Shelf) { drawShelf(); return; }
  if (!bitmap) bitmap = static_cast<uint16_t *>(heap_caps_malloc(kCoverSide*kCoverSide*2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  if (!bitmap) {
    message(panel, LV_SYMBOL_WARNING, "图像内存暂不可用", "请稍后重试");
    return;
  }
  if (page == Page::Memories) drawMemories();
  else drawPet();
}
}  // namespace

bool visible() { return panel && !lv_obj_has_flag(panel, LV_OBJ_FLAG_HIDDEN); }

void show(lv_obj_t *parent) {
  if (!shelf) {
    shelf = screen(parent);
    details = screen(parent);
  }
  Wallpaper::AlbumView::hide();
  hideIf(details, true);
  panel = shelf;
  hint_at = 0;
  hideIf(panel, false);
  lv_obj_move_foreground(panel);
  Navigation::enter(panel, back);
  draw(Page::Shelf);
  Serial.println("TOUCH_EXTRAS,opened=1");
}

void refresh(bool playing) {
  if (!visible()) return;
  if (Wallpaper::AlbumView::visible()) { Wallpaper::AlbumView::refresh(); return; }
  const uint32_t now = millis();
  if (page == Page::Shelf && hint_at && now-hint_at >= 2000) {
    showCount();
    hint_at = 0;
  }
  if (available() && now-checked_at >= 1000 && !Navigation::down && !Navigation::offset) {
    checked_at = now;
    if (page == Page::Memories && displayed_revision != memoryHash()) draw(Page::Memories);
    if (page == Page::Shelf) {
      updateCover();
      const int count = memoryCount();
      if (savedCount != count) {
        savedCount = count;
        lv_label_set_text_fmt(saved, "信息岛收藏 %d 条", savedCount);
      }
    }
  }
  if (page != Page::Pet || !status || !poses) return;
  const int mode = playing ? 2 : (now-awake_at >= 20000 ? 1 : 0);
  const int pose = mode*2 + (now / (mode == 2 ? 250 : mode == 1 ? 900 : 520))%2;
  if (pose == last_pose) return;
  for (int i = 0; i < kPetSide*kPetSide; ++i) {
    uint8_t index = poses[pose*kPetSide*kPetSide+i];
    bitmap[i] = petPalette[index];
  }
  if (last_pose < 0 || last_pose/2 != mode) {
    lv_label_set_text(status, mode == 2 ? "听歌中" : mode == 1 ? "打盹中" : "醒着呢");
    Serial.printf("TOUCH_PET,mode=%d,source=tf\n", mode);
  }
  last_pose = pose;
  lv_img_cache_invalidate_src(&graphic);
  lv_obj_invalidate(art);
}
}  // namespace TouchExtras
