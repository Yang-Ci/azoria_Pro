#include "features/display_control/service.h"
#include "features/display_control/desktop_host.h"

#include <HTTPClient.h>
#include <Preferences.h>
#include "features/display_control/input_icons.h"
#include <atomic>
#include <WiFi.h>
#include <sys/time.h>
#include <WiFiUdp.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <mbedtls/base64.h>
#include <esp_heap_caps.h>
#include <freertos/idf_additions.h>

#include "services/ble_transport.h"
#include "services/usb_provisioning.h"
#include "features/display_control/screen.h"
#include "features/wallpaper/wallpaper.h"
#include "features/touch_extras/store.h"

namespace DisplayControl {
namespace {

enum class ControlKind : uint8_t {
  Brightness,
  Volume,
  Mute,
  Input,
  Count,
};

struct Command {
  ControlKind kind = ControlKind::Brightness;
  int value = 0;
  char text[12]{};
  uint32_t sequence = 0;
  uint32_t queued_at_ms = 0;
  bool final_value = true;
};

DeviceConfig remote_config;
RemoteState remote_state;
SemaphoreHandle_t state_mutex = nullptr;
TaskHandle_t remote_task_handle = nullptr;
String device_id;
String device_hostname;
constexpr uint16_t kDiscoveryPort = 8733;
constexpr uint16_t kCoordinationPort = 8734;
constexpr uint32_t kDefaultRequestTimeoutMs = 2800;
constexpr uint32_t kFinalRequestTimeoutMs = 9000;
constexpr uint32_t kPreviewMaxAgeMs = 900;
// Status and master-election probes may already be in flight when the user
// releases a control. Each control keeps only its latest value, so retaining a
// final command long enough to outlive those probes cannot replay superseded
// slider values.
constexpr uint32_t kFinalMaxAgeMs = 20000;
constexpr uint32_t kStatusRequestTimeoutMs = 8000;
constexpr uint32_t kConfirmedSettleMs = 2000;
constexpr uint32_t kRegistrationIntervalMs = 30000;
constexpr uint32_t kBleHealthIntervalMs = 5000;
constexpr uint32_t kIdleStatusIntervalMs = 750;
constexpr uint32_t kRemoteTaskStackSize = 12 * 1024;
// The transfer buffer is in PSRAM. Keep the transient worker stack below the
// contiguous internal RAM available while the display and both radios run.
constexpr uint32_t kWallpaperTaskStackSize = 6 * 1024;
#ifndef AZORIA_FIRMWARE_VERSION
#define AZORIA_FIRMWARE_VERSION "1.0.1"
#endif
constexpr char kFirmwareVersion[] = AZORIA_FIRMWARE_VERSION;
Command latest_commands[static_cast<size_t>(ControlKind::Count)]{};
bool command_available[static_cast<size_t>(ControlKind::Count)]{};
uint32_t next_sequence = 1;
uint32_t desired_sequences[static_cast<size_t>(ControlKind::Count)]{};
uint32_t settle_until[static_cast<size_t>(ControlKind::Count)]{};
bool desktop_address_was_discovered = false;
DesktopHost desktop_host;
WiFiUDP discovery_udp;
bool discovery_started = false;
String pending_discovery_nonce;
IPAddress pending_discovery_address;
uint32_t pending_discovery_at = 0;
String pending_result_command_id;
String pending_result_control;
String pending_result_response;
bool pending_result_ready = false;
String command_boot_nonce;

// The UI records driver-confirmed changes even before the network task starts.
struct BacklightEvent { uint32_t sequence, at_ms; bool awake; };
constexpr size_t kBacklightHistory = 32;
BacklightEvent backlight_events[kBacklightHistory]{};
uint32_t backlight_sequence = 0;
portMUX_TYPE backlight_mux = portMUX_INITIALIZER_UNLOCKED;
char music_commands[4][16]{};
uint32_t music_command_positions[4]{};
constexpr size_t kMusicArtworkBytes = 64 * 64 * 2;
uint8_t *music_artwork_pixels = nullptr;
String music_artwork_hash;
uint32_t music_artwork_retry_at = 0;
uint8_t music_command_head = 0;
uint8_t music_command_count = 0;
uint8_t usage_provider_index = 0;
bool usage_sync_requested = true;
bool computer_view_active = false;
bool computer_sync_requested = false;
char pending_power_action[12]{};
uint32_t pending_power_at = 0;
uint8_t bluetooth_device_index = 0;
bool power_sync_requested = false;
bool power_view_active = false;

bool isPrivateIpv4(const IPAddress &address) {
  const uint8_t first = address[0];
  const uint8_t second = address[1];
  return first == 10 || first == 127 ||
         (first == 169 && second == 254) ||
         (first == 172 && second >= 16 && second <= 31) ||
         (first == 192 && second == 168);
}

bool isLocalDesktopHost(const String &host) {
  IPAddress address;
  return !host.isEmpty() && address.fromString(host) &&
         isPrivateIpv4(address);
}

IPAddress coordinationBroadcastAddress() {
  IPAddress local = WiFi.localIP();
  IPAddress mask = WiFi.subnetMask();
  return IPAddress(local[0] | static_cast<uint8_t>(~mask[0]),
                   local[1] | static_cast<uint8_t>(~mask[1]),
                   local[2] | static_cast<uint8_t>(~mask[2]),
                   local[3] | static_cast<uint8_t>(~mask[3]));
}

String wireField(const String &wire, int wanted) {
  int start = 0;
  for (int current = 0; current < wanted; ++current) {
    start = wire.indexOf('|', start);
    if (start < 0) return "";
    ++start;
  }
  int end = wire.indexOf('|', start);
  return end < 0 ? wire.substring(start) : wire.substring(start, end);
}

int wireFieldCount(const String &wire) {
  if (wire.isEmpty()) return 0;
  int count = 1;
  for (size_t index = 0; index < wire.length(); ++index) {
    if (wire[index] == '|') ++count;
  }
  return count;
}

int jsonInt(const String &json, const char *key, int fallback);
bool jsonBool(const String &json, const char *key, bool fallback);
String jsonString(const String &json, const char *key, const char *fallback);
int jsonValueStart(const String &json, const char *key);
void applyHeartbeatStatus(int brightness, int volume, bool muted,
                          const String &input);

size_t kindIndex(ControlKind kind) {
  return static_cast<size_t>(kind);
}

const char *controlName(ControlKind kind) {
  switch (kind) {
    case ControlKind::Brightness: return "brightness";
    case ControlKind::Volume: return "volume";
    case ControlKind::Mute: return "mute";
    case ControlKind::Input: return "input";
    default: return "";
  }
}

bool validInputValue(const String &value) {
  const int index = inputIndex(value.c_str());
  return index >= 0 && value.length() == strlen(kInputValues[index]);
}

bool &pendingFor(ControlKind kind) {
  switch (kind) {
    case ControlKind::Brightness: return remote_state.brightness_pending;
    case ControlKind::Volume: return remote_state.volume_pending;
    case ControlKind::Mute: return remote_state.mute_pending;
    case ControlKind::Input: return remote_state.input_pending;
    default: return remote_state.brightness_pending;
  }
}

bool anyPendingLocked() {
  return remote_state.brightness_pending || remote_state.volume_pending ||
         remote_state.mute_pending || remote_state.input_pending;
}

bool timeReached(uint32_t now, uint32_t target) {
  return target == 0 || static_cast<int32_t>(now - target) >= 0;
}

bool statusCanOverwriteLocked(ControlKind kind, uint32_t now) {
  return !pendingFor(kind) &&
         timeReached(now, settle_until[kindIndex(kind)]);
}

String baseUrl() {
  return "http://" + remote_config.host + ":" + String(remote_config.port);
}

void wakeRemoteTask() {
  if (remote_task_handle) xTaskNotifyGive(remote_task_handle);
}

void updateMessage(bool online, const char *message) {
  if (!state_mutex) return;
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  if (remote_state.online != online || strcmp(remote_state.message, message)) {
    remote_state.online = online;
    strlcpy(remote_state.message, message, sizeof(remote_state.message));
    ++remote_state.revision;
  }
  xSemaphoreGive(state_mutex);
}

void updateReady(bool ready, bool online, const char *message) {
  if (!state_mutex) return;
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  bool input_changed = false;
  if (!online) {
    // Don't replay a source tap after an unrelated reconnect.
    command_available[kindIndex(ControlKind::Input)] = false;
    desired_sequences[kindIndex(ControlKind::Input)] = 0;
    input_changed = remote_state.input_targets.update(nullptr) ||
                    remote_state.input_pending || remote_state.input_rejection;
    remote_state.input_pending = false;
    remote_state.input_rejection = 0;
  }
  if (input_changed || remote_state.ready != ready || remote_state.online != online ||
      strcmp(remote_state.message, message)) {
    remote_state.ready = ready;
    remote_state.online = online;
    strlcpy(remote_state.message, message, sizeof(remote_state.message));
    ++remote_state.revision;
  }
  xSemaphoreGive(state_mutex);
}

void setDesiredLocked(const Command &command) {
  desired_sequences[kindIndex(command.kind)] = command.sequence;
  pendingFor(command.kind) = true;
  if (command.kind == ControlKind::Input) remote_state.input_rejection = 0;
  // RemoteState keeps the last acknowledged monitor values. The widgets retain
  // the user's pending values locally, so a failed command can safely reconcile
  // back to the last ACK instead of mistaking an optimistic value for success.
  strlcpy(remote_state.message, "Saving changes", sizeof(remote_state.message));
  ++remote_state.revision;
}

bool isLatestCommand(const Command &command) {
  if (!state_mutex) return false;
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  bool latest =
      desired_sequences[kindIndex(command.kind)] == command.sequence;
  xSemaphoreGive(state_mutex);
  return latest;
}

bool commandExpired(const Command &command) {
  const uint32_t max_age =
      command.final_value ? kFinalMaxAgeMs : kPreviewMaxAgeMs;
  return millis() - command.queued_at_ms > max_age;
}

bool applyConfirmedResponse(const Command &command, const String &response) {
  bool confirmed = jsonBool(response, "confirmed", false);
  if (!state_mutex || !command.final_value || !confirmed) {
    return false;
  }
  int value_start = jsonValueStart(response, "value");
  if (value_start < 0 ||
      response.startsWith("null", value_start)) {
    return false;
  }
  if (command.kind == ControlKind::Mute &&
      !response.startsWith("true", value_start) &&
      !response.startsWith("false", value_start)) {
    return false;
  }
  if (command.kind == ControlKind::Input &&
      jsonString(response, "value", "") != command.text) {
    return false;
  }

  xSemaphoreTake(state_mutex, portMAX_DELAY);
  if (desired_sequences[kindIndex(command.kind)] != command.sequence) {
    xSemaphoreGive(state_mutex);
    return false;
  }

  switch (command.kind) {
    case ControlKind::Brightness:
      remote_state.brightness =
          constrain(jsonInt(response, "value", command.value), 0, 100);
      break;
    case ControlKind::Volume:
      remote_state.volume =
          constrain(jsonInt(response, "value", command.value), 0, 100);
      break;
    case ControlKind::Mute:
      remote_state.muted =
          jsonBool(response, "value", command.value != 0);
      break;
    case ControlKind::Input: {
      String value = jsonString(response, "value", command.text);
      strlcpy(remote_state.input, value.c_str(), sizeof(remote_state.input));
      break;
    }
    default:
      break;
  }
  pendingFor(command.kind) = false;
  settle_until[kindIndex(command.kind)] = millis() + kConfirmedSettleMs;
  remote_state.online = true;
  strlcpy(remote_state.message,
          anyPendingLocked() ? "Saving changes" : "Saved to monitor",
          sizeof(remote_state.message));
  ++remote_state.revision;
  xSemaphoreGive(state_mutex);
  Serial.printf("DDC_CONFIRMED,CONTROL=%s,SEQ=%lu\n",
                controlName(command.kind),
                static_cast<unsigned long>(command.sequence));
  return true;
}

void applyCommandFailure(const Command &command, char rejection = 0) {
  if (!state_mutex) return;
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  if (desired_sequences[kindIndex(command.kind)] == command.sequence) {
    pendingFor(command.kind) = false;
    if (command.kind == ControlKind::Input && rejection) {
      // Keep repeated taps local until the next status report. A specific
      // rejection has its own timed notice, so don't leave a generic error.
      remote_state.input_rejection = rejection;
      remote_state.input_targets.reject(command.text, rejection);
      remote_state.message[0] = 0;
    } else {
      snprintf(remote_state.message, sizeof(remote_state.message), "%s verification failed",
               controlName(command.kind));
    }
    ++remote_state.revision;
    Serial.printf("DDC_VERIFY_FAILED,CONTROL=%s,SEQ=%lu\n",
                  controlName(command.kind),
                  static_cast<unsigned long>(command.sequence));
  }
  xSemaphoreGive(state_mutex);
}

int jsonValueStart(const String &json, const char *key) {
  String marker = "\"" + String(key) + "\":";
  int start = json.indexOf(marker);
  if (start < 0) return -1;
  start += marker.length();
  while (start < static_cast<int>(json.length())) {
    char value = json[start];
    if (value != ' ' && value != '\t' && value != '\r' && value != '\n') {
      break;
    }
    ++start;
  }
  return start;
}

int jsonInt(const String &json, const char *key, int fallback) {
  int start = jsonValueStart(json, key);
  if (start < 0) return fallback;
  if (json.startsWith("null", start)) return fallback;
  return json.substring(start).toInt();
}

bool jsonBool(const String &json, const char *key, bool fallback) {
  int start = jsonValueStart(json, key);
  if (start < 0) return fallback;
  return json.startsWith("true", start) ? true :
         json.startsWith("false", start) ? false : fallback;
}

void syncDesktopClock(const String &json) {
  int unix_time = jsonInt(json, "unixTime", 0);
  int offset_minutes = jsonInt(json, "timezoneOffsetMinutes", 0);
  if (unix_time < 1577836800 || offset_minutes < -720 ||
      offset_minutes > 840) {
    return;
  }
  timeval clock{static_cast<time_t>(unix_time), 0};
  settimeofday(&clock, nullptr);

  // POSIX TZ offsets use the opposite sign from minutes east of UTC.
  int posix_minutes = -offset_minutes;
  char timezone[24];
  snprintf(timezone, sizeof(timezone), "UTC%c%d:%02d",
           posix_minutes < 0 ? '-' : '+', abs(posix_minutes) / 60,
           abs(posix_minutes) % 60);
  setenv("TZ", timezone, 1);
  tzset();
}

String jsonString(const String &json, const char *key, const char *fallback) {
  int start = jsonValueStart(json, key);
  if (start < 0 || start >= static_cast<int>(json.length()) ||
      json[start] != '"') {
    return String(fallback);
  }
  ++start;
  int end = json.indexOf('"', start);
  return end < 0 ? String(fallback) : json.substring(start, end);
}

// Wi-Fi can stay associated even when it no longer carries desktop traffic.
uint32_t wifi_failure_since = 0;
uint32_t last_wifi_reassociation = 0;

bool wifiRequest(const char *method, const String &path, const char *body,
                 String &response,
                 uint32_t timeout_ms = kDefaultRequestTimeoutMs) {
  if (!isLocalDesktopHost(remote_config.host)) {
    Serial.println("HTTP_FAIL,status=non-local-desktop-blocked");
    return false;
  }
  WiFiClient client;
  HTTPClient http;
  http.setConnectTimeout(1800);
  http.setTimeout(timeout_ms);
  if (!http.begin(client, baseUrl() + path)) {
    Serial.printf("HTTP_FAIL,path=%s,status=begin\n", path.c_str());
    return false;
  }
  http.addHeader("Authorization", "Bearer " + remote_config.token);
  int code;
  if (!strcmp(method, "POST")) {
    http.addHeader("Content-Type", "application/json");
    code = http.POST(String(body));
  } else {
    code = http.GET();
  }
  if (code > 0) response = http.getString();
  http.end();
  if (code > 0) {
    wifi_failure_since = 0;
  } else if (!wifi_failure_since && path == "/v1/status") {
    wifi_failure_since = millis();
  }
  if (code < 200 || code >= 300) {
    Serial.printf("HTTP_FAIL,path=%s,status=%d\n", path.c_str(), code);
  }
  return code >= 200 && code < 300;
}

bool request(const char *method, const String &path, const char *body,
             String &response,
             uint32_t timeout_ms = kDefaultRequestTimeoutMs) {
  static uint32_t last_ble_health_check = 0;
  if (!strcmp(method, "GET") && path == "/v1/status" &&
      bleTransportReady() && bleTransportValidated() &&
      millis() - last_ble_health_check >= kBleHealthIntervalMs) {
    last_ble_health_check = millis();
    if (bleTransportRequest(method, path, body, response,
                            min(timeout_ms, 2500UL))) {
      Serial.println("TRANSPORT=BLE,path=/v1/status,health=1");
      return true;
    }
  }
  if (WiFi.status() == WL_CONNECTED && !remote_config.host.isEmpty()) {
    bool accepted = wifiRequest(method, path, body, response, timeout_ms);
    if (accepted) {
      Serial.printf("TRANSPORT=WIFI,path=%s\n", path.c_str());
      return true;
    }
  }
  if (bleTransportValidated() &&
      bleTransportRequest(method, path, body, response, timeout_ms)) {
    Serial.printf("TRANSPORT=BLE,path=%s\n", path.c_str());
    return true;
  }
  return false;
}

void sendDiscoveryReply(const IPAddress &address, uint16_t port,
                        const String &message) {
  if (!discovery_udp.beginPacket(address, port)) return;
  discovery_udp.write(
      reinterpret_cast<const uint8_t *>(message.c_str()), message.length());
  discovery_udp.endPacket();
}

void sendCoordinationCommand(const String &message) {
  if (WiFi.status() != WL_CONNECTED) return;
  const IPAddress broadcast = coordinationBroadcastAddress();
  sendDiscoveryReply(broadcast, kCoordinationPort, message);
  // Some Wi-Fi networks drop client broadcasts while HTTP status sync still
  // works. Send the same command ID to the discovered Desktop as well. Its
  // master election and in-flight/result caches prevent duplicate DDC writes.
  IPAddress desktop;
  if (isLocalDesktopHost(remote_config.host) &&
      desktop.fromString(remote_config.host) && desktop != broadcast &&
      desktop != WiFi.localIP()) {
    sendDiscoveryReply(desktop, kCoordinationPort, message);
  }
}

void handlePassiveDiscovery() {
  if (WiFi.status() != WL_CONNECTED) {
    if (discovery_started) discovery_udp.stop();
    discovery_started = false;
    desktop_host = {};
    pending_discovery_nonce = "";
    return;
  }
  if (!discovery_started) {
    discovery_started = discovery_udp.begin(kDiscoveryPort);
    if (discovery_started) {
      Serial.printf("Waiting for AZORIA Desktop discovery on UDP %u\n",
                    kDiscoveryPort);
    }
    return;
  }

  int packet_length = discovery_udp.parsePacket();
  if (packet_length <= 0 || packet_length > 255) return;
  IPAddress sender = discovery_udp.remoteIP();
  uint16_t sender_port = discovery_udp.remotePort();
  if (!isPrivateIpv4(sender)) return;
  char buffer[256]{};
  int read = discovery_udp.read(buffer, sizeof(buffer) - 1);
  if (read <= 0) return;
  String wire(buffer);

  const int heartbeat_field_count = wireFieldCount(wire);
  if (wireField(wire, 0) == "AZORIA_DESKTOP_HEARTBEAT_V1" &&
      (heartbeat_field_count == 6 || heartbeat_field_count == 10)) {
    String advertised_address = wireField(wire, 2);
    if (advertised_address != sender.toString()) return;
    const bool elected = wireField(wire, 3) == "1" && wireField(wire, 4) == "1";
    if (heartbeat_field_count == 10 && (!elected || !validInputValue(wireField(wire, 9)))) return;
    if (!desktop_host.heartbeat(sender, elected, millis())) return;
    if (remote_config.host != advertised_address && state_mutex) {
      xSemaphoreTake(state_mutex, portMAX_DELAY);
      if (remote_state.input_targets.update(nullptr)) ++remote_state.revision;
      xSemaphoreGive(state_mutex);
    }
    remote_config.host = advertised_address;
    remote_config.port = 8732;
    desktop_address_was_discovered = true;
    if (heartbeat_field_count == 10) {
      int brightness = constrain(wireField(wire, 6).toInt(), 0, 100);
      int volume = constrain(wireField(wire, 7).toInt(), 0, 100);
      bool muted = wireField(wire, 8) == "1";
      applyHeartbeatStatus(brightness, volume, muted, wireField(wire, 9));
    }
    wakeRemoteTask();
    return;
  }

  if (wireField(wire, 0) == "AZORIA_DESKTOP_RESULT_V1" &&
      wireFieldCount(wire) == 9) {
    String touch_id = wireField(wire, 1);
    String boot_nonce = wireField(wire, 2);
    String command_id = wireField(wire, 3);
    String control = wireField(wire, 7);
    String value = wireField(wire, 8);
    if (touch_id != device_id || boot_nonce != command_boot_nonce ||
        command_id != pending_result_command_id ||
        control != pending_result_control) return;
    bool accepted = wireField(wire, 5) == "1";
    bool confirmed = wireField(wire, 6) == "1";
    if (!accepted && control == "input" && inputRejection(value.c_str())) {
      pending_result_response =
          "{\"accepted\":false,\"confirmed\":false,\"error\":\"" + value + "\"}";
    } else if (!accepted) {
      pending_result_response =
          "{\"accepted\":false,\"confirmed\":false}";
    } else {
      String encoded = value;
      if (control == "input") encoded = "\"" + value + "\"";
      if (control == "mute") encoded = value == "1" ? "true" : "false";
      pending_result_response =
          "{\"accepted\":true,\"confirmed\":" +
          String(confirmed ? "true" : "false") +
          ",\"value\":" + encoded + "}";
    }
    pending_result_ready = true;
    return;
  }

  if (wireField(wire, 0) == "AZORIA_DESKTOP_DISCOVER_V1" &&
      wireFieldCount(wire) == 2) {
    String nonce = wireField(wire, 1);
    if (nonce.length() != 24) return;
    pending_discovery_nonce = nonce;
    pending_discovery_address = sender;
    pending_discovery_at = millis();
    String reply = "AZORIA_TOUCH_V1|" + nonce + "|" + device_id + "|" +
                   device_hostname + "|" + kFirmwareVersion;
    sendDiscoveryReply(sender, sender_port, reply);
    return;
  }

  if (wireField(wire, 0) != "AZORIA_DESKTOP_CONFIG_V1" ||
      wireFieldCount(wire) != 4) {
    return;
  }
  String nonce = wireField(wire, 1);
  String host = wireField(wire, 2);
  int port = wireField(wire, 3).toInt();
  if (nonce != pending_discovery_nonce || sender != pending_discovery_address ||
      millis() - pending_discovery_at > 5000 ||
      host != sender.toString() || port <= 0 || port > 65535) {
    return;
  }
  pending_discovery_nonce = "";
  sendDiscoveryReply(sender, sender_port,
                     "AZORIA_TOUCH_CONFIGURED_V1|" + nonce + "|" +
                         device_id);
  if (!desktop_host.accepts(sender, millis())) return;
  const bool changed = remote_config.host != host || remote_config.port != port;
  remote_config.host = host;
  remote_config.port = static_cast<uint16_t>(port);
  desktop_address_was_discovered = true;
  if (changed) updateReady(false, false, "Desktop discovered");
  wakeRemoteTask();
  Serial.printf("AZORIA Desktop configured: %s:%u\n", host.c_str(), port);
}

void invalidateDiscoveredDesktop() {
  if (!desktop_address_was_discovered) return;
  desktop_host = {};
  remote_config.host = "";
  desktop_address_was_discovered = false;
}

void registerDevice() {
  char body[512];
  String address = WiFi.localIP().toString();
  snprintf(body, sizeof(body),
           "{\"device_id\":\"%s\",\"hostname\":\"%s\",\"board\":"
           "\"VIEWE UEDX48480040E-WB-A V1.3\",\"firmware\":\"%s\","
           "\"address\":\"%s\",\"wallpaper_hash\":\"%s\","
           "\"wallpaper_storage\":\"%s\",\"wallpaper_limit\":%u}",
           device_id.c_str(), device_hostname.c_str(), kFirmwareVersion,
           address.c_str(), Wallpaper::currentHash().c_str(),
           Wallpaper::storageKind(),
           static_cast<unsigned>(Wallpaper::packageLimit()));
  String response;
  if (request("POST", "/v1/device/register", body, response)) {
    Serial.printf("Registered with Desktop as %s\n", device_id.c_str());
  }
}

// Only the remote task submits work. The worker owns this snapshot until it
// publishes completion, even if discovery changes the desktop address.
void scheduleWallpaper(const String &hash, int size, const String &library_revision, const String &memory_hash, int memory_size) {
  static String job_host, job_hash, job_library, job_token;
  static bool memory_job;
  static uint16_t job_port;
  static size_t job_size;
  static uint32_t last_attempt;
  static std::atomic<bool> busy{false}, updated{false};
  if (busy.load()) return;
  if (updated.exchange(false)) registerDevice();
  const bool use_library = library_revision.length() == 64 && strcmp(Wallpaper::storageKind(), "tf") == 0;
  const bool wallpaper_needed = use_library ? !Wallpaper::libraryCurrent(library_revision) :
      size >= 0 && (size == 0) == hash.isEmpty() && !Wallpaper::useCachedSelection(hash) &&
      (Wallpaper::hasOfflineLibrary() || Wallpaper::currentHash() != hash);
  const bool fetch_memory = !wallpaper_needed && TouchExtras::available() && memory_hash.length() == 64 &&
      memory_size >= 6 && memory_size <= 1500000 && memory_hash != TouchExtras::memoryHash();
  if (!wallpaper_needed && !fetch_memory) return;
  const String wanted = fetch_memory ? memory_hash : hash;
  if (job_host == remote_config.host && job_port == remote_config.port && memory_job == fetch_memory &&
      job_hash == wanted && job_library == (use_library ? library_revision : String()) && millis() - last_attempt < 30000) return;
  job_host = remote_config.host;
  job_port = remote_config.port;
  job_hash = wanted;
  memory_job = fetch_memory;
  job_token = fetch_memory ? remote_config.token : String();
  job_size = fetch_memory ? memory_size : size;
  job_library = use_library ? library_revision : String();
  last_attempt = millis();
  busy.store(true);
  auto run = [](void *) {
    const bool cache_job = memory_job || !job_library.isEmpty();
    updated.store(memory_job ? Wallpaper::syncMemories(job_host, job_port, job_token, job_hash, job_size) :
                  cache_job ? Wallpaper::syncLibrary(job_host, job_port, job_library)
                            : Wallpaper::sync(job_host, job_port, job_hash, job_size));
    busy.store(false);
    if (cache_job) vTaskDeleteWithCaps(nullptr);
    else vTaskDelete(nullptr);
  };
  // SD jobs never program onboard flash. Keep their stack in PSRAM so the
  // Wi-Fi driver still has contiguous internal RAM for receiving the file.
  const BaseType_t created = use_library || memory_job
      ? xTaskCreateWithCaps(run, "wallpaper-library", 8192, nullptr, 1, nullptr, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
      : xTaskCreate(run, "wallpaper-sync", kWallpaperTaskStackSize, nullptr, 1, nullptr);
  if (created != pdPASS) {
    busy.store(false);
    Serial.println("WALLPAPER_SYNC,worker=unavailable");
  }
}

void readUsage() {
  uint8_t index;
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  index = usage_provider_index;
  usage_sync_requested = false;
  xSemaphoreGive(state_mutex);
  String response;
  bool accepted = WiFi.status() == WL_CONNECTED && !remote_config.host.isEmpty() &&
      wifiRequest("GET", String("/v1/usage/status?index=") + index,
                  nullptr, response, 2000);
  if (!accepted && bleTransportValidated()) {
    response = "{";
    accepted = true;
    for (int page = 0; page < 3; ++page) {
      String part;
      if (!bleTransportRequest("GET", String("/v1/usage/status/") + page +
                               "?index=" + index, nullptr, part, 1500)) {
        accepted = false;
        break;
      }
      if (page) response += ",";
      response += part.substring(1, part.length() - 1);
    }
    response += "}";
  }
  if (!accepted || !jsonBool(response, "usageSupported", false)) return;
  UsageState next;
  next.supported = true;
  next.codex_available = jsonBool(response, "usageCodexAvailable", false);
  next.codex_stale = jsonBool(response, "usageCodexStale", false);
  strlcpy(next.codex_plan, jsonString(response, "usageCodexPlan", "").c_str(), sizeof(next.codex_plan));
  next.primary_minutes = max(0, jsonInt(response, "usagePrimaryMinutes", 0));
  next.primary_remaining = constrain(jsonInt(response, "usagePrimaryRemaining", -1), -1, 1000);
  next.primary_resets_at = max(0, jsonInt(response, "usagePrimaryResetsAt", 0));
  next.secondary_minutes = max(0, jsonInt(response, "usageSecondaryMinutes", 0));
  next.secondary_remaining = constrain(jsonInt(response, "usageSecondaryRemaining", -1), -1, 1000);
  next.secondary_resets_at = max(0, jsonInt(response, "usageSecondaryResetsAt", 0));
  next.codex_sampled_at = max(0, jsonInt(response, "usageCodexSampledAt", 0));
  next.provider_count = constrain(jsonInt(response, "usageProviderCount", 0), 0, 20);
  next.provider_index = constrain(jsonInt(response, "usageProviderIndex", 0), 0, 19);
  next.api_available = jsonBool(response, "usageApiAvailable", false);
  next.api_stale = jsonBool(response, "usageApiStale", false);
  next.api_paused = jsonBool(response, "usageApiPaused", false);
  next.api_error = jsonBool(response, "usageApiError", false);
  struct TextField { const char *key; char *out; size_t size; };
  TextField fields[] = {
    {"usageApiName", next.api_name, sizeof(next.api_name)},
    {"usageApiUnit", next.api_unit, sizeof(next.api_unit)},
    {"usageApiRemaining", next.api_remaining, sizeof(next.api_remaining)},
    {"usageApiCompact", next.api_compact, sizeof(next.api_compact)},
    {"usageApiScale", next.api_scale, sizeof(next.api_scale)},
    {"usageApiUsed", next.api_used, sizeof(next.api_used)},
    {"usageApiRecent", next.api_recent, sizeof(next.api_recent)},
    {"usageApiRequests", next.api_requests, sizeof(next.api_requests)},
  };
  for (const auto &field : fields) strlcpy(field.out, jsonString(response, field.key, "--").c_str(), field.size);
  next.api_sampled_at = max(0, jsonInt(response, "usageApiSampledAt", 0));
  next.received_at_ms = millis();
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  if (index == usage_provider_index) {
    next.revision = remote_state.usage.revision + 1;
    remote_state.usage = next;
    usage_provider_index = next.provider_index;
  }
  xSemaphoreGive(state_mutex);
}

void parseComputerTrend(const String &text, int16_t *values) {
  for (size_t index = 0; index < kComputerTrendPoints; ++index) values[index] = -1;
  size_t count = 0;
  const char *cursor = text.c_str();
  while (*cursor && count < kComputerTrendPoints) {
    char *end = nullptr;
    long value = strtol(cursor, &end, 10);
    if (end == cursor || (*end && *end != ',')) return;
    values[count++] = static_cast<int16_t>(constrain(value, -1L, 100L));
    cursor = *end ? end + 1 : end;
  }
}

void readComputer() {
  String response;
  bool accepted = wifiRequest("GET", "/v1/computer/status", nullptr, response, 1200);
  if (!accepted && bleTransportValidated()) {
    for (int page = 0; page < 3; ++page) {
      String chunk;
      if (!bleTransportRequest("GET", String("/v1/computer/status/") + page, nullptr, chunk, 1200)) return;
      if (page == 0) response = chunk;
      else if (response.endsWith("}") && chunk.startsWith("{")) {
        response.remove(response.length() - 1);
        response += "," + chunk.substring(1);
      } else return;
    }
    accepted = true;
  }
  if (!accepted || !jsonBool(response, "statsSupported", false)) return;
  ComputerState next;
  next.supported = true;
  next.available = jsonBool(response, "statsAvailable", false);
  next.network_available = jsonBool(response, "statsNetworkAvailable", false);
  next.cpu_percent = constrain(jsonInt(response, "statsCpuPercent", -1), -1, 100);
  next.memory_percent = constrain(jsonInt(response, "statsMemoryPercent", -1), -1, 100);
  next.memory_used_mb = max(0, jsonInt(response, "statsMemoryUsedMb", 0));
  next.memory_total_mb = max(0, jsonInt(response, "statsMemoryTotalMb", 0));
  next.network_rx_bps = max(0, jsonInt(response, "statsRxBps", 0));
  next.network_tx_bps = max(0, jsonInt(response, "statsTxBps", 0));
  const char *keys[] = {"statsCpuTrend", "statsMemoryTrend", "statsRxTrend", "statsTxTrend"};
  for (int index = 0; index < 4; ++index) parseComputerTrend(jsonString(response, keys[index], ""), next.trends[index]);
  next.received_at_ms = millis();
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  next.revision = remote_state.computer.revision + 1;
  remote_state.computer = next;
  xSemaphoreGive(state_mutex);
}

bool readStatus() {
  String response;
  if (!request("GET", "/v1/status", nullptr, response,
               kStatusRequestTimeoutMs)) {
    updateReady(false, false, "Desktop offline");
    return false;
  }
  if (jsonString(response, "transport", "") == "ble") {
    for (int page = 0; page < 3; ++page) {
      String music_response;
      if (!bleTransportRequest("GET", String("/v1/music/status/") + page,
                               nullptr, music_response, 1200)) {
        continue;
      }
      if (response.endsWith("}") && music_response.startsWith("{")) {
        response.remove(response.length() - 1);
        response += "," + music_response.substring(1);
      }
    }
  }
  const bool wallpaper_metadata_present =
      jsonValueStart(response, "wallpaperHash") >= 0 &&
      jsonValueStart(response, "wallpaperSize") >= 0;
  const String wallpaper_hash = jsonString(response, "wallpaperHash", "");
  const int wallpaper_size = jsonInt(response, "wallpaperSize", 0);
  const int wallpaper_idle_minutes =
      jsonInt(response, "wallpaperIdleMinutes", -1);
  const bool artwork_metadata_present =
      jsonValueStart(response, "musicArtworkHash") >= 0;
  const String artwork_hash =
      jsonString(response, "musicArtworkHash", music_artwork_hash.c_str());
  if (artwork_metadata_present && artwork_hash != music_artwork_hash) {
    music_artwork_hash = "";
    // Clear the previous track immediately; fetch/decode off the UI task.
    xSemaphoreTake(state_mutex, portMAX_DELAY);
    if (remote_state.music_has_artwork) {
      remote_state.music_has_artwork = false;
      remote_state.music_artwork_accent = 0x168BFF;
      ++remote_state.music_artwork_revision;
      ++remote_state.revision;
    }
    xSemaphoreGive(state_mutex);
    if (artwork_hash.isEmpty()) music_artwork_hash = "";
    else if (WiFi.status() == WL_CONNECTED &&
             static_cast<int32_t>(millis() - music_artwork_retry_at) >= 0) {
      music_artwork_retry_at = millis() + 5000;
      String artwork_response;
      if (wifiRequest("GET", "/v1/music/artwork", nullptr, artwork_response, 2000) &&
          jsonString(artwork_response, "hash", "") == artwork_hash) {
        const String encoded = jsonString(artwork_response, "pixels", "");
        size_t decoded_size = 0;
        xSemaphoreTake(state_mutex, portMAX_DELAY);
        if (music_artwork_pixels && encoded.length() == 10924 && mbedtls_base64_decode(
                music_artwork_pixels, kMusicArtworkBytes, &decoded_size,
                reinterpret_cast<const unsigned char *>(encoded.c_str()), encoded.length()) == 0 &&
            decoded_size == kMusicArtworkBytes) {
          music_artwork_hash = artwork_hash;
          remote_state.music_has_artwork = true;
          remote_state.music_artwork_accent = static_cast<uint32_t>(
              constrain(jsonInt(artwork_response, "accent", 0x168BFF), 0, 0xFFFFFF));
          ++remote_state.music_artwork_revision;
          ++remote_state.revision;
        }
        xSemaphoreGive(state_mutex);
      }
    }
  }
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  int brightness = constrain(jsonInt(response, "brightness", remote_state.brightness), 0, 100);
  int volume = constrain(jsonInt(response, "volume", remote_state.volume), 0, 100);
  bool muted = jsonBool(response, "mute", remote_state.muted);
  String input = jsonString(response, "input", remote_state.input);
  const String icons = jsonString(response, "touchInputIcons", "");
  const bool icons_changed = mergeInputIcons(remote_state.input_icons, icons.c_str());
  const bool targets_changed = remote_state.input_targets.update(
      jsonString(response, "touchInputTargets", "").c_str());
  bool ddc_available = jsonBool(response, "available", true);
  bool touch_sleep_enabled =
      jsonBool(response, "touchSleepEnabled", remote_state.touch_sleep_enabled);
  int touch_sleep_start_minutes = constrain(
      jsonInt(response, "touchSleepStartMinutes",
              remote_state.touch_sleep_start_minutes), 0, 1439);
  int touch_sleep_end_minutes = constrain(
      jsonInt(response, "touchSleepEndMinutes",
              remote_state.touch_sleep_end_minutes), 0, 1439);
  bool touch_sleep_active =
      jsonBool(response, "touchSleepActive", remote_state.touch_sleep_active);
  const int requested_rotation =
      jsonInt(response, "touchRotationDegrees",
              remote_state.touch_rotation_degrees);
  const uint16_t touch_rotation_degrees =
      requested_rotation == 0 || requested_rotation == 90 ||
              requested_rotation == 180 || requested_rotation == 270
          ? static_cast<uint16_t>(requested_rotation)
          : remote_state.touch_rotation_degrees;
  bool music_available = jsonBool(response, "musicAvailable", remote_state.music_available);
  bool music_playing = jsonBool(response, "musicPlaying", remote_state.music_playing);
  bool music_can_seek = jsonBool(response, "musicCanSeek", remote_state.music_can_seek);
  String music_title = jsonString(response, "musicTitle", remote_state.music_title);
  String music_artist = jsonString(response, "musicArtist", remote_state.music_artist);
  String music_mode = jsonString(response, "musicMode", remote_state.music_mode);
  String music_source = jsonString(response, "musicSource", remote_state.music_source);
  uint32_t music_position_ms = static_cast<uint32_t>(
      max(0, jsonInt(response, "musicPositionMs", remote_state.music_position_ms)));
  uint32_t music_duration_ms = static_cast<uint32_t>(
      max(0, jsonInt(response, "musicDurationMs", remote_state.music_duration_ms)));
  String music_lyric_previous =
      jsonString(response, "musicLyricPrevious", remote_state.music_lyric_previous);
  String music_lyric_current =
      jsonString(response, "musicLyricCurrent", remote_state.music_lyric_current);
  String music_lyric_next = jsonString(response, "musicLyricNext", remote_state.music_lyric_next);
  const char *extra_keys[] = {"musicLyricPrevious3", "musicLyricPrevious2",
                              "musicLyricNext2", "musicLyricNext3"};
  for (int i = 0; i < 4; ++i) {
    const String text = jsonString(response, extra_keys[i], remote_state.music_lyric_extra[i]);
    if (strcmp(remote_state.music_lyric_extra[i], text.c_str())) {
      strlcpy(remote_state.music_lyric_extra[i], text.c_str(), sizeof(remote_state.music_lyric_extra[i]));
      ++remote_state.revision;
    }
  }
  syncDesktopClock(response);
  uint32_t now = millis();
  bool brightness_writable =
      statusCanOverwriteLocked(ControlKind::Brightness, now);
  bool volume_writable = statusCanOverwriteLocked(ControlKind::Volume, now);
  bool mute_writable = statusCanOverwriteLocked(ControlKind::Mute, now);
  bool input_writable = statusCanOverwriteLocked(ControlKind::Input, now);
  const char *status_message =
      ddc_available ? "DDC connected" : "Desktop connected";
  bool changed = targets_changed || icons_changed || remote_state.ready != ddc_available || !remote_state.online ||
                 (brightness_writable &&
                  remote_state.brightness != brightness) ||
                 (volume_writable && remote_state.volume != volume) ||
                 (mute_writable && remote_state.muted != muted) ||
                 (input_writable && strcmp(remote_state.input, input.c_str())) ||
                 remote_state.touch_sleep_enabled != touch_sleep_enabled ||
                 remote_state.touch_sleep_start_minutes !=
                     touch_sleep_start_minutes ||
                 remote_state.touch_sleep_end_minutes !=
                     touch_sleep_end_minutes ||
                 remote_state.touch_sleep_active != touch_sleep_active ||
                 remote_state.touch_rotation_degrees !=
                     touch_rotation_degrees ||
                 remote_state.music_available != music_available ||
                 remote_state.music_playing != music_playing ||
                 remote_state.music_can_seek != music_can_seek ||
                 strcmp(remote_state.music_title, music_title.c_str()) ||
                 strcmp(remote_state.music_artist, music_artist.c_str()) ||
                 strcmp(remote_state.music_mode, music_mode.c_str()) ||
                 strcmp(remote_state.music_source, music_source.c_str()) ||
                 remote_state.music_position_ms != music_position_ms ||
                 remote_state.music_duration_ms != music_duration_ms ||
                 strcmp(remote_state.music_lyric_previous,
                        music_lyric_previous.c_str()) ||
                 strcmp(remote_state.music_lyric_current,
                        music_lyric_current.c_str()) ||
                 strcmp(remote_state.music_lyric_next,
                        music_lyric_next.c_str()) ||
                 strcmp(remote_state.message,
                        anyPendingLocked() ? "Saving changes" : status_message);
  if (changed) {
    remote_state.ready = ddc_available;
    remote_state.online = true;
    if (brightness_writable) remote_state.brightness = brightness;
    if (volume_writable) remote_state.volume = volume;
    if (mute_writable) remote_state.muted = muted;
    if (input_writable) {
      strlcpy(remote_state.input, input.c_str(), sizeof(remote_state.input));
    }
    remote_state.touch_sleep_enabled = touch_sleep_enabled;
    remote_state.touch_sleep_start_minutes =
        static_cast<uint16_t>(touch_sleep_start_minutes);
    remote_state.touch_sleep_end_minutes =
        static_cast<uint16_t>(touch_sleep_end_minutes);
    remote_state.touch_sleep_active = touch_sleep_active;
    remote_state.touch_rotation_degrees = touch_rotation_degrees;
    remote_state.music_available = music_available;
    remote_state.music_playing = music_playing;
    remote_state.music_can_seek = music_can_seek;
    strlcpy(remote_state.music_title, music_title.c_str(), sizeof(remote_state.music_title));
    strlcpy(remote_state.music_artist, music_artist.c_str(), sizeof(remote_state.music_artist));
    strlcpy(remote_state.music_mode, music_mode.c_str(), sizeof(remote_state.music_mode));
    strlcpy(remote_state.music_source, music_source.c_str(), sizeof(remote_state.music_source));
    remote_state.music_position_ms = music_position_ms;
    remote_state.music_duration_ms = music_duration_ms;
    strlcpy(remote_state.music_lyric_previous,
            music_lyric_previous.c_str(),
            sizeof(remote_state.music_lyric_previous));
    strlcpy(remote_state.music_lyric_current,
            music_lyric_current.c_str(),
            sizeof(remote_state.music_lyric_current));
    strlcpy(remote_state.music_lyric_next, music_lyric_next.c_str(),
            sizeof(remote_state.music_lyric_next));
    strlcpy(remote_state.message,
            anyPendingLocked() ? "Saving changes" : status_message,
            sizeof(remote_state.message));
    ++remote_state.revision;
  }
  xSemaphoreGive(state_mutex);
  if (icons_changed) {
    Preferences preferences;
    if (preferences.begin("azoria", false)) preferences.putString("inputIcons", remote_state.input_icons);
  }
  if (wallpaper_idle_minutes == 0 || wallpaper_idle_minutes == 1 ||
      wallpaper_idle_minutes == 5 || wallpaper_idle_minutes == 10 ||
      wallpaper_idle_minutes == 30) {
    setWallpaperIdleMinutes(
        static_cast<uint16_t>(wallpaper_idle_minutes));
  }
  if (wallpaper_metadata_present && wallpaper_size >= 0 &&
      (wallpaper_size == 0) == wallpaper_hash.isEmpty()) {
    Wallpaper::setDesktopWallpaperSelected(!wallpaper_hash.isEmpty());
    if (WiFi.status() == WL_CONNECTED && !remote_config.host.isEmpty()) {
      if (jsonString(response, "transport", "") != "ble" || !Wallpaper::hasOfflineLibrary())
        scheduleWallpaper(wallpaper_hash, wallpaper_size, jsonString(response, "wallpaperLibraryHash", ""),
                          jsonString(response, "memoryHash", ""), jsonInt(response, "memorySize", 0));
    }
  }
  return true;
}

void applyHeartbeatStatus(int brightness, int volume, bool muted,
                          const String &input) {
  if (!state_mutex) return;
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  const uint32_t now = millis();
  const bool brightness_writable =
      statusCanOverwriteLocked(ControlKind::Brightness, now);
  const bool volume_writable =
      statusCanOverwriteLocked(ControlKind::Volume, now);
  const bool mute_writable =
      statusCanOverwriteLocked(ControlKind::Mute, now);
  const bool input_writable =
      statusCanOverwriteLocked(ControlKind::Input, now);
  const bool input_known = validInputValue(input);
  const bool changed =
      !remote_state.ready || !remote_state.online ||
      (brightness_writable && remote_state.brightness != brightness) ||
      (volume_writable && remote_state.volume != volume) ||
      (mute_writable && remote_state.muted != muted) ||
      (input_writable && input_known &&
       strcmp(remote_state.input, input.c_str())) ||
      strcmp(remote_state.message,
             anyPendingLocked() ? "Saving changes" : "DDC connected");
  if (!changed) {
    xSemaphoreGive(state_mutex);
    return;
  }
  remote_state.ready = true;
  remote_state.online = true;
  if (brightness_writable) remote_state.brightness = brightness;
  if (volume_writable) remote_state.volume = volume;
  if (mute_writable) remote_state.muted = muted;
  if (input_writable && input_known) {
    strlcpy(remote_state.input, input.c_str(), sizeof(remote_state.input));
  }
  strlcpy(remote_state.message,
          anyPendingLocked() ? "Saving changes" : "DDC connected",
          sizeof(remote_state.message));
  ++remote_state.revision;
  xSemaphoreGive(state_mutex);
}

bool takeNextCommand(Command &command) {
  if (!state_mutex) return false;
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  size_t selected = static_cast<size_t>(ControlKind::Count);
  for (size_t index = 0;
       index < static_cast<size_t>(ControlKind::Count); ++index) {
    if (command_available[index] &&
        (selected == static_cast<size_t>(ControlKind::Count) ||
         latest_commands[index].sequence <
             latest_commands[selected].sequence)) {
      selected = index;
    }
  }
  if (selected == static_cast<size_t>(ControlKind::Count)) {
    xSemaphoreGive(state_mutex);
    return false;
  }
  command = latest_commands[selected];
  command_available[selected] = false;
  xSemaphoreGive(state_mutex);
  return true;
}

bool hasQueuedControl() {
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  bool queued = pending_power_action[0] != 0;
  for (bool available : command_available) queued = queued || available;
  xSemaphoreGive(state_mutex);
  return queued;
}

bool takeNextMusicCommand(char *action, size_t action_size, uint32_t &position_ms) {
  if (!state_mutex || music_command_count == 0) return false;
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  if (music_command_count == 0) {
    xSemaphoreGive(state_mutex);
    return false;
  }
  strlcpy(action, music_commands[music_command_head], action_size);
  position_ms = music_command_positions[music_command_head];
  music_command_head = (music_command_head + 1) % 4;
  --music_command_count;
  xSemaphoreGive(state_mutex);
  return true;
}

void runMusicCommand(const char *action, uint32_t position_ms) {
  char body[96];
  snprintf(body, sizeof(body), "{\"action\":\"%s\",\"positionMs\":%lu}", action,
           static_cast<unsigned long>(position_ms));
  String response;
  if (!request("POST", "/v1/music/control", body, response, 6000)) {
    Serial.printf("MUSIC_CONTROL_FAILED,ACTION=%s\n", action);
    return;
  }
  Serial.printf("MUSIC_CONTROL_OK,ACTION=%s\n", action);
}

void buildCommandBody(const Command &command, char *body, size_t body_size) {
  if (command.kind == ControlKind::Mute) {
    snprintf(body, body_size,
             "{\"control\":\"%s\",\"value\":%s,\"final\":%s}",
             controlName(command.kind),
             command.value ? "true" : "false",
             command.final_value ? "true" : "false");
  } else if (command.kind == ControlKind::Input) {
    snprintf(body, body_size,
             "{\"control\":\"input\",\"value\":\"%s\",\"final\":%s}",
             command.text, command.final_value ? "true" : "false");
  } else {
    snprintf(body, body_size,
             "{\"control\":\"%s\",\"value\":%d,\"final\":%s}",
             controlName(command.kind), command.value,
             command.final_value ? "true" : "false");
  }
}

bool broadcastCommand(const Command &command, String &response,
                      uint32_t timeout_ms) {
  if (WiFi.status() != WL_CONNECTED || !discovery_started) return false;
  String value;
  if (command.kind == ControlKind::Input) {
    value = command.text;
  } else {
    value = String(command.value);
  }
  String command_id = String(command.sequence);
  String unsigned_message =
      "AZORIA_TOUCH_COMMAND_V1|" + device_id + "|" +
      command_boot_nonce + "|" + command_id + "|" +
      controlName(command.kind) + "|" + value + "|" +
      String(command.final_value ? "1" : "0");
  pending_result_command_id = command_id;
  pending_result_control = controlName(command.kind);
  pending_result_response = "";
  pending_result_ready = false;

  sendCoordinationCommand(unsigned_message);
  if (!command.final_value) {
    response = "{\"accepted\":true,\"confirmed\":false}";
    return true;
  }

  uint32_t started = millis();
  uint32_t last_send = started;
  while (millis() - started < timeout_ms) {
    if (!isLatestCommand(command) || commandExpired(command)) break;
    handlePassiveDiscovery();
    if (pending_result_ready) {
      response = pending_result_response;
      pending_result_command_id = "";
      pending_result_control = "";
      return true;
    }
    // Repeating the same command ID is safe: the elected Desktop returns its
    // cached result instead of writing DDC/CI a second time.
    if (millis() - last_send >= 350) {
      sendCoordinationCommand(unsigned_message);
      last_send = millis();
    }
    delay(10);
  }
  pending_result_command_id = "";
  pending_result_control = "";
  return false;
}

enum class CommandResult : uint8_t {
  PreviewComplete,
  FinalConfirmed,
  FinalAccepted,
  FinalFailed,
  Superseded,
};

bool applyAcceptedResponse(const Command &command, const String &response) {
  if (!state_mutex || command.kind != ControlKind::Input ||
      !jsonBool(response, "accepted", false) ||
      jsonString(response, "value", "") != command.text ||
      jsonBool(response, "confirmed", false)) {
    return false;
  }
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  if (desired_sequences[kindIndex(command.kind)] != command.sequence) {
    xSemaphoreGive(state_mutex);
    return false;
  }
  strlcpy(remote_state.input, command.text, sizeof(remote_state.input));
  pendingFor(command.kind) = false;
  settle_until[kindIndex(command.kind)] = millis() + kConfirmedSettleMs;
  remote_state.online = true;
  strlcpy(remote_state.message, "Input command sent",
          sizeof(remote_state.message));
  ++remote_state.revision;
  xSemaphoreGive(state_mutex);
  Serial.printf("DDC_ACCEPTED,CONTROL=%s,SEQ=%lu,CONFIRMED=0\n",
                controlName(command.kind),
                static_cast<unsigned long>(command.sequence));
  return true;
}

CommandResult runCommand(const Command &command) {
  Serial.printf("CONTROL_DEQUEUED,CONTROL=%s,QUEUE_MS=%lu\n", controlName(command.kind),
                static_cast<unsigned long>(millis() - command.queued_at_ms));
  if (commandExpired(command)) {
    Serial.printf("DDC_EXPIRED,CONTROL=%s,SEQ=%lu\n",
                  controlName(command.kind),
                  static_cast<unsigned long>(command.sequence));
    if (isLatestCommand(command)) applyCommandFailure(command);
    return CommandResult::Superseded;
  }
  char body[112];
  buildCommandBody(command, body, sizeof(body));
  // Every UI action is delivered at most once. A delayed retry is more harmful
  // than a missed preview because it can overwrite a newer user choice.
  constexpr uint8_t max_attempts = 1;
  for (uint8_t attempt = 0; attempt < max_attempts; ++attempt) {
    // Never send or acknowledge a stale final. Slider previews are also safe
    // to drop once a newer desired value exists.
    if (!isLatestCommand(command)) {
      Serial.printf("DDC_SUPERSEDED,CONTROL=%s,SEQ=%lu,FINAL=%d\n",
                    controlName(command.kind),
                    static_cast<unsigned long>(command.sequence),
                    command.final_value ? 1 : 0);
      return CommandResult::Superseded;
    }

    String response;
    bool accepted = false;
    if (WiFi.status() == WL_CONNECTED) {
      accepted = broadcastCommand(
          command, response,
          command.final_value ? kFinalRequestTimeoutMs
                              : kDefaultRequestTimeoutMs);
      Serial.printf("TRANSPORT=WIFI_COORDINATION,path=/v1/control,accepted=%d\n",
                    accepted ? 1 : 0);
    }
    if (!accepted &&
        (!isLatestCommand(command) || commandExpired(command))) {
      if (isLatestCommand(command)) applyCommandFailure(command);
      Serial.printf("DDC_SUPERSEDED,CONTROL=%s,SEQ=%lu,FINAL=%d\n",
                    controlName(command.kind),
                    static_cast<unsigned long>(command.sequence),
                    command.final_value ? 1 : 0);
      return CommandResult::Superseded;
    }
    if (!accepted && bleTransportValidated()) {
      accepted = bleTransportRequest(
          "POST", "/v1/control", body, response,
          command.final_value ? kFinalRequestTimeoutMs
                              : kDefaultRequestTimeoutMs);
      Serial.printf("TRANSPORT=BLE,path=/v1/control,accepted=%d\n",
                    accepted ? 1 : 0);
    }
    if (!command.final_value) {
      if (!accepted) {
        Serial.printf("DDC_PREVIEW_FAILED,CONTROL=%s,SEQ=%lu\n",
                      controlName(command.kind),
                      static_cast<unsigned long>(command.sequence));
      }
      // Preview traffic is deliberately best effort. Its response never
      // commits monitor state, clears pending, schedules status, or declares
      // the Desktop unavailable.
      return CommandResult::PreviewComplete;
    }

    if (accepted && applyConfirmedResponse(command, response)) {
      return CommandResult::FinalConfirmed;
    }
    if (accepted && applyAcceptedResponse(command, response)) {
      return CommandResult::FinalAccepted;
    }
    if (accepted && !jsonBool(response, "accepted", false)) {
      if (command.kind == ControlKind::Input) {
        applyCommandFailure(command, inputRejection(jsonString(response, "error", "").c_str()));
        return CommandResult::FinalFailed;
      }
      Serial.printf("DDC_REJECTED,CONTROL=%s,SEQ=%lu\n",
                    controlName(command.kind),
                    static_cast<unsigned long>(command.sequence));
      break;
    }
    if (accepted) {
      Serial.printf("DDC_UNCONFIRMED,CONTROL=%s,SEQ=%lu,ATTEMPT=%u\n",
                    controlName(command.kind),
                    static_cast<unsigned long>(command.sequence),
                    static_cast<unsigned>(attempt + 1));
    }

  }

  if (!isLatestCommand(command)) return CommandResult::Superseded;
  applyCommandFailure(command);
  return CommandResult::FinalFailed;
}

bool readPower() {
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  const uint8_t index = bluetooth_device_index;
  power_sync_requested = false;
  xSemaphoreGive(state_mutex);
  String response;
  if (!request("GET", String("/v1/power/status?device=") + index, nullptr, response, 5000)) {
    // Older Desktop builds only expose the unparameterized endpoint.
    if (!request("GET", "/v1/power/status", nullptr, response, 5000)) {
      xSemaphoreTake(state_mutex, portMAX_DELAY);
      remote_state.power_data_available = false;
      if (index == bluetooth_device_index) {
        remote_state.bluetooth_pending = false;
        remote_state.bluetooth_available = false;
      }
      ++remote_state.revision;
      xSemaphoreGive(state_mutex);
      return false;
    }
  }
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  remote_state.power_supported = jsonBool(response, "supported", false);
  remote_state.external_screens_off = jsonBool(response, "off", false);
  remote_state.external_power_linked = jsonBool(response, "linked", false);
  remote_state.power_busy = jsonBool(response, "busy", false);
  remote_state.external_screen_count = static_cast<uint8_t>(constrain(jsonInt(response, "externalCount", 0), 0, 255));
  const int battery_start = jsonValueStart(response, "batteryLevel");
  remote_state.battery_percent = battery_start < 0 || response[battery_start] == 'n' ? -1 : static_cast<int16_t>(constrain(jsonInt(response, "batteryLevel", -1), -1, 100));
  strlcpy(remote_state.battery_status, jsonString(response, "batteryStatus", "unknown").c_str(), sizeof(remote_state.battery_status));
  strlcpy(remote_state.power_mode, jsonString(response, "mode", "unknown").c_str(), sizeof(remote_state.power_mode));
  remote_state.power_data_available = jsonBool(response, "dataAvailable", true);
  if (index == bluetooth_device_index) {
    remote_state.bluetooth_available = jsonBool(response, "bluetoothAvailable", false);
    remote_state.bluetooth_pending = false;
    remote_state.bluetooth_count = constrain(jsonInt(response, "bluetoothCount", 0), 0, 255);
    remote_state.bluetooth_index = constrain(jsonInt(response, "bluetoothIndex", 0), 0,
      max(0, static_cast<int>(remote_state.bluetooth_count) - 1));
    bluetooth_device_index = remote_state.bluetooth_index;
    strlcpy(remote_state.bluetooth_name, jsonString(response, "bluetoothName", "").c_str(), sizeof(remote_state.bluetooth_name));
    remote_state.bluetooth_percent = constrain(jsonInt(response, "bluetoothLevel", -1), -1, 100);
  }
  ++remote_state.revision;
  xSemaphoreGive(state_mutex);
  return true;
}

void sendBacklightEvent() {
  static uint32_t delivered = 0, next_attempt = 0;
  const uint32_t now = millis();
  if (static_cast<int32_t>(now - next_attempt) < 0 && next_attempt) return;
  portENTER_CRITICAL(&backlight_mux);
  const uint32_t pending = backlight_sequence - delivered;
  BacklightEvent event{};
  if (pending) {
    const uint32_t oldest = pending > kBacklightHistory ? backlight_sequence - kBacklightHistory : delivered;
    event = backlight_events[oldest % kBacklightHistory];
  }
  portEXIT_CRITICAL(&backlight_mux);
  if (!pending) return;
  char body[128];
  snprintf(body, sizeof(body), "{\"receipt\":\"%s/%s/%lu/%u/%lu\"}", device_id.c_str(),
           command_boot_nonce.c_str(), (unsigned long)event.sequence, event.awake ? 1 : 0,
           (unsigned long)(now - event.at_ms));
  String response;
  if (request("POST", "/v1/power/backlight", body, response)) {
    delivered = event.sequence;
    next_attempt = 0;
  } else {
    next_attempt = millis() + 15000;
  }
}

void remoteTask(void *) {
  uint32_t last_power = 0;
  uint32_t last_status = 0;
  uint32_t last_usage = 0;
  uint32_t last_computer = 0;
  uint32_t last_registration = 0;
  bool desktop_verified = false;
  uint8_t consecutive_status_failures = 0;
  for (;;) {
    bool ble_ready = bleTransportValidated();
    bool wifi_ready = WiFi.status() == WL_CONNECTED;
    const uint32_t now = millis();
    if (!wifi_ready) wifi_failure_since = 0;
    if (wifi_failure_since && now - wifi_failure_since >= 30000 &&
        (!last_wifi_reassociation || now - last_wifi_reassociation >= 120000) &&
        !usbWiFiBusy() && !remote_config.ssid.isEmpty()) {
      last_wifi_reassociation = now;
      wifi_failure_since = 0;
      desktop_verified = false;
      Serial.println("WIFI_RECOVERY,reassociating after desktop transport failures");
      WiFi.reconnect();
      ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(200));
      continue;
    }
    handlePassiveDiscovery();
    if ((!wifi_ready || remote_config.host.isEmpty()) && !ble_ready) {
      desktop_verified = false;
      if (!wifi_ready) {
        invalidateDiscoveredDesktop();
        updateReady(false, false, "Wi-Fi offline");
      } else {
        updateReady(false, false, "Waiting for AZORIA Desktop");
      }
      ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(100));
      continue;
    }
    // User input runs before registration and all background reads. A pending
    // target change must not sit behind the power collector or a status poll.
    Command command{};
    if (takeNextCommand(command)) {
      runCommand(command);
      last_status = millis();
      continue;
    }
    if (!desktop_verified) {
      if (wifi_ready && !remote_config.host.isEmpty()) {
        registerDevice();
        last_registration = millis();
      }
      if (!readStatus()) {
        if (++consecutive_status_failures >= 3) {
          invalidateDiscoveredDesktop();
          consecutive_status_failures = 0;
        }
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(900));
        continue;
      }
      consecutive_status_failures = 0;
      desktop_verified = true;
      last_status = millis();
    } else if (wifi_ready && !remote_config.host.isEmpty() &&
               millis() - last_registration >= kRegistrationIntervalMs) {
      registerDevice();
      last_registration = millis();
    }

