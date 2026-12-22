"""Read two NetEase keys without opening or locking Edge's live LevelDB."""
import ctypes
import json
import re
import struct
import sys
from pathlib import Path

STORE = Path.home() / ".config/microsoft-edge/Default/Local Storage/leveldb"
PREFIX = b"_https://music.163.com\x00\x01"
QUEUE = PREFIX + b"track-queue"
MODE = PREFIX + b"player-setting"
LIMIT = 12 * 1024 * 1024


def varint(buf, pos):
    value = 0
    for shift in range(0, 35, 7):
        byte = buf[pos]
        pos += 1
        value |= (byte & 127) << shift
        if byte < 128:
            return value, pos
    raise ValueError("invalid length")


def block(file, handle):
    offset, pos = varint(handle, 0)
    size, _ = varint(handle, pos)
    if size > LIMIT:
        raise ValueError("oversized block")
    file.seek(offset)
    buf, compression = file.read(size), file.read(1)
    if compression == b"\x01":
        snappy = ctypes.CDLL("libsnappy.so.1")
        length = ctypes.c_size_t()
        if snappy.snappy_uncompressed_length(buf, size, ctypes.byref(length)) or length.value > LIMIT:
            raise ValueError("invalid block")
        result = ctypes.create_string_buffer(length.value)
        if snappy.snappy_uncompress(buf, size, result, ctypes.byref(length)):
            raise ValueError("incomplete block")
        buf = result.raw
    elif compression != b"\x00":
        raise ValueError("unknown compression")
    end = len(buf) - 4 * (1 + int.from_bytes(buf[-4:], "little"))
    pos, key = 0, b""
    while pos < end:
        shared, pos = varint(buf, pos)
        extra, pos = varint(buf, pos)
        length, pos = varint(buf, pos)
        if shared > len(key) or pos + extra + length > end:
            raise ValueError("invalid entry")
        key = key[:shared] + buf[pos:pos + extra]
        pos += extra
        yield key, memoryview(buf)[pos:pos + length]
        pos += length


def table(file):
    file.seek(-48, 2)
    footer = file.read(48)
    _, pos = varint(footer, 0)
    _, pos = varint(footer, pos)
    # The index contains each block's upper bound. Skip unrelated key ranges.
    for end, handle in block(file, footer[pos:]):
        if end[:-8] < MODE:
            continue
        for key, value in block(file, handle):
            if key[:-8] in (MODE, QUEUE):
                yield key[:-8], int.from_bytes(key[-7:], "little"), bytes(value) if key[-8] == 1 else None
        if end[:-8] > QUEUE:
            break


def batches(file):
    # Write batches can span several 32 KiB log blocks.
    pending = None
    while page := file.read(32768):
        pos = 0
        while pos + 7 <= len(page):
            size, kind = struct.unpack_from("<HB", page, pos + 4)
            pos += 7
            if not kind or pos + size > len(page):
                break
            if kind in (1, 2):
                pending = bytearray()
            if pending is not None:
                pending.extend(page[pos:pos + size])
                if len(pending) > LIMIT:
                    raise ValueError("oversized batch")
                if kind in (1, 4):
                    yield pending
                    pending = None
            pos += size


def log(file):
    for data in batches(file):
        if MODE not in data and QUEUE not in data:
            continue
        seq, count = struct.unpack_from("<QI", data)
        pos = 12
        for n in range(count):
            kind = data[pos]
            length, pos = varint(data, pos + 1)
            key = bytes(data[pos:pos + length])
            pos += length
            size = 0
            if kind == 1:
                size, pos = varint(data, pos)
            if key in (MODE, QUEUE):
                yield key, seq + n, bytes(data[pos:pos + size]) if kind else None
            pos += size


def read_queue():
    latest = {}
    for path in STORE.iterdir():
        if path.suffix not in (".ldb", ".log") or not path.stem.isdigit() or path.is_symlink():
            continue
        with path.open("rb") as file:
            for key, seq, value in (table if path.suffix == ".ldb" else log)(file):
                if key not in latest or seq > latest[key][0]:
                    latest[key] = seq, value

    def decode(key):
        data = latest[key][1]
        return json.loads(data[1:].decode("latin1" if data[0] == 1 else "utf-16le"))

    return decode(QUEUE), decode(MODE).get("mode")


def normalize(value):
    return re.sub(r"[\s/、,，]+", "", value.casefold())


def select(tracks, mode, request):
    def artist(t):
        return "/".join(a["name"] for a in t["artists"])

    def match(item):
        title, singer = normalize(item["title"]), normalize(item["artist"])
        if not title or not singer:
            return None
        matches = [i for i, t in enumerate(tracks) if normalize(t["name"]) == title
                   and normalize(artist(t)) == singer
                   and (not item.get("album") or normalize(t["album"]["name"]) == normalize(item["album"]))
                   and (not item.get("durationMs") or abs(t["duration"] - item["durationMs"]) <= 3000)]
        return matches[0] if len(matches) == 1 else None

    def cover(index):
        return tracks[index]["album"].get("picUrl", "") if index is not None else ""

    current = match(request)
    if current is None:
        return None
    # Only the ordered list mode is supported. Never reorder, deduplicate or
    # wrap past the last saved entry, even if the site's saved index is stale.
    upcoming = []
    if mode == 4:
        for i in range(current + 1, min(len(tracks), current + 7)):
            t = tracks[i]
            upcoming.append(dict(title=t["name"], artist=artist(t), cover=cover(i)))
    return dict(current=cover(current), upcoming=upcoming,
                history=[cover(match(item)) for item in request["history"][:12]])


if __name__ == "__main__":
    try:
        print(json.dumps(select(*read_queue(), json.load(sys.stdin))))
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError, struct.error):
        print("null")
