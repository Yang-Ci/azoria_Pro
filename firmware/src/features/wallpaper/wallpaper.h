#pragma once

#include <Arduino.h>
#include <lvgl.h>

namespace Wallpaper {

bool begin();
void createView(lv_obj_t *parent, lv_event_cb_t exit_callback);
enum class OpenMode { Manual, Idle, Diagnostic };
enum class OpenResult { Opened, Empty, Waiting, Syncing, Unavailable };
OpenResult show(OpenMode mode = OpenMode::Manual);
void setDesktopWallpaperSelected(bool selected);
void hide();
bool active();
bool directPresentation();
String currentHash();
const char *storageKind();
size_t packageLimit();
void refresh();
bool hasOfflineLibrary();
bool useCachedSelection(const String &hash);
bool libraryCurrent(const String &revision);
bool syncMemories(const String &host, uint16_t port, const String &token, const String &hash, size_t size);
bool syncLibrary(const String &host, uint16_t port, const String &revision);
bool sync(const String &host, uint16_t port, const String &sha256,
          size_t size);

}  // namespace Wallpaper
