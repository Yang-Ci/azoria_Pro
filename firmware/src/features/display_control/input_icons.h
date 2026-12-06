#pragma once

#include <cstring>

namespace DisplayControl {

// DP, HDMI 1, HDMI 2, USB-C. A desktop only reports ports it can identify.
constexpr char kDefaultInputIcons[] = "wmld";

inline bool mergeInputIcons(char (&current)[5], const char *report) {
  if (std::strlen(report) != 4 || std::strspn(report, "wmld-") != 4) return false;
  bool changed = false;
  for (int index = 0; index < 4; ++index) {
    if (report[index] != '-' && report[index] != current[index]) {
      current[index] = report[index];
      changed = true;
    }
  }
  return changed;
}

}  // namespace DisplayControl
