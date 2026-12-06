#include <cassert>
#include "features/display_control/input_icons.h"

int main() {
  char icons[5] = "wmld";
  assert(DisplayControl::mergeInputIcons(icons, "l---"));
  assert(DisplayControl::mergeInputIcons(icons, "--w-"));
  assert(std::strcmp(icons, "lmwd") == 0);
  assert(!DisplayControl::mergeInputIcons(icons, "----"));
  assert(!DisplayControl::mergeInputIcons(icons, "w--?"));
  assert(!DisplayControl::mergeInputIcons(icons, "m"));
  assert(!DisplayControl::mergeInputIcons(icons, "lmwd"));
  assert(std::strcmp(icons, "lmwd") == 0);
}