    sendBacklightEvent();
    char power_action[12]{};
    xSemaphoreTake(state_mutex, portMAX_DELAY);
    if (pending_power_action[0]) {
      if (millis() - pending_power_at < kFinalMaxAgeMs) strlcpy(power_action, pending_power_action, sizeof(power_action));
      else { remote_state.power_pending=false; ++remote_state.revision; }
      pending_power_action[0] = 0;
    }
    xSemaphoreGive(state_mutex);
    if (power_action[0]) {
      String response;
      const String body = "{\"action\":\"" + String(power_action) + "\"}";
      const bool success = request("POST", "/v1/power/control", body.c_str(), response, 15000);
      updateMessage(success, success ? "Power command sent" : "Power command failed");
      xSemaphoreTake(state_mutex, portMAX_DELAY);
      remote_state.power_pending = pending_power_action[0] != 0;
      ++remote_state.revision;
      xSemaphoreGive(state_mutex);
      readPower(); last_power = millis();
      continue;
    }
    xSemaphoreTake(state_mutex, portMAX_DELAY);
    const bool sync_power = power_view_active && (power_sync_requested || millis() - last_power >= 5000);
    xSemaphoreGive(state_mutex);
    if (hasQueuedControl()) continue;
    if (sync_power) { readPower(); last_power = millis(); }
    if (hasQueuedControl()) continue;
    char music_action[16]{};
    uint32_t music_position_ms = 0;
    if (takeNextMusicCommand(music_action, sizeof(music_action), music_position_ms)) {
      runMusicCommand(music_action, music_position_ms);
      last_status = 0;
      continue;
    }
    if (takeNextCommand(command)) {
      runCommand(command);
      // A final control response already performs a targeted DDC readback and
      // is authoritative. Avoid an immediate five-control status sweep after
      // every drag; the normal idle probe still catches external OSD changes.
      last_status = millis();
      continue;
    }
    if (millis() - last_status >= kIdleStatusIntervalMs) {
      if (!readStatus()) {
        desktop_verified = false;
        ++consecutive_status_failures;
      } else {
        consecutive_status_failures = 0;
      }
      last_status = millis();
    }
    if (hasQueuedControl()) continue;
    xSemaphoreTake(state_mutex, portMAX_DELAY);
    const bool sync_usage = usage_sync_requested;
    xSemaphoreGive(state_mutex);
    if (desktop_verified && (sync_usage || millis() - last_usage >= 15000)) {
      readUsage();
      last_usage = millis();
    }
    if (hasQueuedControl()) continue;
    xSemaphoreTake(state_mutex, portMAX_DELAY);
    const bool sync_computer = computer_view_active && (computer_sync_requested || millis() - last_computer >= 2000);
    computer_sync_requested = false;
    xSemaphoreGive(state_mutex);
    if (desktop_verified && sync_computer) {
      readComputer();
      last_computer = millis();
    }
    ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(60));
  }
}

