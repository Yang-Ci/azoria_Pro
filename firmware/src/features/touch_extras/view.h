#pragma once
#include <lvgl.h>

namespace TouchExtras {
void show(lv_obj_t *parent);
bool visible();
void refresh(bool music_playing);
}
