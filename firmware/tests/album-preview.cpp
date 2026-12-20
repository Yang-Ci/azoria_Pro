// Headless driver and storage fixtures for scripts/preview_album.py.
#include <Arduino.h>
#include <cmath>
#include "features/display_control/navigation.h"
#include "features/touch_extras/store.h"
#include "features/touch_extras/view.h"
#include "features/wallpaper/album_view.h"
#include "features/wallpaper/wallpaper.h"

namespace Nav = DisplayControl::Navigation;
namespace Album = Wallpaper::AlbumView;
uint32_t millis() { return 100000 + lv_tick_get(); }

namespace {
constexpr int side = 480;
lv_color_t pixels[side * side], lines[side * 16];
lv_point_t point{}, start{};
bool down, playing;
uint32_t touched;

#define CHECK(test) do { if (!(test)) { \
  fprintf(stderr, "Failed at line %d: %s\n", __LINE__, #test); \
  exit(1); \
} } while (0)

void flush(lv_disp_drv_t *display, const lv_area_t *area, lv_color_t *data) {
  int width = lv_area_get_width(area);
  for (int y = area->y1; y <= area->y2; ++y) {
    memcpy(pixels + y * side + area->x1, data, width * sizeof(*data));
    data += width;
  }
  lv_disp_flush_ready(display);
}
void pointer(lv_indev_drv_t *, lv_indev_data_t *data) {
  data->state = down ? LV_INDEV_STATE_PR : LV_INDEV_STATE_REL;
  data->point = point;
  Nav::contact(*data, start, millis() - touched);
}
void advance(int ms) {
  for (; ms > 0; ms -= 10) {
    lv_tick_inc(10);
    if (Wallpaper::active()) Album::refresh();
    TouchExtras::refresh(playing);
    lv_timer_handler();
  }
}
void press(lv_coord_t x, lv_coord_t y) {
  start = point = {x, y};
  touched = millis();
  down = true;
  advance(70);
}
void release() {
  down = false;
  advance(180);
}
void contact(lv_coord_t x, lv_coord_t y, int dx, int dy = 0, bool reverse = false) {
  press(x, y);
  if (dx || dy) {
    for (int step = 1; step <= 5; ++step) {
      point.x = x + step * dx / 5;
      point.y = y + step * dy / 5;
      advance(40);
    }
    if (reverse) {
      point = start;
      advance(70);
    }
  }
  release();
}
void tap(lv_coord_t x, lv_coord_t y) { contact(x, y, 0); }
bool contains(lv_obj_t *object, const char *text) {
  if (!object || lv_obj_has_flag(object, LV_OBJ_FLAG_HIDDEN)) return false;
  if (lv_obj_check_type(object, &lv_label_class) && strstr(lv_label_get_text(object), text)) return true;
  for (uint32_t i = 0; i < lv_obj_get_child_cnt(object); ++i)
    if (contains(lv_obj_get_child(object, i), text)) return true;
  return false;
}
bool hasLabel(const char *text) { return contains(Nav::currentView(), text); }
void capture(const char *name) {
  advance(200);
  lv_refr_now(nullptr);
  CHECK(Nav::currentView() && lv_obj_is_visible(Nav::currentView()));
  FILE *file = fopen((std::string(name) + ".ppm").c_str(), "wb");
  CHECK(file);
  fprintf(file, "P6\n480 480\n255\n");
  for (auto pixel : pixels) {
    const uint16_t v = pixel.full;
    const uint8_t rgb[] = {uint8_t((v >> 11) * 255 / 31), uint8_t(((v >> 5) & 63) * 255 / 63),
                           uint8_t((v & 31) * 255 / 31)};
    fwrite(rgb, 1, 3, file);
  }
  CHECK(fclose(file) == 0);
}

bool card = true, pinned, missing, paused, busy, changed, failPlayback;
int total = 5, current = 1, lastPage, memories = 2, lastMemory = -1;
lv_obj_t *playback;

