#pragma once

#include <FS.h>

// Called on the display task for large TF assets stored in PSRAM.
bool readCardPixels(File &file, uint8_t *destination, size_t length, void (*betweenChunks)() = nullptr);
