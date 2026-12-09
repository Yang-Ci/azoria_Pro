#pragma once

#include <stdint.h>

namespace DisplayControl {

void showScreen();
void openHomeWallpaper();
void openUsagePage(uint8_t page);
void openTouchExtras();
void refresh();
bool takeFullRedrawRequest();
void noteInteraction();
bool screenSleeping();
void wakeScreenTemporarily();
void setWallpaperIdleMinutes(uint16_t minutes);

}  // namespace DisplayControl
