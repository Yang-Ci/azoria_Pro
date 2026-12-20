#include <cassert>
#include <initializer_list>
#include "features/display_control/desktop_host.h"
#include "features/display_control/input_targets.h"

int main() {
  using namespace DisplayControl;
  InputTargets targets;
  assert(!std::strcmp(targets.values, "?????"));
  assert(!targets.reported && targets.selectableAsCurrent(3));
  assert(!targets.selectableAsCurrent(-1) && !targets.selectableAsCurrent(kInputCount));
  assert(inputIndex("dp1") == 0 && inputIndex("hdmi1") == 1 && inputIndex("hdmi2") == 2);
  assert(inputIndex("usbc") == 3 && inputIndex("internal") == 4);
  assert(inputIndex(nullptr) == -1 && inputIndex("usb") == -1);
  assert(targets.update("?????") && targets.reported);
  assert(!targets.selectableAsCurrent(3));
  targets.reject("usbc", '0');
  targets.reject("dp1", 'x');
  targets.reject("bogus", 'a');
  assert(!std::strcmp(targets.values, "???0?"));
  InputTargets local;
  assert(local.update(targets) && !local.update(targets));
  assert(!local.selectableAsCurrent(0) && !local.selectableAsCurrent(3));
  assert(local.update(nullptr) && local.selectableAsCurrent(3));
  local.reject("hdmi1", 'a');
  assert(!local.selectableAsCurrent(1) && local.selectableAsCurrent(3));
  assert(targets.update("01az?"));
  assert(!targets.update("01az?"));
  assert(targets.selectableAsCurrent(1) && !targets.selectableAsCurrent(4));
  assert(!std::strcmp(inputNotice(targets.values[0]), "该通道暂时没有设备"));
  assert(!inputNotice('1') && !inputNotice('?'));
  assert(inputRejection("ambiguous") == 'a');
  assert(inputRejection("asleep") == 'z');
  assert(inputRejection("no-device") == '0');
  assert(!inputRejection("desktop") && !inputRejection(nullptr));
  for (auto invalid : {"", "1111", "01111x", "111.1", "111 1"}) {
    assert(!InputTargets::valid(invalid));
    assert(targets.update("00001"));
    assert(targets.update(invalid));
    assert(!std::strcmp(targets.values, "?????"));
  }
  assert(!targets.update(nullptr));

  DesktopHost host;
  assert(host.heartbeat(1, true, 200));
  assert(!host.heartbeat(2, false, 1100));
  assert(!host.accepts(2, 2599));
  assert(host.heartbeat(2, true, 2600));
  assert(!host.accepts(1, 2601));
  assert(host.heartbeat(2, false, 2602));  // explicit handover
  assert(host.heartbeat(1, true, UINT32_MAX - 399));
  assert(!host.accepts(2, 1999));
  assert(host.accepts(2, 2000));
}
