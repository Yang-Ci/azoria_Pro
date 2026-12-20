#include <cassert>
#include <cstring>
#include <initializer_list>
#include "services/config_storage.h"

using ConfigStorage::Record;

struct FakePreferences {
  int active = -1;
  Record data[2]{};
  bool fail_write = false;
  bool fail_commit = false;
  bool corrupt_read = false;

  bool isKey(const char *) const { return active != -1; }
  uint8_t getUChar(const char *, uint8_t fallback) const {
    return active == -1 ? fallback : active;
  }
  size_t putUChar(const char *, uint8_t value) {
    if (fail_commit) return 0;
    active = value;
    return 1;
  }
  size_t putBytes(const char *key, const void *source, size_t length) {
    if (fail_write) return 0;
    std::memcpy(&data[std::strcmp(key, "cfg-a-v1") != 0], source, length);
    return length;
  }
  size_t getBytes(const char *key, void *destination, size_t length) const {
    std::memcpy(destination, &data[std::strcmp(key, "cfg-a-v1") != 0], length);
    if (corrupt_read) static_cast<char *>(destination)[0] ^= 1;
    return length;
  }
};

int main() {
  FakePreferences store;
  Record old{"old", "old pass", "", "11111111111111111111", 8732};
  Record next{"新网络", "", "", "22222222222222222222", 8732};
  Record loaded{};
  assert(!ConfigStorage::read(store, loaded));
  store.fail_commit = true;
  assert(!ConfigStorage::save(store, old) && store.active == -1);
  store.fail_commit = false;
  assert(ConfigStorage::save(store, old));
  for (bool *failure : {&store.fail_write, &store.corrupt_read, &store.fail_commit}) {
    *failure = true;
    assert(!ConfigStorage::save(store, next));
    *failure = false;
    assert(ConfigStorage::read(store, loaded));
    assert(std::memcmp(&loaded, &old, sizeof(old)) == 0);
  }
  assert(ConfigStorage::save(store, next));
  assert(ConfigStorage::read(store, loaded));
  assert(std::memcmp(&loaded, &next, sizeof(next)) == 0);
  assert(ConfigStorage::save(store, old) && store.active == 0);
  store.data[0].ssid[32] = 'X';
  assert(!ConfigStorage::read(store, loaded));
  store.active = 255;
  assert(!ConfigStorage::save(store, next));
  assert(!ConfigStorage::read(store, loaded));
}
