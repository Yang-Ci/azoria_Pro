#include "platform/card_reader.h"
#include <esp_attr.h>

bool readCardPixels(File &file, uint8_t *destination, size_t length, void (*betweenChunks)()) {
  // FAT can submit whole sectors directly to SDSPI. Give it aligned internal
  // memory so a large JPEG never needs a temporary DMA allocation per frame.
  static DMA_ATTR uint8_t sectors[1024];
  size_t prefix = (512 - file.position() % 512) % 512;
  while (length) {
    if (betweenChunks) betweenChunks();
    const size_t bytes = std::min(length, prefix ? prefix : sizeof(sectors));
    if (file.read(sectors, bytes) != bytes) return false;
    memcpy(destination, sectors, bytes);
    destination += bytes;
    length -= bytes;
    prefix = 0;
  }
  return true;
}
