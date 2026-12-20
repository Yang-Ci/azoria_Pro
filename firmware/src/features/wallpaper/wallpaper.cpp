#include "features/wallpaper/wallpaper.h"
#include "features/display_control/navigation.h"
#include "features/wallpaper/playback_clock.h"
#include "features/wallpaper/jpeg_pixels.h"
#include "features/wallpaper/frame_pixels.h"
#include "features/wallpaper/offline_playlist.h"
#include <JPEGDEC.h>
#include "features/wallpaper/album_view.h"
#include "features/wallpaper/pet_visit.h"
#include "platform/touch_samples.h"
#include "platform/card_reader.h"
#include "features/touch_extras/store.h"

#include <HTTPClient.h>
#include <LittleFS.h>
#include <WiFi.h>
#include <FS.h>
#include <vfs_api.h>
#include <driver/gpio.h>
#include <driver/sdspi_host.h>
#include <driver/spi_common.h>
#include <driver/spi_master.h>
#include <esp_vfs_fat.h>
#include <sdmmc_cmd.h>
#include <algorithm>
#include <atomic>
#include <memory>
#include <esp_heap_caps.h>
#include <esp_log.h>
#include <new>
#include <mbedtls/sha256.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <freertos/task.h>

#include "platform/board.h"
#include "platform/display_pixels.h"

