#include <cassert>
#include "platform/touch_contact_filter.h"

int main() {
  TouchContactFilter filter;
  Board::TouchPoint first{100, 100, -1, Board::TouchEvent::PressDown};
  Board::TouchPoint moving{180, 100, -1, Board::TouchEvent::Contact};
  assert(!filter.update(1, first, 0));
  assert(filter.update(1, moving, 8));  // A fast swipe starts without a pause.
  assert(filter.point().x == 180);
  assert(filter.origin().x == 100);
  assert(filter.update(0, {}, 16));     // A brief report gap preserves dragging.
  assert(filter.update(-1, {}, 24));
  assert(filter.update(1, moving, 32));
  assert(filter.update(0, {}, 40));
  assert(filter.update(0, {}, 48));
  assert(!filter.update(0, {}, 56));
  assert(filter.releasedDurationMs() == 40);
  assert(!filter.update(1, first, 64)); // An isolated noise report isn't a press.
  assert(!filter.update(0, {}, 72));
  assert(!filter.update(1, moving, 80));
  assert(filter.update(1, moving, 88));
  assert(filter.origin().x == 180);
  filter.reset();                 // Sleep does not leave a contact held.
  assert(!filter.update(0, {}, 96));
  assert(!filter.update(1, moving, 0xfffffff0u));
  // The sampling clock wraps while the finger is down.
  assert(filter.update(1, moving, 0xfffffff8u));
  assert(filter.update(0, {}, 0));
  assert(filter.update(0, {}, 8));
  assert(!filter.update(0, {}, 16));
  assert(filter.releasedDurationMs() == 16);
}
