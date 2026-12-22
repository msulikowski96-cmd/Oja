#!/usr/bin/env python3
"""Podmienia jeden moduł Metro w skompilowanym bundlu Hermes (bytecode v98).

Użycie: patch_bundle.py <oryginalny.bundle> <moduł.js> <wynik.bundle> --hermesc <ścieżka>

Moduł JS jest kompilowany w trybie delta (-base-bytecode), więc jego tabela
stringów jest rozszerzeniem oryginalnej. Funkcje i literały dopisujemy na końcu
odpowiednich sekcji, a nagłówek funkcji-fabryki podmienianego modułu wskazuje
na nową fabrykę. Kod oryginalnych funkcji pozostaje bajt w bajt taki sam.
"""
import argparse
import ctypes
import hashlib
import os
import struct
import subprocess
import tempfile

MAGIC = 0x1F1903C103BC1FC6
VERSION = 98
SHA = 20
SMALL_HEADER = 12
# Fabryka modułu Metro 3332 (useOrdersQuery) w aplikacji 0.6.5 (versionCode 81).
FACTORY_FUNCTION_ID = 3334
FACTORY_BYTES = 123
FILLER_LENGTH = 17000
ORIGINAL_SHA256 = 'e5571288e7207cb4ff7bf648cae3ac95df9284487cc957b25a86d749b25fa124'

FIELDS = [
    'fileLength', 'globalCodeIndex', 'functionCount', 'stringKindCount', 'identifierCount',
    'stringCount', 'overflowStringCount', 'stringStorageSize', 'bigIntCount', 'bigIntStorageSize',
    'regExpCount', 'regExpStorageSize', 'literalValueBufferSize', 'objKeyBufferSize',
    'objShapeTableCount', 'numStringSwitchImms', 'segmentID', 'cjsModuleCount',
    'functionSourceCount', 'debugInfoOffset',
]


def align(n, a=4):
    return (n + a - 1) // a * a


class Bundle:
    def __init__(self, data):
        self.data = data
        magic, version = struct.unpack_from('<QI', data, 0)
        assert magic == MAGIC and version == VERSION, 'to nie jest bundle Hermes v98'
        self.h = dict(zip(FIELDS, struct.unpack_from('<%dI' % len(FIELDS), data, 32)))
        assert self.h['fileLength'] == len(data)
        assert hashlib.sha1(data[:-SHA]).digest() == data[-SHA:], 'zła suma kontrolna'
        h = self.h
        sizes = [
            ('functions', h['functionCount'] * SMALL_HEADER),
            ('stringKinds', h['stringKindCount'] * 4),
            ('identifierHashes', h['identifierCount'] * 4),
            ('smallStrings', h['stringCount'] * 4),
            ('overflowStrings', h['overflowStringCount'] * 8),
            ('stringStorage', h['stringStorageSize']),
            ('literals', h['literalValueBufferSize']),
            ('objKeys', h['objKeyBufferSize']),
            ('shapes', h['objShapeTableCount'] * 8),
            ('bigIntTable', h['bigIntCount'] * 8),
            ('bigIntStorage', h['bigIntStorageSize']),
            ('regExpTable', h['regExpCount'] * 8),
            ('regExpStorage', h['regExpStorageSize']),
            ('cjsModules', h['cjsModuleCount'] * 8),
            ('functionSources', h['functionSourceCount'] * 8),
        ]
        self.s = {}
        pos = 128
        for name, size in sizes:
            pos = align(pos)
            self.s[name] = data[pos:pos + size]
            pos += size
        self.bodyStart = align(pos)
        self.body = data[self.bodyStart:h['debugInfoOffset']]
        self.debug = data[h['debugInfoOffset']:-SHA]

    def small(self, i):
        return struct.unpack_from('<3I', self.s['functions'], i * SMALL_HEADER)


def is_overflowed(words):
    return bool(words[2] >> 29 & 1)


def large_offset(words):
    return (words[0] & 0x1FFFFFF) | ((words[1] >> 14 & 0xFF) << 24)


def moved_header(words, delta):
    """Mały nagłówek funkcji po przesunięciu sekcji kodu o delta bajtów."""
    if is_overflowed(words):
        off = large_offset(words) + delta
        # Hermes składa adres jako (functionName << 24) | offset.
        w0 = (words[0] & ~0x1FFFFFF) | (off & 0xFFFFFF)
        w1 = (words[1] & ~(0xFF << 14)) | ((off >> 24) << 14)
        return struct.pack('<3I', w0, w1, words[2])
    off = (words[0] & 0x1FFFFFF) + delta
    assert off < 1 << 25
    return struct.pack('<3I', (words[0] & ~0x1FFFFFF) | off, *words[1:])


