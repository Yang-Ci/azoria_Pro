#include "features/touch_extras/store.h"
#include "platform/card_reader.h"
#include <mbedtls/sha256.h>
#include <esp_heap_caps.h>
#include <freertos/semphr.h>

namespace TouchExtras {
namespace {
constexpr char kFile[] = "/yangci-memories.bin", kBackup[] = "/yangci-memories.bak";
constexpr char kPet[] = "/yangci-pet.px1", kPetTemp[] = "/yangci-pet.tmp";
constexpr int kMax = 100, kFrame = kPetSide * kPetSide;
fs::FS *sd;
SemaphoreHandle_t mutex;
String revision;
struct Index { int count = 0; uint32_t offset[kMax]{}; } index;

bool header(File &f, uint16_t (&sizes)[4]) {
  return f.read(reinterpret_cast<uint8_t *>(sizes), sizeof(sizes)) == sizeof(sizes) &&
         sizes[0] <= 32 && sizes[1] <= 256 && sizes[2] <= 1024 &&
         (!sizes[3] || sizes[3] == kCoverSide*kCoverSide*2);
}
bool inspect(const char *path, Index &result, String *hash) {
  if (!sd->exists(path)) return false;
  File f = sd->open(path);
  if (!f) return false;
  f.setBufferSize(512);
  uint8_t prefix[6];
  if (f.read(prefix, 6) != 6 || memcmp(prefix,"YCM1",4)) return false;
  result.count = prefix[4] + prefix[5] * 256;
  if (result.count > kMax) return false;
  for (int i=0; i<result.count; ++i) {
    result.offset[i] = f.position();
    uint16_t sizes[4];
    if (!header(f,sizes)) return false;
    size_t end = f.position();
    for (auto n : sizes) end += n;
    if (end > f.size() || !f.seek(end)) return false;
  }
  if (f.position() != f.size()) return false;
  if (hash) {
    if (!f.seek(0)) return false;
    mbedtls_sha256_context ctx;
    mbedtls_sha256_init(&ctx);
    mbedtls_sha256_starts(&ctx, 0);
    uint8_t buffer[512], digest[32];
    size_t remaining = f.size();
    while (remaining) {
      const size_t n = f.read(buffer, min(remaining, sizeof(buffer)));
      if (!n || n > sizeof(buffer)) break;
      mbedtls_sha256_update(&ctx, buffer, n);
      remaining -= n;
    }
    mbedtls_sha256_finish(&ctx, digest);
    mbedtls_sha256_free(&ctx);
    if (remaining) return false;
    char hex[65];
    for (int i=0;i<32;++i) snprintf(hex+i*2,3,"%02x",digest[i]);
    *hash = hex;
  }
  return true;
}
bool readText(File &f, int length, String &text) {
  char buffer[128];
  text = "";
  if (!text.reserve(length)) return !length;
  while (length) {
    const int n = min(length, int(sizeof(buffer)));
    if (f.read(reinterpret_cast<uint8_t *>(buffer), n) != n || !text.concat(buffer, n)) return false;
    length -= n;
  }
  return true;
}

// Palette indexes are stored on the card; each row is one original pixel row.
constexpr char cat[][25] = {
  "........................","........................","........................","........................",
  ".....22..........22.....",".....232........232.....",".....23322222222332.....",".....23333333333332.....",
  "....2333333333333332....","....2333333333333332....","....2333333333333332....","....2333333333333332....",
  "....2333333444433332....",".....23333444444332.....","......222222222222......",".......2555555552.......",
  "......255555555552..22..","......255555555552..252.","......255554455552..252.","......25554444555222552.",
  "......2555444455555552..",".......22222222222222...","........................","........................"
};
uint8_t petPixel(int pose, int x, int y) {
  const int mode = pose / 2;
  const int row = y - ((pose & 1) && mode != 1 ? 1 : 0);
  if (row < 0 || row >= 24) return 0;
  if (mode == 2 && ((row == 6 && x>=6 && x<=17) ||
      (row>=7 && row<=12 && (x==4 || x==5 || x==18 || x==19)))) return 6;
  if ((x==8 || x==15) && (row==10 || (mode!=1 && row==9))) return 1;
  if (mode==1 && row==10 && (x==7 || x==14)) return 1;
  if ((x==11 || x==12) && row==12) return 7;
  if (mode==2 && row==13 && x==12 && pose%2) return 1;
  if (mode==1 && x>=19 && x<=21 && (row==3 || row==5 || (row==4 && x==20)) && pose%2) return 6;
  const char c = cat[row][x];
  return c >= '0' && c <= '7' ? c-'0' : 0;
}
}  // namespace

void mount(fs::FS &card) {
  mutex = xSemaphoreCreateMutex();
  if (!mutex) return;
  sd = &card;
  if (!inspect(kFile,index,&revision)) {
    Index previous;
    if (inspect(kBackup,previous,&revision)) {
      sd->remove(kFile);
      if (sd->rename(kBackup,kFile)) index=previous;
      else { index.count=0; revision=""; }
    } else { index.count=0; revision=""; }
  }
}
bool available() { return sd != nullptr; }
String memoryHash() {
  if (!sd) return "";
  xSemaphoreTake(mutex,portMAX_DELAY);
  String hash=revision;
  xSemaphoreGive(mutex);
  return hash;
}
bool installMemories(const String &hash) {
  Index next;
  if (!sd || !inspect(kMemoryTemp,next,nullptr)) return false;
  xSemaphoreTake(mutex,portMAX_DELAY);
  const bool had = sd->exists(kFile);
  sd->remove(kBackup);
  bool ok = !had || sd->rename(kFile,kBackup);
  if (ok) {
    ok = sd->rename(kMemoryTemp,kFile);
    if (ok) { index=next; revision=hash; sd->remove(kBackup); }
    else if (had) sd->rename(kBackup,kFile);
  }
  xSemaphoreGive(mutex);
  return ok;
}
int memoryCount() {
  if (!sd) return 0;
  xSemaphoreTake(mutex,portMAX_DELAY);
  const int n=index.count;
  xSemaphoreGive(mutex);
  return n;
}
bool readMemory(int i, MemoryCard &card, uint16_t *cover) {
  if (!sd) return false;
  xSemaphoreTake(mutex,portMAX_DELAY);
  File f = sd->open(kFile);
  if (f) f.setBufferSize(512);
  uint16_t sizes[4]{};
  bool ok = i>=0 && i<index.count && f && f.seek(index.offset[i]) && header(f,sizes) &&
            readText(f,sizes[0],card.date) && readText(f,sizes[1],card.title) && readText(f,sizes[2],card.detail);
  card.cover = ok && sizes[3] && cover && readCardPixels(f,reinterpret_cast<uint8_t *>(cover),sizes[3]);
  f.close();
  xSemaphoreGive(mutex);
  return ok;
}
static bool loadPet(uint8_t *frames) {
  if (!sd || !frames) return false;
  if (sd->exists(kPet)) {
    File f=sd->open(kPet);
    if (f) f.setBufferSize(512);
    char magic[4];
    if (!f || f.size()!=4+6*kFrame || f.readBytes(magic,4)!=4 || memcmp(magic,"YCP1",4) ||
        !readCardPixels(f,frames,6*kFrame)) return false;
    for (int i=0;i<6*kFrame;++i) if (frames[i]>7) return false;
    return true;
  }
  for (int pose=0;pose<6;++pose)
    for (int y=0;y<kPetSide;++y)
      for (int x=0;x<kPetSide;++x) frames[pose*kFrame+y*kPetSide+x]=petPixel(pose,x,y);
  File f=sd->open(kPetTemp,"w");
  const bool ok=f && f.write(reinterpret_cast<const uint8_t *>("YCP1"),4)==4 && f.write(frames,6*kFrame)==6*kFrame;
  f.close();
  return ok && sd->rename(kPetTemp,kPet);
}
const uint16_t petPalette[8] = {0x0000, 0x3187, 0x41e8, 0xfdf0, 0xff17, 0xdc8b, 0x86d9, 0xc3f1};

const uint8_t *petFrames() {
  static uint8_t *frames;
  if (!frames && sd) {
    auto *data = static_cast<uint8_t *>(heap_caps_malloc(6 * kFrame, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (data && loadPet(data)) frames = data;
    else heap_caps_free(data);
  }
  return frames;
}
}  // namespace TouchExtras
