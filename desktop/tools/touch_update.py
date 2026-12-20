"""Back up a Touch and update only the verified active application slot."""

import hashlib
import os
from pathlib import Path
import struct
import sys
import zlib


# Matches firmware/partitions.csv. Refuse unfamiliar boards or layouts.
LAYOUT = (
    (1, 2, 0x9000, 0x5000, b"nvs"),
    (1, 0, 0xE000, 0x2000, b"otadata"),
    (0, 0x10, 0x10000, 0x640000, b"app0"),
    (0, 0x11, 0x650000, 0x640000, b"app1"),
    (1, 0x82, 0xC90000, 0x360000, b"spiffs"),
    (1, 3, 0xFF0000, 0x10000, b"coredump"),
)
KEEP = dict(flash_mode="keep", flash_freq="keep", flash_size="keep")


class UpdateError(Exception):
    pass


def application_slot(boot):
    if len(boot) != 0x10000:
        raise UpdateError("layout")
    table = boot[0x8000:0x9000]
    for index, expected in enumerate(LAYOUT):
        magic, kind, subtype, start, size, label, flags = struct.unpack_from(
            "<HBBII16sI", table, index * 32
        )
        if (magic != 0x50AA or flags != 0 or
                (kind, subtype, start, size, label.rstrip(b"\0")) != expected):
            raise UpdateError("layout")
    end = len(LAYOUT) * 32
    checksum = b"\xeb\xeb" + b"\xff" * 14 + hashlib.md5(table[:end]).digest()
    if table[end:end + 32] != checksum or table[end + 32:end + 64] != b"\xff" * 32:
        raise UpdateError("layout")

    # ESP-IDF esp_ota_select_entry_t stores a CRC of the little-endian sequence.
    sequences = []
    for offset in (0xE000, 0xF000):
        entry = boot[offset:offset + 32]
        # Arduino's initial boot_app0.bin uses a zero sequence in its unused copy.
        if entry in (b"\xff" * 32, b"\0" * 4 + b"\xff" * 28):
            continue
        seq, state, crc = struct.unpack("<I20xII", entry)
        if seq in (0, 0xFFFFFFFF) or crc != zlib.crc32(entry[:4], 0xFFFFFFFF):
            raise UpdateError("ota")
        # Only stable VALID or legacy UNDEFINED records are eligible.
        if state not in (2, 0xFFFFFFFF):
            raise UpdateError("ota")
        sequences.append(seq)
    if not sequences:
        raise UpdateError("ota")
    return (max(sequences) - 1) % 2


def backup(path, data, length):
    if not data or len(data) != length:
        raise UpdateError("backup")
    with path.open("xb") as output:
        output.write(data)
        output.flush()
        os.fsync(output.fileno())
    if path.read_bytes() != data:
        raise UpdateError("backup")


def update(esp, cmds, directory, expected_mac, expected_hash):
    if esp.CHIP_NAME != "ESP32-S3":
        raise UpdateError("chip")
    mac = bytes(esp.read_mac()).hex()
    if len(mac) != 12 or mac in ("0" * 12, "f" * 12) or (expected_mac and mac != expected_mac):
        raise UpdateError("identity")
    if esp.get_flash_encryption_enabled() or esp.get_secure_boot_enabled():
        raise UpdateError("protected")
    if cmds.detect_flash_size(esp) != "16MB":
        raise UpdateError("capacity")
    boot = cmds.read_flash(esp, 0, 0x10000, no_progress=True)
    backup(directory / "boot-control.bin", boot, 0x10000)
    slot = application_slot(boot)
    _, _, offset, size, _ = LAYOUT[2 + slot]
    old = cmds.read_flash(esp, offset, size, no_progress=True)
    backup(directory / f"previous-app{slot}.bin", old, size)
    # Windows may report only an interface suffix. In that case the caller
    # requires the live Touch handshake; also verify the running application.
    if not expected_mac and (b"AZORIA_TOUCH_V1" not in old or b"AZORIA Touch" not in old):
        raise UpdateError("identity")
    image = (directory / "firmware.bin").read_bytes()
    if (not 4096 <= len(image) <= size or image[0] != 0xE9 or
            hashlib.sha256(image).hexdigest() != expected_hash):
        raise UpdateError("image")
    # Pass the checked bytes to both operations, never re-open the chosen file.
    try:
        cmds.write_flash(esp, [(offset, image)], **KEEP)
        cmds.verify_flash(esp, [(offset, image)], **KEEP)
    except Exception as error:
        raise UpdateError("write") from error
    return slot


def main():
    os.umask(0o077)
    _, tools, port, directory, expected_mac, expected_hash = sys.argv
    sys.path.insert(0, tools)
    from esptool import cmds

    with cmds.detect_chip(port) as connection:
        try:
            if connection.CHIP_NAME != "ESP32-S3":
                raise UpdateError("chip")
            esp = cmds.run_stub(connection)
            esp.change_baud(921600)
            cmds.attach_flash(esp)
            slot = update(esp, cmds, Path(directory), expected_mac, expected_hash)
        finally:
            cmds.reset_chip(connection, "hard-reset")
    print(f"AZORIA_VERIFIED app{slot}")


if __name__ == "__main__":
    try:
        main()
    except UpdateError as error:
        print("AZORIA_UPDATE_ERROR", error)
        sys.exit(1)
    except Exception:
        print("AZORIA_UPDATE_ERROR tool")
        sys.exit(1)