def shift_large_headers(bundle, body, delta):
    for i in range(bundle.h['functionCount']):
        words = bundle.small(i)
        if is_overflowed(words):
            p = large_offset(words) - bundle.bodyStart
            struct.pack_into('<I', body, p, struct.unpack_from('<I', body, p)[0] + delta)


def function_offsets(bundle):
    out = []
    for i in range(bundle.h['functionCount']):
        words = bundle.small(i)
        if is_overflowed(words):
            off, _, _, size = struct.unpack_from('<4I', bundle.data, large_offset(words))
        else:
            off, size = words[0] & 0x1FFFFFF, words[1] & 0x3FFF
        out.append((off, size))
    return out


def relocate_code(path, body, base, delta_bundle):
    """Przesuwa numery funkcji i literałów w dopisywanych funkcjach."""
    from hermes_dec.parsers.hbc_bytecode_parser import parse_hbc_bytecode
    from hermes_dec.parsers.hbc_file_parser import HBCReader

    reader = HBCReader()
    with open(path, 'rb') as f:
        reader.read_whole_file(f)
        lit = base.h['literalValueBufferSize']
        shapes = base.h['objShapeTableCount']
        funcs = base.h['functionCount']
        for header in reader.function_headers:
            for ins in parse_hbc_bytecode(header, reader):
                name = ins.inst.name
                at = header.offset + ins.original_pos - delta_bundle.bodyStart + 1

                def bump(operand, fmt, amount):
                    pos = at + sum(size_of(o) for o in ins.inst.operands[:operand])
                    value = struct.unpack_from(fmt, body, pos)[0] + amount
                    struct.pack_into(fmt, body, pos, value)  # struct pilnuje zakresu

                if name in ('CreateClosure', 'CreateGenerator'):
                    bump(2, '<H', funcs)
                elif name == 'NewObjectWithBufferLong':
                    bump(1, '<I', shapes)
                    bump(2, '<I', lit)
                elif name == 'NewArrayWithBufferLong':
                    bump(3, '<I', lit)
                elif name == 'NewArrayWithBuffer' and ins.arg3 == FILLER_LENGTH:
                    pass  # wypełniacz: nikt go nigdy nie wywołuje
                elif name in ('NewObjectWithBuffer', 'NewArrayWithBuffer', 'CacheNewObject',
                              'NewObjectWithBufferAndParent', 'CreateRegExp', 'StringSwitchImm',
                              'CreateClosureLongIndex', 'CreateBaseClass', 'CreateDerivedClass',
                              'CreateBaseClassLongIndex', 'CreateDerivedClassLongIndex',
                              'CreateGeneratorLongIndex', 'CallRequire', 'LoadConstBigInt',
                              'LoadConstBigIntLongIndex', 'GetGeneratorSetFunction'):
                    raise SystemExit('nieobsługiwana instrukcja w module: ' + name)


def size_of(operand):
    return ctypes.sizeof(operand.operand_type.c_type)


def compile_module(hermesc, original, source, out):
    # Wypełniacz wymusza 32-bitowe warianty instrukcji literałów, żeby po dopisaniu
    # do dużego bufora oryginału offsety się zmieściły.
    filler = 'globalThis.__routeOptimizerFiller=function(){return [%s]};\n' % ','.join(
        '%d' % (1000000000 + i * 7) for i in range(FILLER_LENGTH))
    with open(source, encoding='utf-8') as f, open(out + '.js', 'w', encoding='utf-8') as g:
        g.write(filler + f.read())
    subprocess.run([hermesc, '-O', '-emit-binary', '-g0', '-base-bytecode=' + original,
                    '-out', out, out + '.js'], check=True)


def find_factory(bundle):
    """Fabryka to jedyna funkcja modułu z 7 parametrami (razem z this)."""
    found = []
    for i in range(bundle.h['functionCount']):
        words = bundle.small(i)
        count = (struct.unpack_from('<2I', bundle.data, large_offset(words))[1]
                 if is_overflowed(words) else words[0] >> 25 & 31)
        if count == 7:
            found.append(i)
    assert len(found) == 1, found
    return found[0]


