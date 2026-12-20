"""Render and exercise the Touch album and TF pages on desktop LVGL.

Requires GCC/G++, Pillow and the project's PlatformIO LVGL dependency.
Only generated pictures and mock storage are used. No device is accessed.
"""
import concurrent.futures
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from PIL import Image, ImageChops
from compact_fonts import font_source


root = Path(__file__).resolve().parents[2]
build = root / "out/touch-album-preview"
build.mkdir(parents=True, exist_ok=True)
source = root / "firmware/src"
lvgl = root / "firmware/.pio/libdeps/viewe_uedx48480040e_wb_a/lvgl"
gcc, cxx = shutil.which("gcc"), shutil.which("g++")
if not gcc or not cxx or not (lvgl / "lvgl.h").exists():
    raise SystemExit("Install GCC, G++ and the project's LVGL dependency before running this preview")

(build / "Arduino.h").write_text("""#pragma once
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <algorithm>
struct String : std::string {
  using std::string::string;
  String(const std::string &value) : std::string(value) {}
  bool isEmpty() const { return empty(); }
};
using std::min;
using std::max;
template<class T> T constrain(T v, T lo, T hi) { return std::clamp(v, lo, hi); }
uint32_t millis();
struct NativeSerial {
  template<class... T> void printf(const char *, T...) {}
  void println(const char *) {}
};
inline NativeSerial Serial;
""", encoding="utf-8")
(build / "FS.h").write_text("#pragma once\nnamespace fs { class FS; }\n", encoding="utf-8")
(build / "esp_heap_caps.h").write_text("""#pragma once
#include <cstdlib>
#define MALLOC_CAP_SPIRAM 1
#define MALLOC_CAP_8BIT 2
inline void *heap_caps_malloc(size_t size, int) { return malloc(size); }
inline void heap_caps_free(void *p) { free(p); }
""", encoding="utf-8")

# Use the firmware's own first-run pet image and palette, without any card I/O.
store = (source / "features/touch_extras/store.cpp").read_text(encoding="utf-8")
pet = store[store.index("constexpr char cat"):store.index("}  // namespace\n\nvoid mount")]
pet += store[store.index("const uint16_t petPalette"):store.index("const uint8_t *petFrames")]
(build / "pet.inc").write_text(pet, encoding="utf-8")

flags = ["-O1", "-DLV_CONF_SKIP", "-DLV_COLOR_DEPTH=16", "-DLV_COLOR_16_SWAP=0",
         "-DLV_MEM_CUSTOM=1", "-DLV_FONT_FMT_TXT_LARGE=0", "-DLV_USE_FONT_COMPRESSED=1"]
flags += [f"-DLV_FONT_MONTSERRAT_{size}=1" for size in (14, 16, 18, 22, 28, 36, 48)]
flags += ["-I", str(lvgl), "-I", str(build), "-I", str(source)]
# Match preview_usage.py's indexed C objects, and always rebuild the UI .cpp files.
base = list((lvgl / "src").rglob("*.c"))
base += [source / "ui/assets" / name for name in (
    "azoria_font_zh_16.c", "azoria_font_zh_28.c", "azoria_font_latin_16.c",
    "azoria_font_latin_28.c", "azoria_font_din_condensed_48.c")]
sources = base + [source / "ui/assets/azoria_font_din_condensed_16.c",
                  source / "features/touch_extras/view.cpp", source / "features/wallpaper/album_view.cpp",
                  root / "firmware/tests/album-preview.cpp"]


def compile_source(pair):
    index, path = pair
    if index < len(base):
        cached = root / "out/touch-usage-preview" / f"compact-part-{index}.o"
        modified = path.stat().st_mtime
        if path.name.startswith("azoria_font_zh_"):
            modified = max(modified, Path(__file__).with_name("compact_fonts.py").stat().st_mtime)
        if cached.exists() and cached.stat().st_mtime >= modified:
            return cached
    path = font_source(path, build)
    obj = build / (hashlib.sha256(str(path).encode()).hexdigest()[:16] + ".o")
    if path.suffix == ".cpp" or not obj.exists() or obj.stat().st_mtime < path.stat().st_mtime:
        compiler = [cxx, "-std=c++17"] if path.suffix == ".cpp" else [gcc]
        subprocess.run(compiler + flags + ["-c", str(path), "-o", str(obj)], check=True)
    return obj


with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
    objects = list(pool.map(compile_source, enumerate(sources)))
response = build / "objects.rsp"
response.write_text("\n".join(f'"{obj.as_posix()}"' for obj in objects), encoding="utf-8")
exe = build / ("preview.exe" if os.name == "nt" else "preview")
subprocess.run([cxx, "@" + str(response), "-o", str(exe), "-lm"], check=True)
frames = {}
with tempfile.TemporaryDirectory(dir=build) as output:
    result = subprocess.run([str(exe)], cwd=output)
    for ppm in Path(output).glob("*.ppm"):
        with Image.open(ppm) as picture:
            picture.save(build / f"{ppm.stem}.png")
            frames[ppm.stem] = picture.copy()
    result.check_returncode()

# Pin the unfilled menu, button and page margins to the display's pure black.
for name, points in {
    "shelf": [(0, 0), (35, 35), (250, 105), (221, 355), (267, 409)],
    "album": [(0, 0), (35, 35), (240, 190), (45, 355), (58, 425)],
    "memory": [(0, 0), (35, 35), (390, 194), (35, 430)],
    "pet": [(0, 0), (35, 35), (77, 190), (155, 432)],
}.items():
    for point in points:
        if frames[name].getpixel(point) != (0, 0, 0):
            raise RuntimeError(f"Unexpected background on {name} at {point}")

# Verify that the corresponding visible pixels changed, even if the callbacks ran.
for initial, updated, region in [
    ("album", "album-page", (60, 120, 200, 240)),
    ("album", "album-missing", (60, 120, 200, 240)),
    ("memory-long", "memory-scrolled", (54, 260, 380, 355)),
    ("pet", "pet-sleep", (180, 160, 300, 240)),
    ("pet", "pet-music", (150, 160, 330, 240)),
]:
    diff = ImageChops.difference(frames[initial].crop(region), frames[updated].crop(region))
    if not diff.getbbox():
        raise RuntimeError(f"Rendered region remained unchanged in {updated}")

overview = Image.new("RGB", (960, 960))
for i, name in enumerate(("shelf", "album", "memory", "pet-music")):
    overview.paste(frames[name], (i % 2 * 480, i // 2 * 480))
overview.save(build / "overview.png")
print(f"Actual 480x480 LVGL album previews: {build}")
