#pragma once

#include <cstdint>
#include <cstring>

namespace ConfigStorage {

// Fixed-size, NUL-terminated fields are measured in bytes, including UTF-8
// SSIDs. A new format must use different NVS keys.
struct Record {
  char ssid[33];
  char password[64];
  char host[16];
  char token[129];
  uint16_t port;

  bool terminated() const {
    return !ssid[32] && !password[63] && !host[15] && !token[128];
  }
};
static_assert(sizeof(Record) == 244);

constexpr char kActive[] = "cfg-active";
constexpr const char *kSlots[] = {"cfg-a-v1", "cfg-b-v1"};

template <typename Store>
bool read(Store &store, Record &record) {
  const uint8_t slot = store.getUChar(kActive, 2);
  return slot < 2 &&
         store.getBytes(kSlots[slot], &record, sizeof(record)) == sizeof(record) &&
         record.terminated();
}

// A failed write, interrupted save or failed verification must never
// replace the previous working configuration with a partial one.
template <typename Store>
bool save(Store &store, const Record &record) {
  if (!record.terminated()) return false;
  const uint8_t active = store.getUChar(kActive, 2);
  if (active > 1 && store.isKey(kActive)) return false;
  const uint8_t next = active == 0 ? 1 : 0;
  Record verified{};
  if (store.putBytes(kSlots[next], &record, sizeof(record)) != sizeof(record) ||
      store.getBytes(kSlots[next], &verified, sizeof(verified)) != sizeof(verified) ||
      std::memcmp(&verified, &record, sizeof(record)) != 0) return false;
  return store.putUChar(kActive, next) == 1;
}

}  // namespace ConfigStorage
