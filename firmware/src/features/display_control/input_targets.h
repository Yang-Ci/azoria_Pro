#pragma once

#include <cstring>

namespace DisplayControl {

constexpr const char *kInputValues[] = {"dp1", "hdmi1", "hdmi2", "usbc", "internal"};
constexpr int kInputCount = sizeof(kInputValues) / sizeof(kInputValues[0]);

inline int inputIndex(const char *value) {
  if (value) {
    for (int index = 0; index < kInputCount; ++index) {
      if (!std::strcmp(value, kInputValues[index])) return index;
    }
  }
  return -1;
}

// DP, HDMI 1, HDMI 2, USB-C, PANEL. Never derive presence from saved OS icons.
// '1' selects a detected display. '?' permits manual switching on monitors
// that report input capabilities but not individual cable presence.
struct InputTargets {
  char values[kInputCount + 1] = "?????";
  bool reported = false;

  static bool valid(const char *report) {
    return report && std::strlen(report) == kInputCount && std::strspn(report, "01az?") == kInputCount;
  }

  bool update(const char *report) {
    const bool has_report = valid(report);
    const char *next = has_report ? report : "?????";
    if (reported == has_report && std::strcmp(values, next) == 0) return false;
    reported = has_report;
    std::memcpy(values, next, sizeof(values));
    return true;
  }

  bool update(const InputTargets &next) {
    if (reported == next.reported && std::strcmp(values, next.values) == 0) return false;
    *this = next;
    return true;
  }

  // Keep the old current-input behaviour with a legacy desktop. With a
  // map, only an observed input may be highlighted or suppress a retry.
  bool selectableAsCurrent(int index) const {
    return index >= 0 && index < kInputCount &&
           (values[index] == '1' || (!reported && values[index] == '?'));
  }

  void reject(const char *input, char reason) {
    const int index = inputIndex(input);
    if (index >= 0 && (reason == '0' || reason == 'a' || reason == 'z')) values[index] = reason;
  }
};

inline char inputRejection(const char *reason) {
  if (!reason) return 0;
  if (!std::strcmp(reason, "no-device")) return '0';
  if (!std::strcmp(reason, "ambiguous")) return 'a';
  if (!std::strcmp(reason, "asleep")) return 'z';
  return 0;
}

inline const char *inputNotice(char state) {
  switch (state) {
    case '0': return "该通道暂时没有设备";
    case 'a': return "请在桌面端选择显示器";
    case 'z': return "请先恢复外接屏";
    default: return nullptr;
  }
}

}  // namespace DisplayControl
