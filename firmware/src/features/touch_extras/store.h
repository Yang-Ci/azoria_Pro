#pragma once
#include <Arduino.h>
#include <FS.h>

namespace TouchExtras {
constexpr char kMemoryTemp[] = "/yangci-memories.tmp";
constexpr int kCoverSide = 80;
struct MemoryCard {
  String date, title, detail;
  bool cover = false;
};
void mount(fs::FS &card);
bool available();
String memoryHash();
bool installMemories(const String &verified_hash);
int memoryCount();
bool readMemory(int index, MemoryCard &card, uint16_t *cover);
// Six indexed sprites, two poses each for idle, sleeping and music.
constexpr int kPetSide = 24;
extern const uint16_t petPalette[8];
const uint8_t *petFrames();
}
