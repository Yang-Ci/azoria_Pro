#include "services/device_config.h"
#include "services/config_storage.h"

#include <Preferences.h>

namespace {
constexpr char kNamespace[] = "azoria";

bool isPrivateIpv4(const IPAddress &address) {
  const uint8_t first = address[0];
  const uint8_t second = address[1];
  return first == 10 || first == 127 ||
         (first == 169 && second == 254) ||
         (first == 172 && second >= 16 && second <= 31) ||
         (first == 192 && second == 168);
}

bool isLocalDesktopHost(const String &host) {
  if (host.isEmpty()) return true;
  IPAddress address;
  return address.fromString(host) && isPrivateIpv4(address);
}
}

bool DeviceConfig::valid() const {
  // Wi-Fi is optional. The token is provisioned once over physical USB and is
  // then used to authenticate BLE traffic without requiring a network.
  const auto fits = [](const String &text, size_t limit) {
    return text.isEmpty() || (text.length() <= limit && std::strlen(text.c_str()) == text.length());
  };
  return fits(ssid, 32) && fits(password, 63) && fits(host, 15) &&
         token.length() >= 20 && fits(token, 128) && port > 0 && isLocalDesktopHost(host);
}

bool loadDeviceConfig(DeviceConfig &config) {
  Preferences preferences;
  if (!preferences.begin(kNamespace, true)) return false;
  if (preferences.isKey(ConfigStorage::kActive)) {
    ConfigStorage::Record saved{};
    if (!ConfigStorage::read(preferences, saved)) {
      preferences.end();
      return false;
    }
    config.ssid = saved.ssid;
    config.password = saved.password;
    config.host = saved.host;
    config.port = saved.port;
    config.token = saved.token;
  } else {
    // Preserve configurations written by older firmware without writing at boot.
    config.ssid = preferences.getString("ssid");
    config.password = preferences.getString("pass");
    config.host = preferences.getString("host");
    config.port = preferences.getUShort("port", 8732);
    config.token = preferences.getString("token");
  }
  preferences.end();
  return config.valid();
}

bool saveDeviceConfig(const DeviceConfig &config) {
  if (!config.valid()) return false;
  ConfigStorage::Record record{};
  config.ssid.toCharArray(record.ssid, sizeof(record.ssid));
  config.password.toCharArray(record.password, sizeof(record.password));
  config.host.toCharArray(record.host, sizeof(record.host));
  config.token.toCharArray(record.token, sizeof(record.token));
  record.port = config.port;
  Preferences preferences;
  if (!preferences.begin(kNamespace, false)) return false;
  const bool saved = ConfigStorage::save(preferences, record);
  preferences.end();
  return saved;
}

String touchDeviceId() {
  const uint64_t chip = ESP.getEfuseMac();
  char id[13]{};
  snprintf(id, sizeof(id), "%04X%08X", static_cast<unsigned>(chip >> 32) & 0xFFFF,
           static_cast<unsigned>(chip));
  return id;
}

void clearDeviceConfig() {
  Preferences preferences;
  preferences.begin(kNamespace, false);
  preferences.clear();
  preferences.end();
}
