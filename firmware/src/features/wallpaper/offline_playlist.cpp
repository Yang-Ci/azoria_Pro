#include "features/wallpaper/offline_playlist.h"
#include <mbedtls/sha256.h>

namespace Wallpaper {

bool validHash(const String &hash) {
  if (hash.length() != 64) return false;
  for (char c : hash) {
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
  }
  return true;
}

String manifestDigest(const String &manifest) {
  uint8_t digest[32];
  mbedtls_sha256(reinterpret_cast<const uint8_t *>(manifest.c_str()), manifest.length(), digest, 0);
  char hex[65]{};
  for (size_t i = 0; i < sizeof(digest); ++i) snprintf(hex + i * 2, 3, "%02x", digest[i]);
  return hex;
}

static bool parseAsset(const String &line, LibraryAsset &asset) {
  if (line.length() < 66 || line.length() > 73 || line[64] != ' ') return false;
  asset.hash = line.substring(0, 64);
  if (!validHash(asset.hash)) return false;
  for (size_t i = 65; i < line.length(); ++i) if (!isdigit(line[i])) return false;
  asset.size = line.substring(65).toInt();
  return asset.size >= 28 && asset.size <= 24 * 1024 * 1024;
}

bool OfflinePlaylist::parse(const String &manifest) {
  int pos = manifest.indexOf('\n');
  if (pos < 0 || !manifest.endsWith("\n")) return false;
  unsigned interval, order;
  char extra;
  if (sscanf(manifest.substring(0, pos).c_str(), "AZWL1 %u %u%c", &interval, &order, &extra) != 2 ||
      interval > 1440 || order > 1) return false;
  minutes = interval;
  random = order == 1;
  const int end = manifest.indexOf('\n', ++pos);
  if (end < 0) return false;
  const String active = manifest.substring(pos, end);
  if (active != "-" && !parseAsset(active, selected)) return false;
  pos = end + 1;
  while (pos < static_cast<int>(manifest.length())) {
    const int newline = manifest.indexOf('\n', pos);
    LibraryAsset asset;
    if (newline < 0 || items.size() >= 100 || !parseAsset(manifest.substring(pos, newline), asset)) return false;
    for (const auto &item : items) if (item.hash == asset.hash) return false;
    if (asset.hash == selected.hash && asset.size != selected.size) return false;
    items.push_back(std::move(asset));
    pos = newline + 1;
  }
  return !minutes || items.size() >= 2;
}

bool OfflinePlaylist::contains(const String &hash) const {
  if (selected.hash == hash) return true;
  for (const auto &item : items) if (item.hash == hash) return true;
  return false;
}

String OfflinePlaylist::next(const String &playing) const {
  if (!minutes || selected.hash.isEmpty() || items.size() < 2) return playing;
  size_t index = 0;
  while (index < items.size() && items[index].hash != playing) ++index;
  if (index == items.size()) return items[random ? esp_random() % items.size() : 0].hash;
  const size_t step = random ? 1 + esp_random() % (items.size() - 1) : 1;
  return items[(index + step) % items.size()].hash;
}

}  // namespace Wallpaper
