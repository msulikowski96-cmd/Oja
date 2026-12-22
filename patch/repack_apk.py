#!/usr/bin/env python3
"""Podmienia bundle JS w APK. Pozostałe pliki kopiuje bez rozpakowywania, bajt w bajt.

Użycie: repack_apk.py <oryginalny.apk> <nowy.bundle> <wynik-niepodpisany.apk>
"""
import struct
import sys
import zipfile
import zlib

BUNDLE = 'assets/index.android.bundle'
ALIGN_EXTRA = 0xD935  # pole "Android alignment", rozumiane przez apksigner


def main(source, bundle_path, output):
    bundle = open(bundle_path, 'rb').read()
    central = []
    with zipfile.ZipFile(source) as z, open(source, 'rb') as f, open(output, 'wb') as out:
        assert z.getinfo(BUNDLE).compress_type == zipfile.ZIP_STORED
        for info in sorted(z.infolist(), key=lambda i: i.header_offset):
            f.seek(info.header_offset)
            local = f.read(30)
            assert local[:4] == b'PK\x03\x04'
            name_len, extra_len = struct.unpack('<HH', local[26:30])
            name = f.read(name_len)
            f.seek(extra_len, 1)
            data = f.read(info.compress_size)
            crc, size = info.CRC, info.file_size
            if info.filename == BUNDLE:
                data, crc, size = bundle, zlib.crc32(bundle), len(bundle)

            stored = info.compress_type == zipfile.ZIP_STORED
            extra = b''
            if stored:
                alignment = 16384 if info.filename.endswith('.so') else 4
                start = out.tell() + 30 + len(name) + 6
                padding = -start % alignment
                extra = struct.pack('<HHH', ALIGN_EXTRA, 2 + padding, alignment) + b'\0' * padding

            flags = info.flag_bits & ~8  # rozmiary są w nagłówku, bez deskryptora danych
            when = local[10:14]
            head = struct.pack('<HHH', info.extract_version, flags, info.compress_type) + when
            sizes = struct.pack('<III', crc, len(data), size)
            offset = out.tell()
            out.write(b'PK\x03\x04' + head + sizes + struct.pack('<HH', len(name), len(extra)) + name + extra)
            assert not stored or out.tell() % alignment == 0
            out.write(data)
            central.append(
                b'PK\x01\x02' + struct.pack('<BB', info.create_version, info.create_system) + head + sizes
                + struct.pack('<HHHHHII', len(name), 0, 0, 0, info.internal_attr, info.external_attr, offset) + name)
        start = out.tell()
        directory = b''.join(central)
        out.write(directory)
        out.write(b'PK\x05\x06' + struct.pack('<HHHHIIH', 0, 0, len(central), len(central), len(directory), start, 0))


if __name__ == '__main__':
    if len(sys.argv) != 4:
        raise SystemExit(__doc__)
    main(*sys.argv[1:])