namespace Wallpaper {
namespace Navigation = DisplayControl::Navigation;
namespace {

constexpr char kPackagePath[] = "/wallpaper.azw";
constexpr char kTemporaryPath[] = "/wallpaper.tmp";
constexpr char kPreviousPath[] = "/wallpaper.prev";
constexpr char kPreviousHash[] = "/wallpaper.oldsha";
constexpr char kHashPath[] = "/wallpaper.sha";
constexpr size_t kHeaderSize = 20;
constexpr size_t kFlashMaxPackageSize = 3200000;
constexpr size_t kSdMaxPackageSize = 24 * 1024 * 1024;
constexpr size_t kMaxFrameSize = 600000;
constexpr size_t kDownloadBufferSize = 4096;
constexpr uint16_t kWidth = 480;
constexpr uint16_t kHeight = 480;
constexpr uint16_t kLegacyAnimationWidth = 240;
constexpr uint16_t kLegacyAnimationHeight = 240;
constexpr uint16_t kAnimationWidth = 320;
constexpr uint16_t kAnimationHeight = 320;
constexpr size_t kPixelBufferSize = kWidth * kHeight * sizeof(lv_color_t);
constexpr int kSdSck = 45;
constexpr int kSdMiso = 46;
constexpr int kSdMosi = 42;
constexpr int kSdCs = 47;
constexpr char kSdMountPoint[] = "/sd";
constexpr uint32_t kSdFrequency = 20000000;
constexpr uint32_t kSdProbingFrequency = 400000;
constexpr uint8_t kSdRetryRounds = 4;
constexpr uint16_t kSdRetryRoundDelayMs = 200;
constexpr uint16_t kSdRetryFrequencyDelayMs = 50;

SemaphoreHandle_t storage_mutex = nullptr;
fs::FS *storage = nullptr;
fs::FS *sd_storage = nullptr;
File playback_file;
bool sd_spi_bus_ready = false;
spi_device_handle_t sd_status_led = nullptr;
lv_obj_t *view = nullptr;
lv_obj_t *image = nullptr;
lv_obj_t *empty_label = nullptr;
lv_img_dsc_t descriptor{};
uint8_t *pixels = nullptr;
uint8_t *compressed = nullptr;
size_t compressed_capacity = 0;
size_t compressed_size = 0;
uint16_t cached_frame_index = UINT16_MAX;
uint32_t frame_offsets[120]{};
// Reuse the SIMD decoder in internal RAM; its working state must not compete
// with LCD DMA for PSRAM bandwidth on every IDCT operation.
JPEGDEC *jpeg_decoder = nullptr;
bool direct_presentation = false;
uint16_t animation_row[480];
String installed_hash;
constexpr char kLibraryDir[] = "/yangci-wallpapers";
constexpr char kManifest[] = "/yangci-wallpapers/list.txt";
constexpr char kOldManifest[] = "/yangci-wallpapers/list.bak";
constexpr char kNewManifest[] = "/yangci-wallpapers/list.tmp";
constexpr char kAssetTemp[] = "/yangci-wallpapers/asset.tmp";
constexpr size_t kMaxManifestBytes = 8192;
OfflinePlaylist library;
String library_revision;
String pinned_hash, desktop_selection;
constexpr char kPinPath[] = "/yangci-wallpapers/pinned.sha";
bool contact_down = false, contact_moved = false, long_handled = false;
lv_point_t press_point{};
lv_event_cb_t exit_album = nullptr;
// A pre-library installation already owns an intact package on the card.
// Include it in the cache in place, without a second network or disk copy.
String legacy_tf_hash;
uint32_t last_library_switch = 0;
std::atomic<uint32_t> last_library_contact{0};

String cachePath(const String &hash) {
  if (!legacy_tf_hash.isEmpty() && hash == legacy_tf_hash) return kPackagePath;
  return String(kLibraryDir) + "/" + hash + ".azw";
}

std::atomic<uint32_t> asset_revision{0};
std::atomic<bool> sync_in_progress{false};
std::atomic<bool> desktop_confirmed_empty{false};
uint32_t shown_asset_revision = UINT32_MAX;
uint32_t next_frame_due = 0;
uint32_t next_frame_offset = kHeaderSize;
uint16_t frame_count = 0;
uint16_t frame_delay_ms = 0;
uint16_t frame_index = 0;
uint16_t animation_source_width = kWidth;
uint32_t playback_decode_total_ms = 0;
uint32_t playback_decode_max_ms = 0;
uint16_t playback_decode_samples = 0;
uint32_t playback_loop_started = 0;
uint32_t last_jpeg_us = 0, last_expand_us = 0, last_present_us = 0;
uint32_t jpeg_total_us = 0, expand_total_us = 0, present_total_us = 0;
uint32_t playback_skipped_frames = 0;
uint32_t last_recovery_log = 0;
bool is_active = false;
OpenMode open_mode = OpenMode::Manual;
bool playback_needs_reload = false;
std::atomic<bool> filesystem_ready{false};
bool using_sd = false;
volatile bool sd_command_trace = false;
uint32_t sd_command_trace_sample = 0;

void clearSdStatusLed();

size_t maxPackageSize() {
  return using_sd ? kSdMaxPackageSize : kFlashMaxPackageSize;
}

std::atomic<size_t> replacement_limit{0};

size_t updateReplacementLimit() {
  uint64_t total = 0, free = 0;
  if (using_sd) {
    if (esp_vfs_fat_info(kSdMountPoint, &total, &free) != ESP_OK) free = 0;
  } else {
    total = LittleFS.totalBytes();
    const size_t used = LittleFS.usedBytes();
    free = total > used ? total - used : 0;
  }
  // Advertise what one wallpaper can occupy after replacing the current one.
  // The caller separately needs the staging capacity while keeping both files.
  const size_t maximum = maxPackageSize();
  uint64_t reclaimable = 0;
  if (total && library_revision.isEmpty() && !installed_hash.isEmpty()) {
    File current = storage->open(kPackagePath, "r");
    if (current) reclaimable = current.size();
  }
  const uint64_t available = free + reclaimable;
  replacement_limit.store(std::min<uint64_t>(maximum, available > 4096 ? available - 4096 : 0));
  return std::min<uint64_t>(maximum, free > 4096 ? free - 4096 : 0);
}

bool writeHash(const char *path, const String &hash) {
  File file = storage->open(path, "w");
  if (!file) return false;
  file.setBufferSize(128);
  const bool written = file.print(hash) == hash.length();
  file.close();
  return written;
}

// The presence of the old package is the rollback marker. Restore its hash
// first so an interrupted rollback can be retried on the next boot.
bool restorePrevious() {
  if (!storage->exists(kPreviousPath)) return true;
  File file = storage->open(kPreviousHash, "r");
  String hash = file ? file.readString() : "";
  file.close();
  if (hash.length() != 64 || !writeHash(kHashPath, hash)) return false;
  if (storage->exists(kPackagePath) && !storage->remove(kPackagePath)) return false;
  return storage->rename(kPreviousPath, kPackagePath);
}

uint16_t readU16(const uint8_t *value) {
  return static_cast<uint16_t>(value[0]) |
         (static_cast<uint16_t>(value[1]) << 8);
}

uint32_t readU32(const uint8_t *value) {
  return static_cast<uint32_t>(value[0]) |
         (static_cast<uint32_t>(value[1]) << 8) |
         (static_cast<uint32_t>(value[2]) << 16) |
         (static_cast<uint32_t>(value[3]) << 24);
}

bool readHeader(File &file, uint16_t &frames, uint16_t &delay,
                uint16_t &source_width) {
  uint8_t header[kHeaderSize]{};
  if (!file || file.size() < kHeaderSize + 8 ||
      file.read(header, sizeof(header)) != sizeof(header)) return false;
  const bool full_resolution = memcmp(header, "AZW1", 4) == 0 &&
                               readU16(header + 4) == kWidth &&
                               readU16(header + 6) == kHeight;
  const bool legacy_animation = memcmp(header, "AZW2", 4) == 0 &&
                                readU16(header + 4) == kLegacyAnimationWidth &&
                                readU16(header + 6) == kLegacyAnimationHeight;
  const bool optimized_animation = memcmp(header, "AZW3", 4) == 0 &&
                                   readU16(header + 4) == kAnimationWidth &&
                                   readU16(header + 6) == kAnimationHeight;
  const bool fast_animation = memcmp(header, "AZW5", 4) == 0 &&
                              readU16(header + 4) == kLegacyAnimationWidth &&
                              readU16(header + 6) == kLegacyAnimationHeight;
  const bool stable_full_animation = memcmp(header, "AZW4", 4) == 0 &&
                                     readU16(header + 4) == kWidth &&
                                     readU16(header + 6) == kHeight;
  if (!full_resolution && !legacy_animation && !optimized_animation &&
      !stable_full_animation && !fast_animation) return false;
  source_width = full_resolution || stable_full_animation ? kWidth
                                 : legacy_animation || fast_animation ? kLegacyAnimationWidth
                                                    : kAnimationWidth;
  frames = readU16(header + 8);
  delay = readU16(header + 10);
  const uint32_t payload_size = readU32(header + 12);
  return frames >= 1 && frames <= 120 &&
         !(!full_resolution && frames == 1) &&
         ((frames == 1 && delay == 0) ||
          (frames > 1 && delay >= (fast_animation ? 33 : 100) && delay <= 2000)) &&
         payload_size == file.size() - kHeaderSize;
}

bool validatePackage(fs::FS &filesystem, const char *path) {
  File file = filesystem.open(path, "r");
  if (file && using_sd) file.setBufferSize(512);
  uint16_t frames = 0;
  uint16_t delay = 0;
  uint16_t source_width = 0;
  if (!readHeader(file, frames, delay, source_width)) {
    file.close();
    return false;
  }
  for (uint16_t index = 0; index < frames; ++index) {
    uint8_t size_bytes[4]{};
    if (file.read(size_bytes, sizeof(size_bytes)) != sizeof(size_bytes)) {
      file.close();
      return false;
    }
    const uint32_t size = readU32(size_bytes);
    if (size < 128 || size > kMaxFrameSize ||
        static_cast<size_t>(file.position()) + size > file.size()) {
      file.close();
      return false;
    }
    const uint32_t start = file.position();
    uint8_t marker[2]{};
    if (file.read(marker, 2) != 2 || marker[0] != 0xff || marker[1] != 0xd8 ||
        !file.seek(start + size - 2) || file.read(marker, 2) != 2 ||
        marker[0] != 0xff || marker[1] != 0xd9) {
      file.close();
      return false;
    }
  }
  const bool exact = static_cast<size_t>(file.position()) == file.size();
  file.close();
  return exact;
}

void upscaleAnimationFrame(uint8_t *buffer, uint16_t source_width,
                           uint16_t source_height) {
  auto *colors = reinterpret_cast<uint16_t *>(buffer);
  uint16_t expanded_row[kWidth];
  // Expand backwards so the decoder output and 480x480 display image
  // can safely share one PSRAM buffer. Build each row in internal memory and
  // copy it to PSRAM in one contiguous write; individual PSRAM pixel writes
  // are substantially slower on this board.
  for (int destination_y = kHeight - 1; destination_y >= 0; --destination_y) {
    const uint16_t source_y = static_cast<uint16_t>(
        static_cast<uint32_t>(destination_y) * source_height / kHeight);
    const size_t source_row = static_cast<size_t>(source_y) * source_width;
    memcpy(animation_row, colors + source_row, source_width * sizeof(uint16_t));
    for (uint16_t destination_x = 0; destination_x < kWidth;
         ++destination_x) {
      const uint16_t source_x = static_cast<uint16_t>(
          static_cast<uint32_t>(destination_x) * source_width / kWidth);
      expanded_row[destination_x] = animation_row[source_x];
    }
    memcpy(colors + static_cast<size_t>(destination_y) * kWidth,
           expanded_row, sizeof(expanded_row));
  }
}

bool ensureCompressedCapacity(size_t size) {
  if (compressed && compressed_capacity >= size) return true;
  const size_t capacity = (size + 4095) & ~static_cast<size_t>(4095);
  auto *replacement = static_cast<uint8_t *>(heap_caps_realloc(
      compressed, capacity, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  if (!replacement) return false;
  compressed = replacement;
  compressed_capacity = capacity;
  return true;
}

bool readCompressedFrame(File &file) {
  compressed_size = 0;
  uint8_t size_bytes[4]{};
  if (file.read(size_bytes, sizeof(size_bytes)) != sizeof(size_bytes)) return false;
  const uint32_t size = readU32(size_bytes);
  if (size < 128 || size > kMaxFrameSize ||
      static_cast<size_t>(file.position()) + size > file.size() ||
      !ensureCompressedCapacity(size)) return false;
  if (using_sd) {
    const auto sample = direct_presentation && is_active ? TouchSamples::sampleDuringRender : nullptr;
    if (!readCardPixels(file, compressed, size, sample)) return false;
  } else if (file.read(compressed, size) != size) return false;
  compressed_size = size;
  next_frame_offset = file.position();
  return true;
}

bool prepareFrameLocked(uint16_t index) {
  if (cached_frame_index == index && compressed_size > 0) return true;
  cached_frame_index = UINT16_MAX;
  if (!playback_file || !playback_file.seek(frame_offsets[index]) ||
      !readCompressedFrame(playback_file)) return false;
  cached_frame_index = index;
  return true;
}

bool indexFrames(File &file, uint16_t frames) {
  for (uint16_t index = 0; index < frames; ++index) {
    frame_offsets[index] = file.position();
    uint8_t size_bytes[4]{};
    if (file.read(size_bytes, sizeof(size_bytes)) != sizeof(size_bytes)) return false;
    const uint32_t size = readU32(size_bytes);
    if (size < 128 || size > kMaxFrameSize ||
        static_cast<size_t>(file.position()) + size > file.size() ||
        !file.seek(file.position() + size)) return false;
  }
  return static_cast<size_t>(file.position()) == file.size();
}

void setDirectPresentation(bool enabled) {
  if (direct_presentation == enabled) return;
  direct_presentation = enabled;
  lv_disp_t *display = lv_disp_get_default();
  if (!display || !display->refr_timer) return;
  if (enabled) lv_timer_pause(display->refr_timer);
  else {
    lv_timer_resume(display->refr_timer);
    lv_obj_invalidate(lv_scr_act());
  }
}

struct JpegDecodeState {
  uint16_t *output;
  uint16_t side;
  bool panel_output;
  uint16_t rotation;
};

int jpegWrite(JPEGDRAW *block) {
  if (direct_presentation && is_active) TouchSamples::sampleDuringRender();
  auto *state = static_cast<JpegDecodeState *>(block->pUser);
  if (!state || block->x < 0 || block->y < 0 || block->iWidthUsed < 1 ||
      block->iWidthUsed > block->iWidth ||
      block->x + block->iWidthUsed > state->side ||
      block->y + block->iHeight > state->side) return 0;
  if (state->panel_output) {
    if (block->iWidthUsed != block->iWidth) return 0;
    DisplayPixels::writeArea(block->pPixels, state->output, kWidth,
        {static_cast<int16_t>(block->x), static_cast<int16_t>(block->y),
         static_cast<int16_t>(block->x + block->iWidthUsed - 1),
         static_cast<int16_t>(block->y + block->iHeight - 1)}, state->rotation);
    return 1;
  }
  for (int y = 0; y < block->iHeight; ++y) {
    memcpy(state->output + (block->y + y) * state->side + block->x,
           block->pPixels + y * block->iWidth,
           block->iWidthUsed * sizeof(uint16_t));
  }
  return 1;
}

bool decodePreparedFrame(bool animation, uint16_t source_width,
                         uint8_t *output_override = nullptr) {
  if (!jpeg_decoder || compressed_size == 0) return false;
  uint8_t *output_pixels = output_override ? output_override : pixels;
  if (!output_pixels) return false;
  const bool native_direct = animation && source_width == kWidth && !output_override;
  auto *target = static_cast<uint16_t *>(
      Board::currentFrameBuffer() == Board::frameBuffer(0)
          ? Board::frameBuffer(1) : Board::frameBuffer(0));
  if (animation && !target) return false;
  const uint32_t jpeg_started = micros();
  last_expand_us = last_present_us = 0;
  JpegDecodeState state{native_direct ? target : reinterpret_cast<uint16_t *>(output_pixels),
                        source_width, native_direct, Board::rotation()};
  if (!jpeg_decoder->openRAM(compressed, compressed_size, jpegWrite)) return false;
  jpeg_decoder->setPixelType(RGB565_LITTLE_ENDIAN);
  jpeg_decoder->setUserPointer(&state);
  const bool decoded = jpeg_decoder->getWidth() == source_width &&
                       jpeg_decoder->getHeight() == source_width &&
                       jpeg_decoder->decode(0, 0, 0);
  jpeg_decoder->close();
  last_jpeg_us = micros() - jpeg_started;
  if (!decoded) return false;
  if (animation && !output_override) {
    auto *source = reinterpret_cast<uint16_t *>(pixels);
    const uint32_t expand_started = micros();
    if (!native_direct) expandFrame(source, target, source_width, Board::rotation());
    last_expand_us = micros() - expand_started;
    setDirectPresentation(true);
    const uint32_t present_started = micros();
    PetVisit::advance(millis());
    PetVisit::draw(target, state.rotation);
    const bool presented = Board::presentFrameBuffer(target);
    last_present_us = micros() - present_started;
    return presented;
  }
  setDirectPresentation(false);
  if (animation && source_width < kWidth) {
    upscaleAnimationFrame(output_pixels, source_width, source_width);
  }
  if (!output_override) {
    lv_img_cache_invalidate_src(&descriptor);
    descriptor.data = pixels;
    lv_img_set_src(image, &descriptor);
    lv_obj_invalidate(image);
  }
  return true;
}

void closePlaybackFileLocked() {
  cached_frame_index = UINT16_MAX;
  compressed_size = 0;
  playback_file.close();
  playback_file = File();
}

bool loadFirstFrame() {
  PetVisit::start(nullptr);
  playback_needs_reload = false;
  frame_count = 0;
  frame_delay_ms = 0;
  if (!filesystem_ready || !pixels) return false;
  xSemaphoreTake(storage_mutex, portMAX_DELAY);
  if (installed_hash.isEmpty()) {
    xSemaphoreGive(storage_mutex);
    return false;
  }
  closePlaybackFileLocked();
  playback_file = storage->open(library_revision.isEmpty() ? String(kPackagePath) : cachePath(installed_hash), "r");
  if (using_sd && playback_file) playback_file.setBufferSize(512);
  uint16_t frames = 0;
  uint16_t delay = 0;
  uint16_t source_width = 0;
  const bool header_loaded = readHeader(playback_file, frames, delay,
                                        source_width);
  const bool loaded = header_loaded && indexFrames(playback_file, frames) &&
                      prepareFrameLocked(0) &&
                      decodePreparedFrame(frames > 1, source_width);
  if (!loaded) closePlaybackFileLocked();
  else Serial.printf("WALLPAPER_PLAYBACK,opened=%s,frames=%u,side=%u,storage=%s\n", installed_hash.c_str(), frames, source_width, storageKind());
  if (loaded && using_sd) PetVisit::start(TouchExtras::petFrames());
  if (using_sd) clearSdStatusLed();
  xSemaphoreGive(storage_mutex);
  if (!loaded) {
    playback_needs_reload = true;
    next_frame_due = millis() + 500;
    return false;
  }
  frame_count = frames;
  frame_delay_ms = delay;
  frame_index = 0;
  animation_source_width = source_width;
  playback_decode_total_ms = 0;
  playback_decode_max_ms = 0;
  playback_decode_samples = 0;
  playback_loop_started = millis();
  playback_skipped_frames = 0;
  next_frame_due = millis() + frame_delay_ms;
  return true;
}

void updateEmptyState(bool loaded) {
  if (!loaded) setDirectPresentation(false);
  if (!empty_label || !image) return;
  if (loaded) {
    lv_obj_add_flag(empty_label, LV_OBJ_FLAG_HIDDEN);
    lv_obj_clear_flag(image, LV_OBJ_FLAG_HIDDEN);
  } else {
    lv_obj_add_flag(image, LV_OBJ_FLAG_HIDDEN);
    lv_obj_clear_flag(empty_label, LV_OBJ_FLAG_HIDDEN);
  }
}

String hexDigest(const uint8_t digest[32]) {
  static const char digits[] = "0123456789abcdef";
  char value[65]{};
  for (size_t index = 0; index < 32; ++index) {
    value[index * 2] = digits[digest[index] >> 4];
    value[index * 2 + 1] = digits[digest[index] & 0x0f];
  }
  return String(value);
}

// Start reclaiming flash only after the server has sent wallpaper data.
bool prepareDownloadStorage(size_t size) {
  xSemaphoreTake(storage_mutex, portMAX_DELAY);
  size_t staging_limit = updateReplacementLimit();
  if (size > staging_limit && size <= packageLimit() && !installed_hash.isEmpty()) {
    closePlaybackFileLocked();
    if (storage->remove(kPackagePath)) {
      storage->remove(kHashPath);
      installed_hash = "";
      Serial.printf("WALLPAPER_SYNC,released=previous,size=%u\n", static_cast<unsigned>(size));
    }
    asset_revision.fetch_add(1);
    staging_limit = updateReplacementLimit();
  }
  if (size > staging_limit) {
    xSemaphoreGive(storage_mutex);
    Serial.printf("WALLPAPER_SYNC,rejected=space,size=%u,limit=%u\n",
                  static_cast<unsigned>(size), static_cast<unsigned>(staging_limit));
    return false;
  }

  // Pause playback while writing LittleFS; keep the previous package on disk
  // until commit whenever both packages fit.
  closePlaybackFileLocked();
  xSemaphoreGive(storage_mutex);
  return true;
}

bool download(const String &host, uint16_t port, const String &expected_hash,
              size_t expected_size, bool cache_asset = false, const String &memory_token = String()) {
  // The single download worker writes whole sectors from aligned internal RAM.
  // An unaligned or PSRAM source makes SDSPI allocate a DMA buffer mid-write.
  alignas(4) static uint8_t card_buffer[1024];  // Internal DRAM .bss on ESP32-S3.
  const size_t capacity = using_sd ? sizeof(card_buffer) : kDownloadBufferSize;
  std::unique_ptr<uint8_t, decltype(&heap_caps_free)> buffer(
      using_sd ? nullptr : static_cast<uint8_t *>(heap_caps_malloc(
          capacity, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)),
      heap_caps_free);
  uint8_t *data = using_sd ? card_buffer : buffer.get();
  if (!data) {
    Serial.println("WALLPAPER_SYNC,rejected=memory");
    return false;
  }
  WiFiClient client;
  HTTPClient http;
  http.setReuse(false);
  http.setConnectTimeout(2500);
  http.setTimeout(15000);
  const String route = !memory_token.isEmpty() ? String("/v1/touch/memories") :
      "/v1/wallpaper" + (cache_asset ? "/" + expected_hash : String());
  if (!http.begin(client, "http://" + host + ":" + String(port) + route)) return false;
  if (!memory_token.isEmpty()) http.addHeader("Authorization", "Bearer " + memory_token);
  const int code = http.GET();
  if (code != 200 || (http.getSize() >= 0 &&
                      static_cast<size_t>(http.getSize()) != expected_size)) {
    http.end();
    return false;
  }
  File file;
  mbedtls_sha256_context sha{};
  mbedtls_sha256_init(&sha);
  mbedtls_sha256_starts(&sha, 0);
  NetworkClient *stream = http.getStreamPtr();
  size_t received = 0;
  size_t buffered = 0;
  uint32_t last_data = millis();
  bool ok = true;
  while (received < expected_size) {
    const size_t available = stream->available();
    if (available == 0) {
      if (!http.connected() || millis() - last_data > 15000) {
        ok = false;
        break;
      }
      delay(2);
      continue;
    }
    const size_t wanted = min(capacity - buffered,
                             min(available, expected_size - received));
    const int count = stream->readBytes(data + buffered, wanted);
    if (count > 0 && received == 0 && (cache_asset || prepareDownloadStorage(expected_size))) {
      file = storage->open(!memory_token.isEmpty() ? TouchExtras::kMemoryTemp : (cache_asset ? kAssetTemp : kTemporaryPath), "w");
      if (file && using_sd) file.setBufferSize(512);
    }
    if (count <= 0 || !file) {
      ok = false;
      break;
    }
    buffered += count;
    received += count;
    last_data = millis();
    if (buffered == capacity || received == expected_size) {
      if (file.write(data, buffered) != buffered) {
        ok = false;
        break;
      }
      mbedtls_sha256_update(&sha, data, buffered);
      buffered = 0;
    }
  }
  uint8_t digest[32]{};
  mbedtls_sha256_finish(&sha, digest);
  mbedtls_sha256_free(&sha);
  file.close();
  http.end();
  return ok && received == expected_size &&
         hexDigest(digest) == expected_hash;
}

bool copyFile(fs::FS &source_fs, fs::FS &target_fs, const char *source_path,
              const char *target_path) {
  File source = source_fs.open(source_path, "r");
  File target = target_fs.open(target_path, "w");
  if (!source || !target) {
    source.close();
    target.close();
    target_fs.remove(target_path);
    return false;
  }

  uint8_t buffer[1024];
  bool ok = true;
  while (source.available() > 0 && ok) {
    const int count = source.read(buffer, sizeof(buffer));
    if (count <= 0 || target.write(buffer, count) != count) ok = false;
  }
  source.close();
  target.close();
  if (!ok) target_fs.remove(target_path);
  return ok;
}

void prepareSdGpios() {
  // VIEWE's official BSP releases GPIO holds and clocks the bus before SDSPI
  // claims GPIO47, which the LCD initializer has just used as its data line.
  gpio_hold_dis(static_cast<gpio_num_t>(kSdCs));
  gpio_hold_dis(static_cast<gpio_num_t>(kSdMosi));
  gpio_hold_dis(static_cast<gpio_num_t>(kSdMiso));
  gpio_hold_dis(static_cast<gpio_num_t>(kSdSck));
  gpio_reset_pin(static_cast<gpio_num_t>(kSdCs));
  gpio_reset_pin(static_cast<gpio_num_t>(kSdMosi));
  gpio_reset_pin(static_cast<gpio_num_t>(kSdMiso));
  gpio_reset_pin(static_cast<gpio_num_t>(kSdSck));

  const gpio_config_t output_config = {
      .pin_bit_mask = (1ULL << kSdCs) | (1ULL << kSdMosi) |
                      (1ULL << kSdSck),
      .mode = GPIO_MODE_OUTPUT,
      .pull_up_en = GPIO_PULLUP_ENABLE,
      .pull_down_en = GPIO_PULLDOWN_DISABLE,
      .intr_type = GPIO_INTR_DISABLE,
  };
  gpio_config(&output_config);

  const gpio_config_t input_config = {
      .pin_bit_mask = 1ULL << kSdMiso,
      .mode = GPIO_MODE_INPUT,
      .pull_up_en = GPIO_PULLUP_ENABLE,
      .pull_down_en = GPIO_PULLDOWN_DISABLE,
      .intr_type = GPIO_INTR_DISABLE,
  };
  gpio_config(&input_config);

  gpio_set_level(static_cast<gpio_num_t>(kSdCs), 1);
  gpio_set_level(static_cast<gpio_num_t>(kSdSck), 0);
  gpio_set_level(static_cast<gpio_num_t>(kSdMosi), 1);
  for (int index = 0; index < 16; ++index) {
    gpio_set_level(static_cast<gpio_num_t>(kSdSck), 0);
    delayMicroseconds(10);
    gpio_set_level(static_cast<gpio_num_t>(kSdSck), 1);
    delayMicroseconds(10);
  }
  gpio_set_level(static_cast<gpio_num_t>(kSdSck), 0);
  delay(20);
}

bool initializeSdSpiBus() {
  if (sd_spi_bus_ready) return true;

  spi_bus_config_t bus_config{};
  bus_config.mosi_io_num = kSdMosi;
  bus_config.miso_io_num = kSdMiso;
  bus_config.sclk_io_num = kSdSck;
  bus_config.quadwp_io_num = -1;
  bus_config.quadhd_io_num = -1;
  bus_config.max_transfer_sz = 32 * 1024;

  const esp_err_t ret = spi_bus_initialize(SPI2_HOST, &bus_config,
                                            SDSPI_DEFAULT_DMA);
  if (ret != ESP_OK && ret != ESP_ERR_INVALID_STATE) return false;
  sd_spi_bus_ready = true;
  // D3's WS2812B input is wired to this bus's MOSI (GPIO42). Use a
  // CS-less SPI device to clear it without stealing GPIO42 from SDSPI.
  spi_device_interface_config_t led_config{};
  led_config.clock_speed_hz = 2400000;
  led_config.spics_io_num = -1;
  led_config.queue_size = 1;
  const esp_err_t led_ret = spi_bus_add_device(SPI2_HOST, &led_config,
                                              &sd_status_led);
  if (led_ret != ESP_OK) {
    Serial.printf("RGB D3 SPI setup failed: %s\n", esp_err_to_name(led_ret));
  }
  return true;
}

void clearSdStatusLed() {
  if (!sd_status_led) return;
  // At 2.4 MHz, 100 encodes a WS2812B zero (0.417 us high / 0.833 us
  // low). Send 24 zero bits with >=300 us of reset-low on both sides.
  // The card's CS is high here, so these MOSI pulses cannot write to it.
  alignas(4) uint8_t frame[204]{};
  for (size_t index = 0; index < 9; index += 3) {
    frame[96 + index] = 0x92;
    frame[97 + index] = 0x49;
    frame[98 + index] = 0x24;
  }
  spi_transaction_t transaction{};
  transaction.length = sizeof(frame) * 8;
  transaction.tx_buffer = frame;
  const esp_err_t ret = spi_device_polling_transmit(sd_status_led, &transaction);
  if (ret != ESP_OK) {
    Serial.printf("RGB D3 clear failed: %s\n", esp_err_to_name(ret));
  } else {
    static bool logged = false;
    if (!logged) {
      Serial.println("RGB D3: cleared while TF bus idle");
      logged = true;
    }
  }
}

esp_err_t traceSdCommand(int slot, sdmmc_command_t *cmd) {
  const esp_err_t ret = sdspi_host_do_transaction(slot, cmd);
  // Do not transmit the D3 LED reset frame from this callback. The SD host
  // owns SPI2 while command and response timing are in progress; a second
  // transaction here can corrupt card initialization and cause CMD52/CMD0
  // timeouts. Clear the LED while the bus is idle, after mounting or before
  // releasing it on the failed-mount path.
  if (!sd_command_trace) return ret;

  const uint32_t opcode = cmd->opcode;
  const bool initialization_poll = opcode == 55 || opcode == 41;
  const bool sampled = (sd_command_trace_sample++ % 100) == 0;
  if (!initialization_poll || ret != ESP_OK || sampled) {
    Serial.printf("TF CMD%lu: err=0x%x rsp=0x%08lx\n",
                  static_cast<unsigned long>(opcode), ret,
                  static_cast<unsigned long>(cmd->response[0]));
  }
  return ret;
}

bool releaseSdSpiBus() {
  if (!sd_spi_bus_ready) return true;
  if (sd_status_led) {
    // Failed SD probing also sends MOSI pulses that can latch a colour in D3.
    // A low GPIO alone does not clear that latched colour; send the LED's
    // black frame before removing its SPI device and releasing the shared pin.
    clearSdStatusLed();
    const esp_err_t ret = spi_bus_remove_device(sd_status_led);
    if (ret != ESP_OK) return false;
    sd_status_led = nullptr;
  }
  const esp_err_t ret = spi_bus_free(SPI2_HOST);
  if (ret == ESP_OK) {
    sd_spi_bus_ready = false;
    // The RGB driver can own GPIO42 safely once SDSPI has released it. Send
    // a real off frame as well as holding the idle pin low: low alone cannot
    // clear a colour already latched by the WS2812B during SD probing.
    Board::clearStatusLed();
  }
  return ret == ESP_OK;
}

bool mountSdAtFrequency(uint32_t frequency) {
  if (!initializeSdSpiBus()) return false;

  sdmmc_host_t host = SDSPI_HOST_DEFAULT();
  host.slot = SPI2_HOST;
  host.max_freq_khz = frequency / 1000;
  host.do_transaction = &traceSdCommand;

  sdspi_device_config_t slot_config = SDSPI_DEVICE_CONFIG_DEFAULT();
  slot_config.host_id = SPI2_HOST;
  slot_config.gpio_cs = static_cast<gpio_num_t>(kSdCs);
  slot_config.gpio_cd = GPIO_NUM_NC;
  slot_config.gpio_wp = GPIO_NUM_NC;
  slot_config.gpio_int = GPIO_NUM_NC;

  esp_vfs_fat_mount_config_t mount_config{};
  mount_config.format_if_mount_failed = false;
  mount_config.max_files = 5;
  mount_config.allocation_unit_size = 16 * 1024;
  mount_config.disk_status_check_enable = false;

  Serial.printf("TF mount attempt: %lu Hz\n",
                static_cast<unsigned long>(frequency));
  sdmmc_card_t *card = nullptr;
  sd_command_trace_sample = 0;
  sd_command_trace = true;
  const esp_err_t ret = esp_vfs_fat_sdspi_mount(
      kSdMountPoint, &host, &slot_config, &mount_config, &card);
  sd_command_trace = false;
  if (ret != ESP_OK || card == nullptr) {
    Serial.printf("TF mount failed: %s\n", esp_err_to_name(ret));
    if (card != nullptr) esp_vfs_fat_sdcard_unmount(kSdMountPoint, card);
    return false;
  }
  clearSdStatusLed();
  return true;
}

bool adoptSdStorage() {
  // Keep the wallpaper that was installed before the card was inserted.
  String hash;
  File hash_file = LittleFS.open(kHashPath, "r");
  if (hash_file) {
    hash = hash_file.readString();
    hash_file.close();
    hash.trim();
  }

  VFSImpl *implementation = new VFSImpl();
  implementation->mountpoint(kSdMountPoint);
  sd_storage = new fs::FS(fs::FSImplPtr(implementation));
  storage = sd_storage;

  xSemaphoreTake(storage_mutex, portMAX_DELAY);
  using_sd = true;
  xSemaphoreGive(storage_mutex);

  if (validHash(hash) && !storage->exists(kPackagePath) && !storage->exists(kPreviousPath)) {
    const bool copied = copyFile(LittleFS, *storage, kPackagePath, kTemporaryPath) &&
                        validatePackage(*storage, kTemporaryPath);
    if (copied) {
      storage->remove(kPackagePath);
      if (!storage->rename(kTemporaryPath, kPackagePath)) {
        storage->remove(kTemporaryPath);
        hash = "";
      } else {
        File hash_file = storage->open(kHashPath, "w");
        if (hash_file) {
          hash_file.print(hash);
          hash_file.close();
        } else {
          hash = "";
        }
      }
    } else {
      hash = "";
    }
  }

  xSemaphoreTake(storage_mutex, portMAX_DELAY);
  installed_hash = hash;
  asset_revision.fetch_add(1);
  xSemaphoreGive(storage_mutex);
  uint64_t total_bytes = 0;
  uint64_t free_bytes = 0;
  esp_vfs_fat_info(kSdMountPoint, &total_bytes, &free_bytes);
  Serial.printf("Wallpaper storage: TF card, size=%llu MB\n",
                static_cast<unsigned long long>(total_bytes / 1024 / 1024));
  return true;
}

bool tryMountSd() {
  if (using_sd) return true;

  const uint32_t frequencies[] = {kSdFrequency, kSdProbingFrequency};
  for (uint8_t round = 0; round < kSdRetryRounds; ++round) {
    // gpio_reset_pin() disconnects the SPI signal routing. Release the old
    // bus before GPIO preparation so initializeSdSpiBus() reconnects MOSI
    // and SCK on every retry, including the LED's CS-less SPI device.
    if (!releaseSdSpiBus()) return false;
    prepareSdGpios();
    for (uint32_t frequency : frequencies) {
      if (mountSdAtFrequency(frequency)) return adoptSdStorage();
      delay(kSdRetryFrequencyDelayMs);
    }
    delay(kSdRetryRoundDelayMs);
  }

  releaseSdSpiBus();
  return false;
}

// The committed list only references complete, hash-checked files. Keep its
// predecessor until the replacement has been renamed into place on FAT.
String readManifest(const char *path) {
  if (!storage->exists(path)) return "";
  File file = storage->open(path, "r");
  if (file) file.setBufferSize(512);
  if (!file || file.size() > kMaxManifestBytes) return "";
  return file.readString();
}

void selectLocked(const String &hash) {
  if (installed_hash == hash) return;
  closePlaybackFileLocked();
  installed_hash = hash;
  asset_revision.fetch_add(1);
  last_library_switch = millis();
}

void followDesktopLocked(const String &hash) {
  if (hash != desktop_selection && pinned_hash.isEmpty()) selectLocked(hash);
  desktop_selection = hash;
}

// The active desktop selection can be outside its rotation list.
int selectedAlbumIndex() {
  for (size_t i = 0; i < library.items.size(); ++i)
    if (library.items[i].hash == library.selected.hash) return i;
  return library.items.size();
}

int albumCount() {
  return library.items.size() + (!library.selected.hash.isEmpty() &&
         selectedAlbumIndex() == int(library.items.size()) ? 1 : 0);
}

const String &albumHash(int index) {
  return index < int(library.items.size()) ? library.items[index].hash : library.selected.hash;
}

int playingIndex(int count) {
  for (int i = 0; i < count; ++i) if (albumHash(i) == installed_hash) return i;
  return 0;
}

bool pinLocked(const String &hash) {
  if (hash.isEmpty()) {
    if (storage->exists(kPinPath) && !storage->remove(kPinPath)) return false;
  } else if (!writeHash(kPinPath, hash)) return false;
  pinned_hash = hash;
  last_library_switch = millis();
  return true;
}

bool manualSelectLocked(const String &hash) {
  if (hash.isEmpty() || !library.contains(hash)) return false;
  if (!pinned_hash.isEmpty() && pinned_hash != hash && !pinLocked(hash)) return false;
  selectLocked(hash);
  last_library_switch = millis();
  return true;
}

void swipeAlbum(int step) {
  xSemaphoreTake(storage_mutex, portMAX_DELAY);
  const int count = albumCount();
  if (!sync_in_progress.load() && count > 1) {
    const int next = (playingIndex(count) + count + step) % count;
    if (manualSelectLocked(albumHash(next)))
      Serial.printf("WALLPAPER_ALBUM,swipe=%d,hash=%s\n", step, installed_hash.c_str());
  }
  xSemaphoreGive(storage_mutex);
}

void albumGesture(lv_event_t *event) {
  if (lv_event_get_target(event) != view || AlbumView::visible()) return;
  lv_indev_t *input = lv_indev_get_act();
  if (!input) return;
  const auto code = lv_event_get_code(event);
  lv_point_t point;
  lv_indev_get_point(input, &point);
  if (code == LV_EVENT_PRESSED) {
    contact_down = true;
    press_point = point;
    contact_moved = long_handled = false;
    return;
  }
  if (!contact_down) return;
  const int dx = point.x - press_point.x, dy = point.y - press_point.y;
  if (abs(dx) > 14 || abs(dy) > 14) contact_moved = true;
  if (code == LV_EVENT_LONG_PRESSED && !contact_moved) {
    long_handled = true;
    contact_down = false;
    lv_indev_wait_release(input);
    AlbumView::show(view, -1);
  } else if (code == LV_EVENT_PRESS_LOST) {
    contact_down = false;
  } else if (code == LV_EVENT_RELEASED) {
    contact_down = false;
    if (!long_handled && abs(dx) >= 48 && abs(dx) > abs(dy) * 3 / 2)
      swipeAlbum(dx < 0 ? 1 : -1);
    else if (!long_handled && !contact_moved && exit_album) {
      if (PetVisit::dismissAt(press_point.x, press_point.y)) return;
      Serial.println("WALLPAPER_ALBUM,tap=home");
      Navigation::back(event);
    }
  }
}

void activateLibraryLocked(OfflinePlaylist &&plan, const String &revision) {
  const bool was_legacy = library_revision.isEmpty();
  library = std::move(plan);
  library_revision = revision;
  if (!pinned_hash.isEmpty() && (library.selected.hash.isEmpty() || !library.contains(pinned_hash))) {
    pinned_hash = "";
    storage->remove(kPinPath);
  }
  if (!pinned_hash.isEmpty()) selectLocked(pinned_hash);
  else if (was_legacy || installed_hash.isEmpty() || !library.contains(installed_hash)) selectLocked(library.selected.hash);
  followDesktopLocked(library.selected.hash);
  if (was_legacy) asset_revision.fetch_add(1);  // Same hash, new storage path.
  last_library_switch = millis();
}

bool cachedSizeMatches(const LibraryAsset &asset) {
  if (asset.hash.isEmpty()) return true;
  const String path = cachePath(asset.hash);
  if (!storage->exists(path)) return false;
  File file = storage->open(path, "r");
  return file && file.size() == asset.size;
}

void restoreLibrary() {
  for (const char *path : {kManifest, kOldManifest}) {
    const String manifest = readManifest(path);
    OfflinePlaylist plan;
    if (!plan.parse(manifest) || !cachedSizeMatches(plan.selected) ||
        !std::all_of(plan.items.begin(), plan.items.end(), cachedSizeMatches)) continue;
    if (path == kOldManifest) {
      storage->remove(kManifest);
      if (!storage->rename(kOldManifest, kManifest)) continue;
    }
    activateLibraryLocked(std::move(plan), manifestDigest(manifest));
    Serial.printf("WALLPAPER_LIBRARY,restored=%u,minutes=%u\n", unsigned(library.items.size()), library.minutes);
    break;
  }
}

bool ensureCached(const String &host, uint16_t port, const LibraryAsset &asset) {
  if (asset.hash.isEmpty()) return true;
  const String path = cachePath(asset.hash);
  if (cachedSizeMatches(asset)) {
    Serial.printf("WALLPAPER_LIBRARY,cached=%s,bytes=%u\n", asset.hash.c_str(), unsigned(asset.size));
    return true;
  }
  if (storage->exists(path) && !storage->remove(path)) return false;
  uint64_t total = 0, free = 0;
  if (esp_vfs_fat_info(kSdMountPoint, &total, &free) != ESP_OK || free < asset.size + 4096) return false;
  storage->remove(kAssetTemp);
  if (!download(host, port, asset.hash, asset.size, true) ||
      !validatePackage(*storage, kAssetTemp) || !storage->rename(kAssetTemp, path)) return false;
  Serial.printf("WALLPAPER_LIBRARY,downloaded=%s,bytes=%u\n", asset.hash.c_str(), unsigned(asset.size));
  return true;
}

void pruneCache(const OfflinePlaylist &plan) {
  File dir = storage->open(kLibraryDir);
  while (File file = dir.openNextFile()) {
    const String name = file.name();
    const String hash = name.substring(0, 64);
    if (file.isDirectory() || name.length() != 68 || !name.endsWith(".azw") ||
        !validHash(hash) || plan.contains(hash)) continue;
    file.close();
    storage->remove(String(kLibraryDir) + "/" + name);
  }
}

}  // namespace

bool begin() {
  void *decoder_memory = heap_caps_malloc(sizeof(JPEGDEC),
      MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  if (!decoder_memory) {
    Serial.println("Wallpaper SIMD decoder allocation failed");
    return false;
  }
  jpeg_decoder = new (decoder_memory) JPEGDEC();
  storage_mutex = xSemaphoreCreateMutex();
  if (!storage_mutex) {
    Serial.println("Wallpaper storage unavailable");
    return false;
  }

  if (!tryMountSd()) {
    if (!LittleFS.begin(true)) {
      Serial.println("Wallpaper storage unavailable");
      return false;
    }
    storage = &LittleFS;
    Serial.printf("Wallpaper storage: LittleFS, size=%u KB\n",
                  static_cast<unsigned>(LittleFS.totalBytes() / 1024));
    Serial.println("TF card not detected; power-cycle with the card inserted");
  }
  if (!restorePrevious()) return false;
  storage->remove(kTemporaryPath);
  storage->remove(kPreviousHash);
  filesystem_ready = true;
  File hash_file = storage->open(kHashPath, "r");
  installed_hash = hash_file ? hash_file.readString() : "";
  hash_file.close();
  installed_hash.trim();
  if (!validHash(installed_hash) ||
      !validatePackage(*storage, kPackagePath)) {
    installed_hash = "";
    storage->remove(kPackagePath);
    storage->remove(kHashPath);
  }
  if (using_sd) {
    legacy_tf_hash = installed_hash;
    pinned_hash = readManifest(kPinPath);
    if (!validHash(pinned_hash)) pinned_hash = "";
    restoreLibrary();
    TouchExtras::mount(*storage);
  }
  updateReplacementLimit();
  if (using_sd) clearSdStatusLed();
  return true;
}

void createView(lv_obj_t *parent, lv_event_cb_t exit_callback) {
  pixels = static_cast<uint8_t *>(heap_caps_malloc(
      kPixelBufferSize, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  descriptor.header.always_zero = 0;
  descriptor.header.w = kWidth;
  descriptor.header.h = kHeight;
  descriptor.header.cf = LV_IMG_CF_TRUE_COLOR;
  descriptor.data_size = kPixelBufferSize;
  descriptor.data = pixels;

  view = lv_obj_create(parent);
  lv_obj_set_pos(view, 0, 0);
  lv_obj_set_size(view, kWidth, kHeight);
  lv_obj_set_style_pad_all(view, 0, 0);
  lv_obj_set_style_border_width(view, 0, 0);
  lv_obj_set_style_radius(view, 0, 0);
  lv_obj_set_style_bg_color(view, lv_color_hex(0x000000), 0);
  lv_obj_clear_flag(view, LV_OBJ_FLAG_SCROLLABLE);
  exit_album = exit_callback;
  lv_obj_clear_flag(view, LV_OBJ_FLAG_GESTURE_BUBBLE);
  lv_obj_add_flag(view, LV_OBJ_FLAG_PRESS_LOCK);
  lv_obj_add_event_cb(view, albumGesture, LV_EVENT_ALL, nullptr);
  image = lv_img_create(view);
  lv_obj_set_pos(image, 0, 0);
  lv_obj_clear_flag(image, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_SCROLLABLE);
  empty_label = lv_label_create(view);
  lv_label_set_text(empty_label, "NO WALLPAPER\n\nTAP TO RETURN");
  lv_obj_set_style_text_align(empty_label, LV_TEXT_ALIGN_CENTER, 0);
  lv_obj_set_style_text_color(empty_label, lv_color_hex(0x64748B), 0);
  lv_obj_center(empty_label);
  lv_obj_add_flag(view, LV_OBJ_FLAG_HIDDEN);
}

void setDesktopWallpaperSelected(bool selected) {
  desktop_confirmed_empty.store(!selected);
}

OpenResult show(OpenMode mode) {
  if (!view) return OpenResult::Unavailable;
  const uint32_t revision = asset_revision.load();
  if (mode != OpenMode::Diagnostic && sync_in_progress.load()) return OpenResult::Syncing;
  if (mode == OpenMode::Idle) {
    // An empty installation can only become playable after a sync. For
    // transient read/decode failures, reuse the playback retry deadline.
    if (revision == shown_asset_revision &&
        (!playback_needs_reload || static_cast<int32_t>(millis() - next_frame_due) < 0)) {
      return OpenResult::Waiting;
    }
  }
  shown_asset_revision = revision;
  const bool loaded = loadFirstFrame();
  updateEmptyState(loaded);
  if (!loaded && mode != OpenMode::Diagnostic) {
    if (sync_in_progress.load()) return OpenResult::Syncing;
    if (!filesystem_ready || !pixels || playback_needs_reload) return OpenResult::Unavailable;
    return desktop_confirmed_empty.load() ? OpenResult::Empty : OpenResult::Waiting;
  }
  open_mode = mode;
  is_active = true;
  lv_obj_clear_flag(view, LV_OBJ_FLAG_HIDDEN);
  lv_obj_move_foreground(view);
  lv_obj_invalidate(view);
  Navigation::enter(view, [] { if (exit_album) exit_album(nullptr); else hide(); });
  return OpenResult::Opened;
}

void hide() {
  if (!view || !is_active) return;
  Navigation::remove(view);
  is_active = false;
  contact_down = false;
  AlbumView::hide();
  shown_asset_revision = UINT32_MAX;
  setDirectPresentation(false);
  if (storage_mutex) {
    xSemaphoreTake(storage_mutex, portMAX_DELAY);
    closePlaybackFileLocked();
    xSemaphoreGive(storage_mutex);
  }
  lv_obj_add_flag(view, LV_OBJ_FLAG_HIDDEN);
  lv_obj_invalidate(lv_scr_act());
}

bool active() {
  return is_active;
}

bool directPresentation() { return direct_presentation; }

String currentHash() {
  if (!storage_mutex) return "";
  xSemaphoreTake(storage_mutex, portMAX_DELAY);
  const String value = installed_hash;
  xSemaphoreGive(storage_mutex);
  return value;
}

const char *storageKind() {
  if (!filesystem_ready) return "unavailable";
  return using_sd ? "tf" : "flash";
}

size_t packageLimit() {
  return replacement_limit.load();
}

void refresh() {
  if (!is_active || !view) return;
  if (Navigation::offset || Navigation::dragging) {
    // Hand the last direct frame back to LVGL for a reversible edge drag.
    // Stills already have a pristine copy in pixels.
    if (direct_presentation) {
      if (frame_count > 1 && pixels) {
        const auto *front = static_cast<const uint16_t *>(Board::currentFrameBuffer());
        DisplayPixels::writeArea(front, reinterpret_cast<uint16_t *>(pixels), kWidth,
                                 {0, 0, 479, 479}, (360 - Board::currentFrameBufferRotation()) % 360);
        lv_img_cache_invalidate_src(&descriptor);
        lv_img_set_src(image, &descriptor);
      }
      setDirectPresentation(false);
    }
    next_frame_due = millis() + frame_delay_ms;
    return;
  }
  if (sync_in_progress.load()) return;
  if (AlbumView::visible()) {
    AlbumView::refresh();
    return;
  }
  if (contact_down) return;
  static uint32_t last_check = 0;
  const uint32_t now = millis();
  if (using_sd && now - last_check >= 1000) {
    last_check = now;
    if (now - last_library_contact.load() > 20000 && xSemaphoreTake(storage_mutex, 0) == pdTRUE) {
      if (!sync_in_progress.load() && pinned_hash.isEmpty() && library.minutes &&
          now - last_library_switch >= library.minutes * 60000UL) {
        selectLocked(library.next(installed_hash));
      }
      xSemaphoreGive(storage_mutex);
    }
  }
  const uint32_t current_revision = asset_revision.load();
  if (shown_asset_revision != current_revision) {
    shown_asset_revision = current_revision;
    const bool loaded = loadFirstFrame();
    if (!loaded && open_mode != OpenMode::Diagnostic) {
      hide();
      return;
    }
    updateEmptyState(loaded);
    return;
  }
  if (playback_needs_reload) {
    if (static_cast<int32_t>(millis() - next_frame_due) >= 0 &&
        loadFirstFrame()) updateEmptyState(true);
    return;
  }
  if (frame_count == 1) {
    const bool moved = PetVisit::advance(now);
    if (!PetVisit::visible()) {
      setDirectPresentation(false);
      return;
    }
    if (!moved && Board::rotation() == Board::currentFrameBufferRotation()) return;
    // The retained still image stays pristine underneath the visiting cat.
    auto *target = static_cast<uint16_t *>(Board::currentFrameBuffer() == Board::frameBuffer(0)
                                              ? Board::frameBuffer(1) : Board::frameBuffer(0));
    if (target) {
      Board::copyDrawAreaToFrameBuffer(pixels, target, 0, 0, kWidth - 1, kHeight - 1);
      PetVisit::draw(target, Board::rotation());
      setDirectPresentation(true);
      Board::presentFrameBuffer(target);
    }
  }
  if (frame_count < 2 || frame_delay_ms == 0) return;
  const uint32_t clock_now = millis();
  if (static_cast<int32_t>(clock_now - next_frame_due) < 0) {
    // Use the existing compressed PSRAM buffer to read ahead between frames.
    // Do not wait behind a download or touch the visible/LVGL pixel buffers.
    if (xSemaphoreTake(storage_mutex, 0) == pdTRUE) {
      if (!sync_in_progress.load() &&
          shown_asset_revision == asset_revision.load()) {
        const uint16_t upcoming = (frame_index + 1) % frame_count;
        const bool needs_read = cached_frame_index != upcoming;
        // A failed read is retried on the deadline, not every 5 ms.
        if (needs_read && cached_frame_index != UINT16_MAX) {
          prepareFrameLocked(upcoming);
          if (using_sd) clearSdStatusLed();
        }
      }
      xSemaphoreGive(storage_mutex);
    }
    return;
  }

  const PlaybackStep step = playbackStep(frame_index, frame_count,
                                         frame_delay_ms, next_frame_due,
                                         clock_now);
  const uint16_t next_index = step.index;
  const uint32_t decode_started = millis();
  xSemaphoreTake(storage_mutex, portMAX_DELAY);
  const bool revision_unchanged = shown_asset_revision == asset_revision.load();
  const bool playback_allowed = !sync_in_progress.load() &&
                                revision_unchanged;
  const bool output_ready = pixels != nullptr;
  const bool needs_read = cached_frame_index != next_index;
  const bool positioned = playback_allowed && output_ready &&
                          prepareFrameLocked(next_index);
  const bool loaded = positioned &&
                      decodePreparedFrame(true, animation_source_width);
  if (using_sd && needs_read) clearSdStatusLed();
  xSemaphoreGive(storage_mutex);
  // sync() may have started after the fast check at the top of refresh(). In
  // that case it owns the storage transition; leave the last completed frame
  // visible and let the asset revision reload the new file after commit.
  if (sync_in_progress.load() ||
      shown_asset_revision != asset_revision.load()) return;
  // LVGL is the sole owner of panel buffers and scan-boundary presentation.
  const bool presented = loaded;
  if (!presented) {
    const uint32_t now = millis();
    if (now - last_recovery_log >= 2000) {
      Serial.printf(
          "WALLPAPER_PLAYBACK,recover=1,frame=%u,offset=%lu,storage=%s\n",
          static_cast<unsigned>(next_index),
          static_cast<unsigned long>(next_frame_offset), storageKind());
      last_recovery_log = now;
    }
    if (loadFirstFrame()) {
      updateEmptyState(true);
    } else {
      next_frame_due = now + 500;
    }
    return;
  }
  frame_index = next_index;

  const uint32_t decode_ms = millis() - decode_started;
  playback_decode_total_ms += decode_ms;
  playback_decode_max_ms = max(playback_decode_max_ms, decode_ms);
  playback_decode_samples++;
  jpeg_total_us += last_jpeg_us;
  expand_total_us += last_expand_us;
  present_total_us += last_present_us;
  playback_skipped_frames += step.skipped;

  // Keep the animation on its original clock. Decode and flash I/O time should
  // consume the current frame's budget instead of being added to every frame.
  next_frame_due = step.next_due;

  if (step.wrapped && playback_decode_samples > 0) {
    Serial.printf(
        "WALLPAPER_PLAYBACK,loop=1,frames=%u,delay=%u,decode_avg_ms=%lu,decode_max_ms=%lu,skipped=%lu,fps_x100=%lu,jpeg_us=%lu,expand_us=%lu,present_us=%lu,storage=%s\n",
        static_cast<unsigned>(frame_count),
        static_cast<unsigned>(frame_delay_ms),
        static_cast<unsigned long>(playback_decode_total_ms /
                                   playback_decode_samples),
        static_cast<unsigned long>(playback_decode_max_ms),
        static_cast<unsigned long>(playback_skipped_frames),
        static_cast<unsigned long>(static_cast<uint32_t>(playback_decode_samples) *
            100000UL / max(1UL, millis() - playback_loop_started)),
        static_cast<unsigned long>(jpeg_total_us / playback_decode_samples),
        static_cast<unsigned long>(expand_total_us / playback_decode_samples),
        static_cast<unsigned long>(present_total_us / playback_decode_samples), storageKind());
    playback_decode_total_ms = 0;
    playback_decode_max_ms = 0;
    playback_decode_samples = 0;
    playback_loop_started = millis();
    jpeg_total_us = expand_total_us = present_total_us = 0;
    playback_skipped_frames = 0;
  }
}

bool albumChanged() {
  return !sync_in_progress.load() && shown_asset_revision != asset_revision.load();
}

// While playback is paused the 480x480 buffer has room for four 240x240
// previews. Reserve slot 2 for the shelf underneath the two picker images.
static void readPreviewLocked(AlbumTile &tile, int index, int slot) {
  tile.hash = albumHash(index);
  tile.selected = tile.hash == installed_hash;
  File file = storage->open(cachePath(tile.hash), "r");
  if (file) file.setBufferSize(512);
  uint16_t frames, delay, width;
  if (!jpeg_decoder || !readHeader(file, frames, delay, width) || !readCompressedFrame(file)) return;
  tile.animated = frames > 1;
  if (!jpeg_decoder->openRAM(compressed, compressed_size, jpegWrite)) return;
  const uint16_t side = width / 2;
  auto *buffer = reinterpret_cast<uint16_t *>(pixels) + slot * (kWidth/2) * (kHeight/2);
  JpegDecodeState state{buffer, side, false, 0};
  jpeg_decoder->setPixelType(RGB565_LITTLE_ENDIAN);
  jpeg_decoder->setUserPointer(&state);
  const bool decoded = jpeg_decoder->getWidth() == width && jpeg_decoder->getHeight() == width &&
                       jpeg_decoder->decode(0, 0, JPEG_SCALE_HALF);
  jpeg_decoder->close();
  if (!decoded) return;
  tile.preview.header.cf = LV_IMG_CF_TRUE_COLOR;
  tile.preview.header.w = tile.preview.header.h = side;
  tile.preview.data = reinterpret_cast<uint8_t *>(buffer);
  tile.preview.data_size = side * side * 2;
}

bool readAlbumCover(AlbumTile &cover, int &count, uint32_t &revision) {
  if (is_active || !using_sd || !pixels || !storage_mutex || sync_in_progress.load() ||
      revision == asset_revision.load() || xSemaphoreTake(storage_mutex, 0) != pdTRUE) return false;
  if (sync_in_progress.load()) {
    xSemaphoreGive(storage_mutex);
    return false;
  }
  revision = asset_revision.load();
  count = library_revision.isEmpty() ? 0 : albumCount();
  cover = AlbumTile{};
  if (count) {
    readPreviewLocked(cover, playingIndex(count), 2);
    clearSdStatusLed();
  }
  xSemaphoreGive(storage_mutex);
  return true;
}

bool readAlbumPage(int page_number, AlbumPage &page) {
  if (!pixels || !storage_mutex) return false;
  if (sync_in_progress.load()) {
    // A long press should still respond during a download. The picker will
    // load the newly committed library once the writer releases storage.
    if (!is_active || AlbumView::visible()) return false;
    page.syncing = true;
    shown_asset_revision = UINT32_MAX;
    setDirectPresentation(false);
    lv_obj_add_flag(image, LV_OBJ_FLAG_HIDDEN);
    return true;
  }
  xSemaphoreTake(storage_mutex, portMAX_DELAY);
  if (sync_in_progress.load()) {
    xSemaphoreGive(storage_mutex);
    return false;
  }
  closePlaybackFileLocked();
  setDirectPresentation(false);
  lv_obj_add_flag(image, LV_OBJ_FLAG_HIDDEN);
  page.count = using_sd && !library_revision.isEmpty() ? albumCount() : 0;
  page.current = playingIndex(page.count);
  page.first = !page.count || page_number < 0 ? (page.current / 2) * 2 :
               constrain(page_number, 0, (page.count - 1) / 2) * 2;
  page.pinned = !pinned_hash.isEmpty();
  for (int i = 0; i < 2 && page.first + i < page.count; ++i)
    readPreviewLocked(page.tiles[i], page.first + i, i);
  shown_asset_revision = asset_revision.load();
  if (using_sd) clearSdStatusLed();
  xSemaphoreGive(storage_mutex);
  return true;
}

void resumeAlbumPlayback() {
  AlbumView::hide();
  shown_asset_revision = UINT32_MAX;
}

bool chooseAlbumTile(const String &hash) {
  if (sync_in_progress.load()) return false;
  xSemaphoreTake(storage_mutex, portMAX_DELAY);
  const bool chosen = !sync_in_progress.load() && shown_asset_revision == asset_revision.load() &&
                      manualSelectLocked(hash);
  xSemaphoreGive(storage_mutex);
  if (chosen) {
    Serial.printf("WALLPAPER_ALBUM,chosen=%s\n", hash.c_str());
    resumeAlbumPlayback();
  }
  return chosen;
}

bool toggleAlbumPin() {
  if (sync_in_progress.load()) return false;
  xSemaphoreTake(storage_mutex, portMAX_DELAY);
  const bool ok = !sync_in_progress.load() && shown_asset_revision == asset_revision.load() &&
      !installed_hash.isEmpty() &&
      pinLocked(pinned_hash.isEmpty() ? installed_hash : String());
  if (ok) Serial.printf("WALLPAPER_ALBUM,pinned=%d,hash=%s\n", !pinned_hash.isEmpty(), installed_hash.c_str());
  xSemaphoreGive(storage_mutex);
  if (ok) resumeAlbumPlayback();
  return ok;
}

bool hasOfflineLibrary() {
  if (!filesystem_ready || !using_sd) return false;
  xSemaphoreTake(storage_mutex, portMAX_DELAY);
  const bool enabled = !library_revision.isEmpty();
  xSemaphoreGive(storage_mutex);
  return enabled;
}

bool useCachedSelection(const String &hash) {
  if (!filesystem_ready || !using_sd || hash.isEmpty()) return false;
  xSemaphoreTake(storage_mutex, portMAX_DELAY);
  const bool known = !library_revision.isEmpty() && library.contains(hash);
  if (known) {
    followDesktopLocked(hash);
    last_library_contact.store(millis());
  }
  xSemaphoreGive(storage_mutex);
  return known;
}

bool libraryCurrent(const String &revision) {
  if (!filesystem_ready || !using_sd || !validHash(revision)) return false;
  last_library_contact.store(millis());
  xSemaphoreTake(storage_mutex, portMAX_DELAY);
  const bool current = library_revision == revision;
  if (current) followDesktopLocked(library.selected.hash);
  xSemaphoreGive(storage_mutex);
  return current;
}

static String fetchManifest(const String &host, uint16_t port) {
  WiFiClient client;
  HTTPClient http;
  http.setReuse(false);
  http.setTimeout(5000);
  if (!http.begin(client, "http://" + host + ":" + String(port) + "/v1/wallpaper/library") ||
      http.GET() != 200 || http.getSize() <= 0 || http.getSize() > kMaxManifestBytes) return "";
  return http.getString();
}

bool syncMemories(const String &host, uint16_t port, const String &token, const String &hash, size_t size) {
  if (!TouchExtras::available() || token.isEmpty() || !validHash(hash) ||
      size < 6 || size > 1500000 || sync_in_progress.exchange(true)) return false;
  xSemaphoreTake(storage_mutex, portMAX_DELAY);
  closePlaybackFileLocked();
  xSemaphoreGive(storage_mutex);
  const bool ok = download(host,port,hash,size,true,token) && TouchExtras::installMemories(hash);
  storage->remove(TouchExtras::kMemoryTemp);
  asset_revision.fetch_add(1);
  clearSdStatusLed();
  sync_in_progress.store(false);
  Serial.printf("TOUCH_MEMORY,synced=%d,count=%d\n",ok,TouchExtras::memoryCount());
  return ok;
}

bool syncLibrary(const String &host, uint16_t port, const String &revision) {
  const String manifest = fetchManifest(host, port);
  OfflinePlaylist plan;
  if (manifestDigest(manifest) != revision || !plan.parse(manifest) ||
      (!storage->exists(kLibraryDir) && !storage->mkdir(kLibraryDir))) return false;
  if (sync_in_progress.exchange(true)) return false;
  xSemaphoreTake(storage_mutex, portMAX_DELAY);
  closePlaybackFileLocked();
  xSemaphoreGive(storage_mutex);
  bool ok = ensureCached(host, port, plan.selected);
  for (const auto &asset : plan.items) {
    if (!ok) break;
    if (asset.hash != plan.selected.hash) ok = ensureCached(host, port, asset);
  }
  if (ok) {
    ok = writeHash(kNewManifest, manifest);
    if (ok && storage->exists(kManifest)) {
      storage->remove(kOldManifest);
      ok = storage->rename(kManifest, kOldManifest);
    }
    if (ok) ok = storage->rename(kNewManifest, kManifest);
    if (!ok && !storage->exists(kManifest) && storage->exists(kOldManifest))
      storage->rename(kOldManifest, kManifest);
  }
  if (ok) {
    storage->remove(kOldManifest);
    pruneCache(plan);
  }
  storage->remove(kAssetTemp);
  xSemaphoreTake(storage_mutex, portMAX_DELAY);
  if (ok) activateLibraryLocked(std::move(plan), revision);
  asset_revision.fetch_add(1);
  updateReplacementLimit();
  clearSdStatusLed();
  xSemaphoreGive(storage_mutex);
  sync_in_progress.store(false);
  Serial.printf("WALLPAPER_LIBRARY,committed=%d,revision=%s\n", ok, revision.c_str());
  return ok;
}

bool sync(const String &host, uint16_t port, const String &sha256,
          size_t size) {
  if (!filesystem_ready || host.isEmpty()) return false;
  // Older desktops only publish a single wallpaper. Restore that storage
  // layout while retaining the cached files for the next capable desktop.
  if (hasOfflineLibrary()) {
    xSemaphoreTake(storage_mutex, portMAX_DELAY);
    storage->remove(kOldManifest);
    const bool removed = !storage->exists(kManifest) || storage->remove(kManifest);
    if (removed) {
      closePlaybackFileLocked();
      library = OfflinePlaylist{};
      library_revision = "";
      desktop_selection = pinned_hash = "";
      storage->remove(kPinPath);
      File hash_file = storage->open(kHashPath, "r");
      installed_hash = hash_file ? hash_file.readString() : String();
      if (!storage->exists(kPackagePath)) installed_hash = "";
      asset_revision.fetch_add(1);
    }
    xSemaphoreGive(storage_mutex);
    if (!removed) return false;
  }
  if (sha256.isEmpty() && size == 0) {
    if (currentHash().isEmpty()) return true;
    if (sync_in_progress.exchange(true)) return false;
    xSemaphoreTake(storage_mutex, portMAX_DELAY);
    closePlaybackFileLocked();
    storage->remove(kPackagePath);
    storage->remove(kHashPath);
    installed_hash = "";
    legacy_tf_hash = "";
    updateReplacementLimit();
    asset_revision.fetch_add(1);
    if (using_sd) clearSdStatusLed();
    xSemaphoreGive(storage_mutex);
    sync_in_progress.store(false);
    return true;
  }
  if (!validHash(sha256) || size < kHeaderSize + 8 ||
      size > maxPackageSize()) {
    Serial.printf("WALLPAPER_SYNC,rejected=package,size=%u,limit=%u,storage=%s\n",
                  static_cast<unsigned>(size),
                  static_cast<unsigned>(maxPackageSize()), storageKind());
    return false;
  }
  if (currentHash() == sha256) return true;
  if (sync_in_progress.exchange(true)) return false;

  const auto fail = [&]() {
    xSemaphoreTake(storage_mutex, portMAX_DELAY);
    storage->remove(kTemporaryPath);
    asset_revision.fetch_add(1);
    if (using_sd) clearSdStatusLed();
    xSemaphoreGive(storage_mutex);
    sync_in_progress.store(false);
    return false;
  };

  Serial.printf("WALLPAPER_SYNC,start,size=%u\n", static_cast<unsigned>(size));
  if (!download(host, port, sha256, size) ||
      !validatePackage(*storage, kTemporaryPath)) {
    Serial.println("WALLPAPER_SYNC,ok=0,stage=transfer");
    return fail();
  }
  xSemaphoreTake(storage_mutex, portMAX_DELAY);
  closePlaybackFileLocked();
  const bool had_previous = !installed_hash.isEmpty();
  const bool staged = !had_previous ||
      (writeHash(kPreviousHash, installed_hash) && storage->rename(kPackagePath, kPreviousPath));
  bool committed = staged && storage->rename(kTemporaryPath, kPackagePath) &&
                   writeHash(kHashPath, sha256);
  if (committed && had_previous) committed = storage->remove(kPreviousPath);
  if (committed) {
    installed_hash = sha256;
    if (using_sd) legacy_tf_hash = sha256;
    storage->remove(kPreviousHash);
  } else if (!restorePrevious()) {
    filesystem_ready = false;
  } else if (!had_previous) {
    storage->remove(kPackagePath);
    storage->remove(kHashPath);
  }
  storage->remove(kTemporaryPath);
  updateReplacementLimit();
  asset_revision.fetch_add(1);
  if (using_sd) clearSdStatusLed();
  xSemaphoreGive(storage_mutex);
  Serial.printf("WALLPAPER_SYNC,ok=%d,size=%u,storage=%s,stack_free=%u\n",
                committed ? 1 : 0, static_cast<unsigned>(size),
                using_sd ? "tf" : "flash",
                static_cast<unsigned>(uxTaskGetStackHighWaterMark(nullptr)));
  sync_in_progress.store(false);
  return committed;
}

}  // namespace Wallpaper