// Deterministic RGB565 thumbnails, generated locally in the same format as a TF card.
void landscape(uint16_t *dst, int size, int variant) {
  static constexpr uint32_t colors[][4] = {
    {0x5152A0, 0xFF9275, 0xFFEDAB, 0x1A1D42},
    {0x2A91AF, 0xAAE4C8, 0xFFF7DD, 0x15434D},
    {0x333163, 0xA694E9, 0xF3C8FF, 0x2A1842},
    {0xFA8059, 0xFFCF8C, 0xFFFBB7, 0x684039},
    {0x175283, 0x9AF1EE, 0xE3FFFF, 0x0A2D55},
  };
  const auto &palette = colors[variant % 5];
  for (int row = 0; row < size; ++row) {
    for (int col = 0; col < size; ++col) {
      const double x = double(col) / size, y = double(row) / size;
      const double dx = x - (variant % 2 ? .33 : .68), dy = y - .35;
      auto color = lv_color_mix(lv_color_hex(palette[1]), lv_color_hex(palette[0]), int(255 * y));
      if (dx*dx + dy*dy < .017) color = lv_color_hex(palette[2]);
      for (int i = 0; i < 3; ++i) {
        if (y > .53 + i*.145 + .08*sin(5*x + variant + i*1.9) + .04*sin(12*x + i*2)) {
          color = lv_color_mix(lv_color_hex(palette[3]), lv_color_hex(palette[0]), 80 + i*86);
        }
      }
      *dst++ = color.full;
    }
  }
}
}  // namespace

namespace TouchExtras {
#include "pet.inc"
bool available() { return card; }
String memoryHash() { return std::to_string(memories); }
int memoryCount() { return memories; }
bool readMemory(int index, MemoryCard &result, uint16_t *cover) {
  CHECK(index >= 0 && index < memories);
  lastMemory = index;
  result.date = index ? "2026-06-19 09:20" : "2026-06-20 18:30";
  result.title = index ? "周末的第一杯咖啡" : "夏日的晚风";
  result.detail = index ? "窗外下了一夜的雨，早上推开窗，空气里都是树叶的味道。"
                        : "傍晚沿着湖边散步，看见远山和橘色的天空，耳机里正好放到最喜欢的那首歌。";
  if (memories == 1) {
    result.title = "旅行手记，山顶的那束光，穿过薄雾，映在湖面上，久久不散";
    result.detail = "";
    for (int line = 1; line <= 8; ++line)
      result.detail += std::to_string(line) + "  清晨沿着山路，等第一束光落在水面上。\n";
  }
  result.cover = !index;
  if (result.cover) landscape(cover, kCoverSide, 0);
  return true;
}
const uint8_t *petFrames() {
  static uint8_t frames[6*kPetSide*kPetSide];
  auto *out = frames;
  for (int pose = 0; pose < 6; ++pose)
    for (int y = 0; y < kPetSide; ++y)
      for (int x = 0; x < kPetSide; ++x) *out++ = petPixel(pose, x, y);
  return frames;
}
}  // namespace TouchExtras

namespace Wallpaper {
bool active() { return playback && !lv_obj_has_flag(playback, LV_OBJ_FLAG_HIDDEN); }
OpenResult show(OpenMode) {
  if (failPlayback) return OpenResult::Unavailable;
  if (!total) return OpenResult::Empty;
  if (!playback) {
    playback = lv_obj_create(lv_scr_act());
    lv_obj_remove_style_all(playback);
    lv_obj_set_size(playback, side, side);
    lv_obj_clear_flag(playback, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_GESTURE_BUBBLE);
  }
  lv_obj_clear_flag(playback, LV_OBJ_FLAG_HIDDEN);
  lv_obj_move_foreground(playback);
  Nav::enter(playback, hide);
  return OpenResult::Opened;
}
void hide() {
  if (!active()) return;
  Nav::remove(playback);
  AlbumView::hide();
  lv_obj_add_flag(playback, LV_OBJ_FLAG_HIDDEN);
}
bool albumChanged() { return !busy && changed; }
static void fillTile(AlbumTile &tile, int index, uint16_t *pixels, int size) {
  tile = {};
  tile.hash = std::to_string(index);
  tile.selected = current == index;
  tile.animated = index % 2;
  if (missing && index == 0) return;
  landscape(pixels, size, index);
  tile.preview.header.cf = LV_IMG_CF_TRUE_COLOR;
  tile.preview.header.w = tile.preview.header.h = size;
  tile.preview.data_size = size * size * 2;
  tile.preview.data = reinterpret_cast<uint8_t *>(pixels);
}
bool readAlbumCover(AlbumTile &cover, int &count, uint32_t &revision) {
  const uint32_t version = (uint32_t(total) << 16) | (uint32_t(current) << 1) | missing;
  if (!card || busy || revision == version) return false;
  static uint16_t coverPixels[240*240];
  revision = version;
  count = total;
  if (count) fillTile(cover, current, coverPixels, 240);
  else cover = {};
  return true;
}
bool readAlbumPage(int requested, AlbumPage &result) {
  if (busy) {
    if (!active() || Album::visible()) return false;
    changed = paused = result.syncing = true;
    return true;
  }
  changed = false;
  paused = active();
  if (!total) return true;
  lastPage = std::clamp(requested < 0 ? current / 2 : requested, 0, (total - 1) / 2);
  result.count = total;
  result.first = lastPage * 2;
  result.pinned = pinned;
  result.current = current;
  static uint16_t previews[2][240*240];
  for (int slot = 0; slot < 2 && slot + result.first < total; ++slot) {
    fillTile(result.tiles[slot], result.first + slot, previews[slot],
             slot ? 160 : result.first == 2 ? 120 : 240);
  }
  return true;
}
void resumeAlbumPlayback() {
  AlbumView::hide();
  paused = false;
}
bool chooseAlbumTile(const String &hash) {
  if (busy || changed) return false;
  current = std::stoi(hash);
  resumeAlbumPlayback();
  return true;
}
bool toggleAlbumPin() {
  if (busy || changed) return false;
  pinned = !pinned;
  resumeAlbumPlayback();
  return true;
}
}  // namespace Wallpaper

