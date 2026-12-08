#pragma once

#include <Arduino.h>
#include <vector>

namespace Wallpaper {

struct LibraryAsset {
  String hash;
  size_t size = 0;
};

struct OfflinePlaylist {
  uint16_t minutes = 0;
  bool random = false;
  LibraryAsset selected;
  std::vector<LibraryAsset> items;

  bool parse(const String &manifest);
  bool contains(const String &hash) const;
  String next(const String &playing) const;
};

bool validHash(const String &hash);
String manifestDigest(const String &manifest);

}  // namespace Wallpaper
