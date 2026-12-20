#pragma once

#include <cstdint>

namespace DisplayControl {

// Keep status and input availability on the elected host. Match the
// desktop peer expiry, including across a millis() wrap.
struct DesktopHost {
  uint32_t address = 0;
  uint32_t seen_at = 0;

  bool accepts(uint32_t sender, uint32_t now) const {
    return !address || sender == address || now - seen_at >= 2400;
  }

  bool heartbeat(uint32_t sender, bool elected, uint32_t now) {
    if (!accepts(sender, now)) return false;
    address = elected ? sender : 0;
    seen_at = now;
    return true;
  }
};

}  // namespace DisplayControl
