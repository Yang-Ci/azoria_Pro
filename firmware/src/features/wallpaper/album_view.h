#pragma once

#include <Arduino.h>
#include <lvgl.h>

namespace Wallpaper {

struct AlbumTile {
  String hash;
  lv_img_dsc_t preview{};
  bool selected = false;
  bool animated = false;
};

struct AlbumPage {
  int first = 0;
  int count = 0;
  int current = 0;
  bool pinned = false;
  bool syncing = false;
  AlbumTile tiles[2];
};

// A negative page starts at the currently playing wallpaper.
bool readAlbumPage(int page, AlbumPage &result);
bool readAlbumCover(AlbumTile &cover, int &count, uint32_t &revision);
bool albumChanged();
bool chooseAlbumTile(const String &hash);
bool toggleAlbumPin();
void resumeAlbumPlayback();

namespace AlbumView {
bool visible();
bool show(lv_obj_t *parent, int page, void (*onChoice)() = nullptr);
void refresh();
void hide();
}
}  // namespace Wallpaper