void testPlayer() {
  CHECK(Wallpaper::show() == Wallpaper::OpenResult::Opened);
  auto open = []() {
    CHECK(Album::show(playback, -1));
    CHECK(paused && Album::visible() && Nav::depth == 2);
  };
  busy = true;
  current = 4;
  open();
  capture("album-sync");
  CHECK(hasLabel("正在同步壁纸"));
  busy = false;
  advance(200);
  CHECK(lastPage == 2 && !changed && hasLabel("当前"));
  tap(46, 44);
  current = 1;
  open();
  capture("album");
  tap(64, 355);
  CHECK(lastPage == 0);
  tap(416, 355);
  CHECK(lastPage == 1);
  capture("album-page");
  tap(416, 355);
  CHECK(lastPage == 2);
  capture("album-last");
  tap(416, 355);
  CHECK(lastPage == 2);
  tap(64, 355);
  CHECK(lastPage == 1);
  tap(240, 430);
  CHECK(pinned && !paused && !Album::visible());
  open();
  capture("album-pinned");
  tap(240, 430);
  CHECK(!pinned && !paused && !Album::visible());
  open();
  tap(120, 160);
  CHECK(!paused && current == 0);
  missing = true;
  open();
  capture("album-missing");
  tap(120, 160);
  CHECK(Album::visible() && paused);
  missing = false;
  total = 1;
  CHECK(Album::show(playback, -1));
  capture("album-single");
  tap(240, 160);
  CHECK(!Album::visible() && !paused);
  total = 5;
  open();
  tap(46, 44);
  CHECK(!Album::visible() && !paused && Nav::depth == 1);
  contact(5, 180, 200);
  CHECK(!Wallpaper::active() && !Album::visible() && !Nav::depth);
}

void testExtras() {
  TouchExtras::show(lv_scr_act());
  capture("shelf");
  CHECK(hasLabel("5 张壁纸"));
  tap(120, 315);
  CHECK(lastMemory == 0);
  capture("memory");
  tap(410, 430);
  CHECK(lastMemory == 1);
  capture("memory-no-cover");
  memories = 0;
  advance(1100);
  capture("memory-empty");
  CHECK(hasLabel("还没有回忆"));
  memories = 1;
  advance(1100);
  CHECK(lastMemory == 0);
  capture("memory-long");
  contact(240, 340, 0, -80);
  capture("memory-scrolled");
  tap(46, 44);
  advance(1100);
  CHECK(Nav::depth == 1 && hasLabel("1 条"));
  tap(350, 411);
  capture("pet");
  CHECK(hasLabel("醒着呢"));
  advance(20100);
  capture("pet-sleep");
  CHECK(hasLabel("打盹中"));
  tap(240, 430);
  CHECK(hasLabel("醒着呢"));
  playing = true;
  capture("pet-music");
  CHECK(hasLabel("听歌中"));
  playing = false;
  contact(5, 150, 200);
  CHECK(Nav::depth == 1 && TouchExtras::visible());
  tap(46, 44);
  CHECK(!Nav::depth && !TouchExtras::visible());
  card = false;
  TouchExtras::show(lv_scr_act());
  capture("no-card");
  tap(240, 180);
  CHECK(Nav::depth == 1 && !Album::visible() && hasLabel("未检测到 TF 卡"));
  tap(46, 44);
  card = true;
}

