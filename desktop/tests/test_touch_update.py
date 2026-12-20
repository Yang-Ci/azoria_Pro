"""Offline update checks. No serial ports or actual esptool required."""

import hashlib
from pathlib import Path
import struct
import sys
import tempfile
import unittest
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import touch_update as updater


def record(sequence, state=2):
    raw = struct.pack("<I", sequence)
    return raw + b"\xff" * 20 + struct.pack("<II", state, zlib.crc32(raw, 0xFFFFFFFF))


def region(first=None, second=None):
    data = bytearray(b"\xff" * 65536)
    table = b"".join(struct.pack("<HBBII16sI", 0x50AA, *entry, 0) for entry in updater.LAYOUT)
    table += b"\xeb\xeb" + b"\xff" * 14 + hashlib.md5(table).digest()
    data[0x8000:0x8000 + len(table)] = table
    for offset, entry in ((0xE000, first), (0xF000, second)):
        if entry is not None:
            data[offset:offset + len(entry)] = entry
    return data


class FakeChip:
    CHIP_NAME = "ESP32-S3"

    def read_mac(self):
        return bytes.fromhex("aabbcc112233")

    def get_flash_encryption_enabled(self):
        return False

    def get_secure_boot_enabled(self):
        return False


class FakeTool:
    def __init__(self, boot):
        self.boot = boot
        self.writes = []
        self.verifications = []
        self.capacity = "16MB"
        self.truncate = False
        self.old = b"AZORIA_TOUCH_V1 AZORIA Touch"
        self.fail_verify = False

    def detect_flash_size(self, esp):
        return self.capacity

    def read_flash(self, esp, offset, length, no_progress):
        if not offset:
            return self.boot
        return self.old.ljust(length - int(self.truncate), b"\xff")

    def write_flash(self, esp, data, **flags):
        self.writes.append((data, flags))

    def verify_flash(self, esp, data, **flags):
        self.verifications.append((data, flags))
        if self.fail_verify:
            raise RuntimeError("mismatch")


class UpdateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        self.image = b"\xe9" + b"\0" * 4095
        (self.directory / "firmware.bin").write_bytes(self.image)
        self.digest = hashlib.sha256(self.image).hexdigest()
        self.chip = FakeChip()
        self.tool = FakeTool(region(record(1), record(4)))

    def run_update(self, mac="aabbcc112233"):
        return updater.update(self.chip, self.tool, self.directory, mac, self.digest)

    def test_arduino_initial_otadata_and_both_slot_orders(self):
        # Exact first 32 bytes at each sector in Arduino boot_app0.bin.
        first = bytes.fromhex("01000000" + "ff" * 24 + "9a984347")
        unused = b"\0" * 4 + b"\xff" * 28
        self.assertEqual(updater.application_slot(region(first, unused)), 0)
        self.assertEqual(updater.application_slot(region(record(6), record(5))), 1)
        self.assertEqual(updater.application_slot(region(record(6), record(7))), 0)
        self.assertEqual(updater.application_slot(region(None, record(8))), 1)

    def test_invalid_metadata_never_selects_a_default(self):
        for invalid in (region(), region(record(0)), region(record(2, 0)),
                        region(record(1), record(2, 1)), region(record(4, 3)),
                        region(record(4, 4)), region(record(9, 5)), b""):
            with self.assertRaises(updater.UpdateError):
                updater.application_slot(invalid)
        for position in (0x8000, 0x8050, 0x80D1, 0xE01C, 0xF01C):
            corrupt = region(record(5), record(4))
            corrupt[position] ^= 1
            with self.assertRaises(updater.UpdateError):
                updater.application_slot(corrupt)

    def test_backups_precede_single_slot_write_and_verification(self):
        self.assertEqual(self.run_update(""), 1)
        self.assertEqual((self.directory / "boot-control.bin").read_bytes(), self.tool.boot)
        self.assertEqual((self.directory / "previous-app1.bin").stat().st_size, 0x640000)
        flags = dict(flash_mode="keep", flash_freq="keep", flash_size="keep")
        self.assertEqual(self.tool.writes, [([(0x650000, self.image)], flags)])
        self.assertEqual(self.tool.verifications, self.tool.writes)

    def test_incomplete_backup_never_writes(self):
        self.tool.truncate = True
        with self.assertRaisesRegex(updater.UpdateError, "backup"):
            self.run_update()
        self.assertFalse(self.tool.writes)

    def test_changed_image_never_writes(self):
        self.digest = "0" * 64
        with self.assertRaisesRegex(updater.UpdateError, "image"):
            self.run_update()
        self.assertFalse(self.tool.writes)

    def test_mismatched_device_never_writes(self):
        with self.assertRaisesRegex(updater.UpdateError, "identity"):
            self.run_update("112233445566")
        self.tool.capacity = "8MB"
        with self.assertRaisesRegex(updater.UpdateError, "capacity"):
            self.run_update()
        self.tool.capacity = "16MB"
        self.tool.old = b"unrelated firmware"
        with self.assertRaisesRegex(updater.UpdateError, "identity"):
            self.run_update("")
        self.assertFalse(self.tool.writes)

    def test_failed_verification_is_never_reported_as_success(self):
        self.tool.fail_verify = True
        with self.assertRaisesRegex(updater.UpdateError, "write"):
            self.run_update()
        self.assertEqual(len(self.tool.writes), 1)
        self.assertEqual(len(self.tool.verifications), 1)


if __name__ == "__main__":
    unittest.main()