bool enqueueLatest(Command command) {
  if (!state_mutex || !remote_task_handle) return false;
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  command.sequence = next_sequence++;
  command.queued_at_ms = millis();
  const size_t index = kindIndex(command.kind);
  latest_commands[index] = command;
  command_available[index] = true;
  setDesiredLocked(command);
  xSemaphoreGive(state_mutex);
  wakeRemoteTask();
  return true;
}

}  // namespace

void reportBacklight(bool awake) {
  const uint32_t now = millis();
  portENTER_CRITICAL(&backlight_mux);
  const uint32_t index = backlight_sequence++ % kBacklightHistory;
  backlight_events[index] = {backlight_sequence, now, awake};
  portEXIT_CRITICAL(&backlight_mux);
}

void startRemote(const DeviceConfig &config) {
  remote_config = config;
  Preferences preferences;
  if (preferences.begin("azoria", true)) {
    mergeInputIcons(remote_state.input_icons, preferences.getString("inputIcons", "").c_str());
    preferences.end();
  }
  if (!music_artwork_pixels) {
    music_artwork_pixels = static_cast<uint8_t *>(
        heap_caps_calloc(kMusicArtworkBytes, 1,
                         MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (!music_artwork_pixels) {
      Serial.println("Music artwork disabled: PSRAM allocation failed");
    }
  }
  device_id = touchDeviceId();
  char boot_nonce[9]{};
  snprintf(boot_nonce, sizeof(boot_nonce), "%08lx",
           static_cast<unsigned long>(esp_random()));
  command_boot_nonce = boot_nonce;
  device_hostname = "azoria-touch-" + device_id.substring(device_id.length() - 6);
  device_hostname.toLowerCase();
  state_mutex = xSemaphoreCreateMutex();
  if (!state_mutex) {
    Serial.println("DDC command scheduler allocation failed");
    return;
  }
  if (!startBleTransport(device_hostname, remote_config.token)) {
    Serial.println("BLE transport initialization failed");
  }
  if (xTaskCreatePinnedToCore(remoteTask, "ddc-network", kRemoteTaskStackSize,
                            nullptr, 1, &remote_task_handle, 0) != pdPASS) {
    Serial.println("DDC network task creation failed");
    remote_task_handle = nullptr;
  }
  Serial.println("AZORIA Touch ready: waiting for Desktop discovery, BLE fallback enabled");
}

bool queuePowerControl(const char *action) {
  if (!state_mutex || !action || (strcmp(action, "off") && strcmp(action, "on") && strcmp(action, "link-on") && strcmp(action, "link-off"))) return false;
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  strlcpy(pending_power_action, action, sizeof(pending_power_action));
  pending_power_at = millis(); remote_state.power_pending = true; ++remote_state.revision;
  xSemaphoreGive(state_mutex);
  wakeRemoteTask(); return true;
}

void selectBluetoothDevice(uint8_t index) {
  if (!state_mutex) return;
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  if (index < remote_state.bluetooth_count) {
    bluetooth_device_index = index;
    remote_state.bluetooth_pending = true;
    power_sync_requested = true;
    ++remote_state.revision;
  }
  xSemaphoreGive(state_mutex);
  wakeRemoteTask();
}

void setPowerViewActive(bool active) {
  if (!state_mutex) return;
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  power_view_active = active;
  if (active) power_sync_requested = true;
  xSemaphoreGive(state_mutex);
  wakeRemoteTask();
}

DeviceConfig getDesktopConfig() {
  return remote_config;
}

RemoteState getRemoteState() {
  RemoteState copy;
  if (!state_mutex) return remote_state;
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  copy = remote_state;
  xSemaphoreGive(state_mutex);
  return copy;
}

void selectUsageProvider(uint8_t index) {
  if (!state_mutex) return;
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  usage_provider_index = min(static_cast<uint8_t>(19), index);
  // Hide the previous account immediately while the new account is loading.
  remote_state.usage.api_available = false;
  remote_state.usage.api_error = false;
  remote_state.usage.api_stale = false;
  remote_state.usage.provider_index = usage_provider_index;
  strlcpy(remote_state.usage.api_name, "Loading", sizeof(remote_state.usage.api_name));
  ++remote_state.usage.revision;
  usage_sync_requested = true;
  xSemaphoreGive(state_mutex);
  wakeRemoteTask();
}

void requestUsageSync() {
  if (!state_mutex) return;
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  usage_sync_requested = true;
  xSemaphoreGive(state_mutex);
  wakeRemoteTask();
}

void setComputerViewActive(bool active) {
  if (!state_mutex) return;
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  computer_view_active = active;
  computer_sync_requested = active;
  xSemaphoreGive(state_mutex);
  wakeRemoteTask();
}

bool queueNumericControl(const char *control, int value, bool final_value) {
  Command command{};
  command.value = constrain(value, 0, 100);
  command.final_value = final_value;
  if (!strcmp(control, "brightness")) {
    command.kind = ControlKind::Brightness;
  } else if (!strcmp(control, "volume")) {
    command.kind = ControlKind::Volume;
  } else {
    return false;
  }
  return enqueueLatest(command);
}

bool queueBooleanControl(const char *control, bool value) {
  Command command{};
  if (!strcmp(control, "mute")) {
    command.kind = ControlKind::Mute;
  } else {
    return false;
  }
  command.value = value ? 1 : 0;
  command.final_value = true;
  return enqueueLatest(command);
}

bool queueStringControl(const char *control, const char *value) {
  if (strcmp(control, "input") || !value) return false;
  Command command{};
  command.kind = ControlKind::Input;
  strlcpy(command.text, value, sizeof(command.text));
  command.final_value = true;
  return enqueueLatest(command);
}

void copyMusicArtwork(uint8_t *pixels, size_t size) {
  if (!state_mutex || !music_artwork_pixels || !pixels ||
      size != kMusicArtworkBytes) return;
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  memcpy(pixels, music_artwork_pixels, kMusicArtworkBytes);
  xSemaphoreGive(state_mutex);
}

bool queueMusicControl(const char *action, uint32_t position_ms) {
  if (!state_mutex || !remote_task_handle || !action ||
      (strcmp(action, "previous") && strcmp(action, "toggle-play") &&
       strcmp(action, "next") && strcmp(action, "cycle-mode") && strcmp(action, "seek"))) {
    return false;
  }
  xSemaphoreTake(state_mutex, portMAX_DELAY);
  if (music_command_count >= 4 || (!strcmp(action, "seek") &&
      (!remote_state.music_can_seek || !remote_state.music_duration_ms))) {
    xSemaphoreGive(state_mutex);
    return false;
  }
  uint8_t tail = (music_command_head + music_command_count) % 4;
  strlcpy(music_commands[tail], action, sizeof(music_commands[tail]));
  music_command_positions[tail] = min(position_ms, remote_state.music_duration_ms);
  ++music_command_count;
  if (!strcmp(action, "seek")) {
    remote_state.music_position_ms = music_command_positions[tail];
  } else if (!strcmp(action, "toggle-play")) {
    remote_state.music_playing = !remote_state.music_playing;
  } else if (!strcmp(action, "cycle-mode")) {
    const char *next = !strcmp(remote_state.music_mode, "order") ? "list" :
                       !strcmp(remote_state.music_mode, "list") ? "track" :
                       !strcmp(remote_state.music_mode, "track") ? "shuffle" :
                       !strcmp(remote_state.music_mode, "shuffle") ? "order" : "unknown";
    strlcpy(remote_state.music_mode, next, sizeof(remote_state.music_mode));
  }
  ++remote_state.revision;
  xSemaphoreGive(state_mutex);
  wakeRemoteTask();
  return true;
}

}  // namespace DisplayControl
