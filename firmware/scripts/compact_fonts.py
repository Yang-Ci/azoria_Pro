"""Rebase the generated CJK glyph tables into LVGL's 20-bit bitmap windows.

Keep the compressed bitmap verbatim. Each window is a standard LVGL fallback
font pointing into that same array. No font converter is needed at build time.
"""
import os
import re
from pathlib import Path


def compact(source):
    head, tables = source.split("static const lv_font_fmt_txt_glyph_dsc_t glyph_dsc[] = {")
    descriptors, tables = tables.split("};", 1)
    lists, tables = tables.split("static const lv_font_fmt_txt_cmap_t cmaps[] =")
    maps, tail = tables.split("};", 1)
    template = tail.split("#if (LV_FONT_FMT_TXT_LARGE")[0]
    name = re.search(r"const lv_font_t (azoria_font_zh_\d+) =", template)[1]
    fallback = name.replace("_zh_", "_latin_")
    glyphs = descriptors.strip().splitlines()
    offsets = [int(re.search(r"bitmap_index = (\d+)", g)[1]) for g in glyphs]
    ranges = []
    for item in re.findall(r"\{([^{}]+)\}", maps):
        start, length, index = map(int, re.findall(r"= (\d+)", item)[:3])
        if "FORMAT0_TINY" in item and ranges and ranges[-1][0] + ranges[-1][1] == start:
            prev, count, first, spec = ranges[-1]
            if first + count == index and "FORMAT0_TINY" in spec:
                ranges[-1] = (prev, count + length, first, spec)
                continue
        ranges.append((start, length, index, item))

    # Split even a single contiguous CJK range when it crosses a window.
    windows = []
    for start, length, index, spec in ranges:
        while length:
            if not windows or offsets[index] - windows[-1][0] >= 1 << 20:
                windows.append((offsets[index], index, []))
            base, first, entries = windows[-1]
            count = length
            if "FORMAT0_TINY" in spec:
                count = 1
                while count < length and offsets[index + count] - base < 1 << 20:
                    count += 1
            # The pinned LVGL 8.4 decoder skips rcp > range_length, inclusive.
            entries.append(re.sub(r"\.range_start = .*?\.glyph_id_start = \d+",
                f".range_start = {start}, .range_length = {count - 1}, .glyph_id_start = {index - first + 1}", spec))
            start, index, length = start + count, index + count, length - count

    result = [head, lists]
    end = len(glyphs)
    for part in reversed(range(len(windows))):
        base, first, entries = windows[part]
        section = [glyphs[0]]
        for index in range(first, end):
            offset = offsets[index] - base
            if not 0 <= offset < 1 << 20:
                raise ValueError("Glyph outside compact bitmap window")
            section.append(re.sub(r"bitmap_index = \d+", f"bitmap_index = {offset}", glyphs[index]))
        end = first
        symbol = f"{name}_{part}" if part else name
        body = "static const lv_font_fmt_txt_glyph_dsc_t glyph_dsc[] = {\n" + "\n".join(section) + "\n};\n"
        body += "static const lv_font_fmt_txt_cmap_t cmaps[] = {\n{" + "},{".join(entries) + "}};\n"
        body += template.replace(name, symbol).replace(name.replace("_zh_", "_latin_"), fallback)
        body = body.replace(".glyph_bitmap = glyph_bitmap,", f".glyph_bitmap = glyph_bitmap + {base},")
        body = re.sub(r"\.cmap_num = \d+", f".cmap_num = {len(entries)}", body)
        result.append(re.sub(r"(?<!\.)\b(glyph_dsc|cmaps|cache|font_dsc)\b", rf"\1_{part}", body))
        fallback = symbol
    return "".join(result) + "\n#endif\n"


def font_source(path, build):
    if not path.name.startswith("azoria_font_zh_"):
        return path
    target = build / "compact" / path.name
    target.parent.mkdir(parents=True, exist_ok=True)
    output = compact(path.read_text(encoding="utf-8"))
    if not target.exists() or target.read_text(encoding="utf-8") != output:
        target.write_text(output, encoding="utf-8")
    return target


def build_font(env, node):
    target = font_source(Path(node.srcnode().get_abspath()), Path(env.subst("$BUILD_DIR")))
    return env.File(str(target))


if "Import" in globals():
    Import("env")
    font_pattern = "*/ui/assets/azoria_font_zh_*.c"
    if os.name == "nt":
        # pioarduino's Windows include shortener wraps early callbacks and
        # discards their source substitutions. Insert the generated source
        # immediately before that wrapper, after the framework is configured.
        process_project_deps = env.ProcessProjectDeps

        def build_project(env):
            env.Prepend(__PIO_BUILD_MIDDLEWARES=[(build_font, font_pattern)])
            return process_project_deps()

        env.AddMethod(build_project, "ProcessProjectDeps")
    else:
        env.AddBuildMiddleware(build_font, font_pattern)