def merge(base, new, new_path):
    for name in ('smallStrings', 'overflowStrings', 'identifierHashes', 'stringStorage'):
        assert new.s[name].startswith(base.s[name]), 'tabela stringów nie jest rozszerzeniem: ' + name
    for name in ('bigIntTable', 'regExpTable', 'cjsModules'):
        assert not new.s[name], name
    assert new.h['numStringSwitchImms'] == 0

    offsets = function_offsets(base)
    assert offsets[FACTORY_FUNCTION_ID][1] == FACTORY_BYTES, 'inna wersja aplikacji'

    keys = base.s['objKeys']
    shapes = base.s['shapes'] + b''.join(
        struct.pack('<2I', off + len(keys), n) for off, n in struct.iter_unpack('<2I', new.s['shapes']))
    sections = [
        ('stringKinds', new.s['stringKinds']),
        ('identifierHashes', new.s['identifierHashes']),
        ('smallStrings', new.s['smallStrings']),
        ('overflowStrings', new.s['overflowStrings']),
        ('stringStorage', new.s['stringStorage']),
        ('literals', base.s['literals'] + new.s['literals']),
        ('objKeys', keys + new.s['objKeys']),
        ('shapes', shapes),
        ('bigIntTable', base.s['bigIntTable']),
        ('bigIntStorage', base.s['bigIntStorage']),
        ('regExpTable', base.s['regExpTable']),
        ('regExpStorage', base.s['regExpStorage']),
        ('cjsModules', base.s['cjsModules']),
        ('functionSources', base.s['functionSources']),
    ]
    h = dict(base.h)
    for f in ('stringKindCount', 'identifierCount', 'stringCount', 'overflowStringCount', 'stringStorageSize'):
        h[f] = new.h[f]
    h['functionCount'] += new.h['functionCount']
    h['literalValueBufferSize'] += new.h['literalValueBufferSize']
    h['objKeyBufferSize'] += new.h['objKeyBufferSize']
    h['objShapeTableCount'] += new.h['objShapeTableCount']

    tail = bytearray()
    pos = 128 + h['functionCount'] * SMALL_HEADER
    for _, blob in sections:
        pad = align(pos) - pos
        tail += b'\0' * pad + blob
        pos += pad + len(blob)
    # Tablice skoków są wyrównane względem początku pliku: zachowujemy resztę modulo 16.
    body_start = pos + (base.bodyStart - pos) % 16
    tail += b'\0' * (body_start - pos)

    base_body = bytearray(base.body)
    base_delta = body_start - base.bodyStart
    shift_large_headers(base, base_body, base_delta)

    new_body = bytearray(new.body)
    relocate_code(new_path, new_body, base, new)
    new_start = body_start + len(base_body)
    pad = (new.bodyStart - new_start) % 16
    base_body += b'\0' * pad
    new_start += pad
    new_delta = new_start - new.bodyStart
    shift_large_headers(new, new_body, new_delta)

    headers = [moved_header(base.small(i), base_delta) for i in range(base.h['functionCount'])]
    added = [moved_header(new.small(i), new_delta) for i in range(new.h['functionCount'])]
    headers[FACTORY_FUNCTION_ID] = added[find_factory(new)]

    out = b''.join(headers + added) + tail + base_body + new_body
    out += b'\0' * (-(128 + len(out)) % 4)
    h['debugInfoOffset'] = 128 + len(out)
    out += base.debug
    h['fileLength'] = 128 + len(out) + SHA
    head = bytearray(base.data[:128])
    struct.pack_into('<%dI' % len(FIELDS), head, 32, *(h[f] for f in FIELDS))
    result = bytes(head) + out
    return result + hashlib.sha1(result).digest()


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('original')
    p.add_argument('module')
    p.add_argument('output')
    p.add_argument('--hermesc', required=True)
    a = p.parse_args()
    data = open(a.original, 'rb').read()
    if hashlib.sha256(data).hexdigest() != ORIGINAL_SHA256:
        raise SystemExit('To nie jest bundle z aplikacji 0.6.5 (81). Numery modułów mogą być inne, przerywam.')
    with tempfile.TemporaryDirectory() as tmp:
        delta = os.path.join(tmp, 'module.hbc')
        compile_module(a.hermesc, a.original, a.module, delta)
        result = merge(Bundle(data), Bundle(open(delta, 'rb').read()), delta)
    Bundle(result)
    with open(a.output, 'wb') as f:
        f.write(result)
    print('OK', a.output, len(result), 'bajtów')


if __name__ == '__main__':
    main()