void testShortcut() {
  TouchExtras::show(lv_scr_act());
  busy = true;
  tap(240, 180);
  CHECK(Nav::depth == 1 && !Album::visible() && hasLabel("暂时无法读取"));
  capture("shelf-busy");
  busy = false;
  total = 0;
  tap(240, 180);
  capture("album-empty");
  CHECK(Nav::depth == 2 && Album::visible() && hasLabel("暂无离线壁纸"));
  total = 5;
  changed = true;
  advance(200);
  CHECK(!changed && !hasLabel("暂无离线壁纸"));
  tap(46, 44);
  CHECK(Nav::depth == 1 && TouchExtras::visible() && !Wallpaper::active());
  tap(240, 180);
  CHECK(Album::visible() && lv_obj_is_visible(Nav::currentView()));

  // Swiping a thumbnail must not also select it, including short and reversed drags.
  contact(360, 180, -200);
  CHECK(lastPage == 1 && Album::visible() && current == 0);
  contact(130, 180, 200);
  CHECK(lastPage == 0 && Album::visible());
  contact(130, 180, 28);
  contact(130, 180, 4, 68);
  contact(130, 180, 96, 0, true);
  CHECK(lastPage == 0 && Album::visible() && current == 0);
  contact(5, 180, 200);
  CHECK(Nav::depth == 1 && !Album::visible() && !Wallpaper::active());
  tap(240, 180);
  busy = true;
  tap(416, 355);
  CHECK(lastPage == 0 && hasLabel("暂时无法翻页"));
  tap(240, 430);
  CHECK(!pinned && hasLabel("未能更改锁定"));
  tap(360, 180);
  CHECK(Album::visible() && current == 0 && hasLabel("未能播放"));
  capture("album-busy");
  advance(2100);
  CHECK(!hasLabel("未能播放"));
  busy = false;
  // A sync may replace the page between press and release. Don't select a stale tile.
  press(360, 180);
  total = 1;
  changed = true;
  advance(300);
  CHECK(changed && Album::visible());
  release();
  CHECK(!changed && Album::visible() && current == 0);
  total = 5;
  changed = true;
  advance(200);
  failPlayback = true;
  tap(360, 180);
  CHECK(current == 1 && Nav::depth == 1 && TouchExtras::visible() && hasLabel("暂时无法播放"));
  failPlayback = false;
  tap(240, 180);
  tap(416, 355);
  tap(120, 160);
  CHECK(current == 2 && Wallpaper::active() && !TouchExtras::visible() && Nav::depth == 1);
  CHECK(Album::show(playback, -1));
  advance(200);
  CHECK(lv_obj_is_visible(Nav::currentView()) && lastPage == 1);
  tap(46, 44);
  CHECK(Nav::depth == 1 && !paused && Wallpaper::active());
}

int main() {
  lv_init();
  lv_disp_draw_buf_t buffer;
  lv_disp_draw_buf_init(&buffer, lines, nullptr, side * 16);
  lv_disp_drv_t display;
  lv_disp_drv_init(&display);
  display.hor_res = display.ver_res = side;
  display.draw_buf = &buffer;
  display.flush_cb = flush;
  lv_disp_drv_register(&display);
  lv_indev_drv_t input;
  lv_indev_drv_init(&input);
  input.type = LV_INDEV_TYPE_POINTER;
  input.read_cb = pointer;
  lv_indev_drv_register(&input);
  lv_obj_set_style_bg_color(lv_scr_act(), lv_color_hex(0), 0);
  lv_obj_set_style_pad_all(lv_scr_act(), 0, 0);

  testPlayer();
  testExtras();
  testShortcut();
  puts("LVGL album tests passed for player, TF shortcut, navigation, gestures and sync changes.");
  return 0;
}
