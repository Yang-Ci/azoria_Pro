#pragma once

#include <Arduino.h>
#include <lvgl.h>

namespace Wallpaper {

struct AlbumTile {
  String hash;
  lv_img_dsc_t preview{};
  bool selected = false;
};

struct AlbumPage {
  int first = 0;
  int count = 0;
  bool pinned = false;
  AlbumTile tiles[2];
};

// A negative page starts at the currently playing wallpaper.
bool readAlbumPage(int page, AlbumPage &result);
void chooseAlbumTile(const String &hash);
void toggleAlbumPin();
void resumeAlbumPlayback();

namespace AlbumView {
bool visible();
bool show(lv_obj_t *parent, int page);
void hide();
}
}  // namespace Wallpaper
