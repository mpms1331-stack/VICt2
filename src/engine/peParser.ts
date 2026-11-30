import { createHash } from 'node:crypto';
import { classifyImport, Provenance } from './hleRegistry.js';

export interface SectionInfo {
  name: string;
  rva: number;
  virtualSize: number;
  fileOffset: number;
  fileSize: number;
  characteristics: number;
}

export interface ImportEntryInfo {
  symbol: string;
  hint?: number;
  ordinal?: number;
  iatSlotRva: number;
  provenance: Provenance;
  hleModule?: string;
}

export interface ImportModuleInfo {
  dll: string;
  entries: ImportEntryInfo[];
}

export interface ExportInfo {
  name: string | null;
  ordinal: number;
  rva: number | null;
  forward: string | null;
}

export interface CodeViewInfo {
  pdbPath: string;
  guidHex: string;
  age: number;
  symbolKey: string;
}

export interface PeInspectionResult {
  fileName: string;
  fileSize: number;
  sha256: string;
  kind: 'exe' | 'dll';
  machine: number;
  machineName: string;
  characteristics: number;
  timestamp: number;
  subsystem: number;
  subsystemName: string;
  dllCharacteristics: number;
  dllFlags: string[];
  imageBase: string;
  sizeOfImage: number;
  entryRva: number;
  stackReserve: string;
  stackCommit: string;
  hasRelocations: boolean;
  hasExceptionTable: boolean;
  hasLoadConfig: boolean;
  tlsCallbackCount: number;
  codeview: CodeViewInfo | null;
  sections: SectionInfo[];
  imports: ImportModuleInfo[];
  delayImports: ImportModuleInfo[];
  exports: ExportInfo[];
  census: {
    totalImports: number;
    totalDlls: number;
    hleCovered: number;
    hostCovered: number;
    missingCount: number;
    strict: boolean;
    byDll: Array<{
      dll: string;
      funcs: number;
      hle: number;
      host: number;
      missing: number;
    }>;
    missingSymbols: Array<{ dll: string; symbol: string }>;
  };
}

const IMAGE_FILE_DLL = 0x2000;
const MACHINE_AMD64 = 0x8664;

const DLL_FLAG_NAMES: Array<[number, string]> = [
  [0x0020, 'high-entropy-va'],
  [0x0040, 'dynamic-base'],
  [0x0080, 'force-integrity'],
  [0x0100, 'nx'],
  [0x1000, 'appcontainer'],
  [0x4000, 'cfg'],
];

const SUBSYSTEM_NAMES: Record<number, string> = {
  1: 'Native',
  2: 'Windows GUI',
  3: 'Windows CUI',
  9: 'Windows CE GUI',
  10: 'EFI Application',
  14: 'Xbox',
};

function readCString(buf: Buffer, offset: number, maxLen = 512): string {
  if (offset < 0 || offset >= buf.length) return '';
  let end = offset;
  const limit = Math.min(buf.length, offset + maxLen);
  while (end < limit && buf[end] !== 0) end++;
  return buf.subarray(offset, end).toString('utf8');
}

function rvaToOffset(rva: number, sections: SectionInfo[]): number | null {
  for (const s of sections) {
    const span = Math.max(s.virtualSize, s.fileSize);
    if (rva >= s.rva && rva < s.rva + span) {
      const off = rva - s.rva + s.fileOffset;
      return off >= 0 ? off : null;
    }
  }
  return null;
}

export function parsePe32Plus(
  buf: Buffer,
  fileName = 'image.exe',
  strict = false
): PeInspectionResult {
  if (buf.length < 0x40 || buf[0] !== 0x4d || buf[1] !== 0x5a) {
    throw new Error('Not a valid PE image (missing MZ DOS header)');
  }
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset + 24 > buf.length || buf.subarray(peOffset, peOffset + 4).toString('ascii') !== 'PE\0\0') {
    throw new Error('Not a valid PE image (missing PE\\0\\0 signature)');
  }

  const coffOffset = peOffset + 4;
  const machine = buf.readUInt16LE(coffOffset);
  if (machine !== MACHINE_AMD64) {
    throw new Error(`Unsupported PE machine 0x${machine.toString(16)} (expected AMD64 0x8664)`);
  }
  const numSections = buf.readUInt16LE(coffOffset + 2);
  const timestamp = buf.readUInt32LE(coffOffset + 4);
  const optHeaderSize = buf.readUInt16LE(coffOffset + 16);
  const characteristics = buf.readUInt16LE(coffOffset + 18);

  const optOffset = coffOffset + 20;
  if (optOffset + optHeaderSize > buf.length || optHeaderSize < 112) {
    throw new Error('Truncated PE32+ optional header');
  }
  const magic = buf.readUInt16LE(optOffset);
  if (magic !== 0x20b) {
    throw new Error(`Expected PE32+ (0x20b), found 0x${magic.toString(16)}`);
  }

  const entryRva = buf.readUInt32LE(optOffset + 16);
  const imageBase = buf.readBigUInt64LE(optOffset + 24);
  const sizeOfImage = buf.readUInt32LE(optOffset + 56);
  const subsystem = buf.readUInt16LE(optOffset + 68);
  const dllCharacteristics = buf.readUInt16LE(optOffset + 70);
  const stackReserve = buf.readBigUInt64LE(optOffset + 72);
  const stackCommit = buf.readBigUInt64LE(optOffset + 80);
  const numDataDirs = buf.readUInt32LE(optOffset + 108);

  const dataDir = (idx: number): { rva: number; size: number } => {
    if (idx >= numDataDirs) return { rva: 0, size: 0 };
    const off = optOffset + 112 + idx * 8;
    if (off + 8 > buf.length) return { rva: 0, size: 0 };
    return { rva: buf.readUInt32LE(off), size: buf.readUInt32LE(off + 4) };
  };

  const sectionTableOffset = optOffset + optHeaderSize;
  const sections: SectionInfo[] = [];
  for (let i = 0; i < numSections; i++) {
    const sOff = sectionTableOffset + i * 40;
    if (sOff + 40 > buf.length) break;
    const rawName = buf.subarray(sOff, sOff + 8).toString('utf8').replace(/\0+$/, '');
    sections.push({
      name: rawName,
      virtualSize: buf.readUInt32LE(sOff + 8),
      rva: buf.readUInt32LE(sOff + 12),
      fileSize: buf.readUInt32LE(sOff + 16),
      fileOffset: buf.readUInt32LE(sOff + 20),
      characteristics: buf.readUInt32LE(sOff + 36),
    });
  }

  const parseThunkList = (dll: string, iltRva: number, iatRva: number): ImportEntryInfo[] => {
    const out: ImportEntryInfo[] = [];
    const lookupRva = iltRva !== 0 ? iltRva : iatRva;
    if (lookupRva === 0) return out;
    let off = rvaToOffset(lookupRva, sections);
    if (off === null) return out;
    let slotRva = iatRva;
    for (let i = 0; i < 16384 && off + 8 <= buf.length; i++) {
      const val = buf.readBigUInt64LE(off);
      if (val === 0n) break;
      const isOrdinal = (val & 0x8000000000000000n) !== 0n;
      let symbol: string;
      let hint: number | undefined;
      let ordinal: number | undefined;
      if (isOrdinal) {
        ordinal = Number(val & 0xffffn);
        symbol = `#${ordinal}`;
      } else {
        const hintRva = Number(val & 0x7fffffffn);
        const hintOff = rvaToOffset(hintRva, sections);
        if (hintOff !== null && hintOff + 2 < buf.length) {
          hint = buf.readUInt16LE(hintOff);
          symbol = readCString(buf, hintOff + 2);
        } else {
          symbol = `<rva:0x${hintRva.toString(16)}>`;
        }
      }
      const cls = classifyImport(dll, symbol, strict);
      out.push({
        symbol,
        hint,
        ordinal,
        iatSlotRva: slotRva,
        provenance: cls.provenance,
        hleModule: cls.moduleName,
      });
      off += 8;
      slotRva += 8;
    }
    return out;
  };

  // Imports (dir 1)
  const imports: ImportModuleInfo[] = [];
  const impDir = dataDir(1);
  if (impDir.rva !== 0) {
    let off = rvaToOffset(impDir.rva, sections);
    if (off !== null) {
      for (let i = 0; i < 1024 && off + 20 <= buf.length; i++) {
        const iltRva = buf.readUInt32LE(off);
        const nameRva = buf.readUInt32LE(off + 12);
        const iatRva = buf.readUInt32LE(off + 16);
        if (iltRva === 0 && nameRva === 0 && iatRva === 0) break;
        const nameOff = rvaToOffset(nameRva, sections);
        const dll = nameOff !== null ? readCString(buf, nameOff) : `<unknown>`;
        const entries = parseThunkList(dll, iltRva, iatRva);
        imports.push({ dll, entries });
        off += 20;
      }
    }
  }

  // Delay-load imports (dir 13)
  const delayImports: ImportModuleInfo[] = [];
  const delayDir = dataDir(13);
  if (delayDir.rva !== 0) {
    let off = rvaToOffset(delayDir.rva, sections);
    if (off !== null) {
      for (let i = 0; i < 1024 && off + 32 <= buf.length; i++) {
        const attrs = buf.readUInt32LE(off);
        const nameRva = buf.readUInt32LE(off + 4);
        const iatRva = buf.readUInt32LE(off + 12);
        const intRva = buf.readUInt32LE(off + 16);
        if (attrs === 0 && nameRva === 0 && iatRva === 0 && intRva === 0) break;
        const nameOff = rvaToOffset(nameRva, sections);
        const dll = nameOff !== null ? readCString(buf, nameOff) : `<unknown>`;
        const entries = parseThunkList(dll, intRva, iatRva);
        delayImports.push({ dll, entries });
        off += 32;
      }
    }
  }

  // Exports (dir 0)
  const exports: ExportInfo[] = [];
  const expDir = dataDir(0);
  if (expDir.rva !== 0 && expDir.size >= 40) {
    const off = rvaToOffset(expDir.rva, sections);
    if (off !== null && off + 40 <= buf.length) {
      const baseOrdinal = buf.readUInt32LE(off + 16);
      const numFuncs = buf.readUInt32LE(off + 20);
      const numNames = buf.readUInt32LE(off + 24);
      const funcTableOff = rvaToOffset(buf.readUInt32LE(off + 28), sections);
      const nameTableOff = rvaToOffset(buf.readUInt32LE(off + 32), sections);
      const ordTableOff = rvaToOffset(buf.readUInt32LE(off + 36), sections);
      const nameByIdx = new Map<number, string>();
      if (nameTableOff !== null && ordTableOff !== null) {
        for (let i = 0; i < Math.min(numNames, 8192); i++) {
          if (nameTableOff + i * 4 + 4 > buf.length || ordTableOff + i * 2 + 2 > buf.length) break;
          const nRva = buf.readUInt32LE(nameTableOff + i * 4);
          const ordIdx = buf.readUInt16LE(ordTableOff + i * 2);
          const nOff = rvaToOffset(nRva, sections);
          if (nOff !== null) nameByIdx.set(ordIdx, readCString(buf, nOff));
        }
      }
      if (funcTableOff !== null) {
        for (let i = 0; i < Math.min(numFuncs, 8192); i++) {
          if (funcTableOff + i * 4 + 4 > buf.length) break;
          const fnRva = buf.readUInt32LE(funcTableOff + i * 4);
          if (fnRva === 0) continue;
          const isForward = fnRva >= expDir.rva && fnRva < expDir.rva + expDir.size;
          const fwdOff = isForward ? rvaToOffset(fnRva, sections) : null;
          exports.push({
            name: nameByIdx.get(i) ?? null,
            ordinal: baseOrdinal + i,
            rva: isForward ? null : fnRva,
            forward: fwdOff !== null ? readCString(buf, fwdOff) : null,
          });
        }
      }
    }
  }

  // TLS (dir 9)
  let tlsCallbackCount = 0;
  const tlsDir = dataDir(9);
  if (tlsDir.rva !== 0) {
    const tlsOff = rvaToOffset(tlsDir.rva, sections);
    if (tlsOff !== null && tlsOff + 32 <= buf.length) {
      const cbVa = buf.readBigUInt64LE(tlsOff + 24);
      if (cbVa > imageBase) {
        const cbRva = Number(cbVa - imageBase);
        let cbOff = rvaToOffset(cbRva, sections);
        while (cbOff !== null && cbOff + 8 <= buf.length && tlsCallbackCount < 1024) {
          if (buf.readBigUInt64LE(cbOff) === 0n) break;
          tlsCallbackCount++;
          cbOff += 8;
        }
      }
    }
  }

  // Debug CodeView RSDS (dir 6)
  let codeview: CodeViewInfo | null = null;
  const dbgDir = dataDir(6);
  if (dbgDir.rva !== 0 && dbgDir.size >= 28) {
    const dbgOff = rvaToOffset(dbgDir.rva, sections);
    if (dbgOff !== null) {
      const count = Math.min(Math.floor(dbgDir.size / 28), 32);
      for (let i = 0; i < count; i++) {
        const eOff = dbgOff + i * 28;
        if (eOff + 28 > buf.length) break;
        const type = buf.readUInt32LE(eOff + 12);
        const sizeOfData = buf.readUInt32LE(eOff + 16);
        const ptrToRaw = buf.readUInt32LE(eOff + 24);
        if (type === 2 && sizeOfData >= 24 && ptrToRaw + sizeOfData <= buf.length) {
          if (buf.subarray(ptrToRaw, ptrToRaw + 4).toString('ascii') === 'RSDS') {
            const guid = buf.subarray(ptrToRaw + 4, ptrToRaw + 20);
            const age = buf.readUInt32LE(ptrToRaw + 20);
            const pdbPath = readCString(buf, ptrToRaw + 24);
            const d1 = guid.readUInt32LE(0).toString(16).padStart(8, '0').toUpperCase();
            const d2 = guid.readUInt16LE(4).toString(16).padStart(4, '0').toUpperCase();
            const d3 = guid.readUInt16LE(6).toString(16).padStart(4, '0').toUpperCase();
            const rest = guid.subarray(8).toString('hex').toUpperCase();
            codeview = {
              pdbPath,
              guidHex: guid.toString('hex'),
              age,
              symbolKey: `${d1}${d2}${d3}${rest}${age.toString(16).toUpperCase()}`,
            };
            break;
          }
        }
      }
    }
  }

  // Census aggregation
  const byDllMap = new Map<
    string,
    { dll: string; seen: Set<string>; hle: number; host: number; missing: number }
  >();
  const missingSymbols: Array<{ dll: string; symbol: string }> = [];
  const missingSeen = new Set<string>();

  for (const mod of [...imports, ...delayImports]) {
    const key = mod.dll.toLowerCase();
    let rec = byDllMap.get(key);
    if (!rec) {
      rec = { dll: key, seen: new Set(), hle: 0, host: 0, missing: 0 };
      byDllMap.set(key, rec);
    }
    for (const entry of mod.entries) {
      if (rec.seen.has(entry.symbol)) continue;
      rec.seen.add(entry.symbol);
      if (entry.provenance === 'hle') rec.hle++;
      else if (entry.provenance === 'host') rec.host++;
      else {
        rec.missing++;
        const mk = `${key}!${entry.symbol}`;
        if (!missingSeen.has(mk)) {
          missingSeen.add(mk);
          missingSymbols.push({ dll: key, symbol: entry.symbol });
        }
      }
    }
  }

  const byDll = [...byDllMap.values()]
    .map((r) => ({
      dll: r.dll,
      funcs: r.seen.size,
      hle: r.hle,
      host: r.host,
      missing: r.missing,
    }))
    .sort((a, b) => a.dll.localeCompare(b.dll));

  const totalImports = byDll.reduce((acc, r) => acc + r.funcs, 0);
  const hleCovered = byDll.reduce((acc, r) => acc + r.hle, 0);
  const hostCovered = byDll.reduce((acc, r) => acc + r.host, 0);
  const missingCount = byDll.reduce((acc, r) => acc + r.missing, 0);

  return {
    fileName,
    fileSize: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
    kind: (characteristics & IMAGE_FILE_DLL) !== 0 ? 'dll' : 'exe',
    machine,
    machineName: 'AMD64 (x86_64)',
    characteristics,
    timestamp,
    subsystem,
    subsystemName: SUBSYSTEM_NAMES[subsystem] ?? `Subsystem(${subsystem})`,
    dllCharacteristics,
    dllFlags: DLL_FLAG_NAMES.filter(([bit]) => (dllCharacteristics & bit) !== 0).map(([, n]) => n),
    imageBase: `0x${imageBase.toString(16)}`,
    sizeOfImage,
    entryRva,
    stackReserve: `0x${stackReserve.toString(16)}`,
    stackCommit: `0x${stackCommit.toString(16)}`,
    hasRelocations: dataDir(5).rva !== 0,
    hasExceptionTable: dataDir(3).rva !== 0,
    hasLoadConfig: dataDir(10).rva !== 0,
    tlsCallbackCount,
    codeview,
    sections,
    imports,
    delayImports,
    exports,
    census: {
      totalImports,
      totalDlls: byDll.length,
      hleCovered,
      hostCovered,
      missingCount,
      strict,
      byDll,
      missingSymbols,
    },
  };
}

/**
 * Builds a valid synthetic PE32+ Xbox Series sample executable in memory so users
 * can test the PE inspector & HLE census immediately without local title files.
 */
export function buildSyntheticXboxPeSample(): Buffer {
  const buf = Buffer.alloc(4096, 0);
  // DOS Header
  buf.write('MZ', 0, 'ascii');
  buf.writeUInt32LE(0x80, 0x3c); // e_lfanew = 0x80

  // PE Header at 0x80
  const pe = 0x80;
  buf.write('PE\0\0', pe, 'ascii');
  buf.writeUInt16LE(0x8664, pe + 4); // AMD64
  buf.writeUInt16LE(2, pe + 6); // 2 sections (.text, .rdata)
  buf.writeUInt32LE(0x6925a100, pe + 8); // timestamp
  buf.writeUInt16LE(240, pe + 20); // SizeOfOptionalHeader
  buf.writeUInt16LE(0x0022, pe + 22); // Executable | LargeAddressAware

  // Optional Header PE32+ at pe + 24 (0x98)
  const opt = pe + 24;
  buf.writeUInt16LE(0x20b, opt); // PE32+
  buf.writeUInt32LE(0x1000, opt + 16); // AddressOfEntryPoint
  buf.writeBigUInt64LE(0x140000000n, opt + 24); // ImageBase
  buf.writeUInt32LE(0x1000, opt + 32); // SectionAlignment
  buf.writeUInt32LE(0x200, opt + 36); // FileAlignment
  buf.writeUInt32LE(0x4000, opt + 56); // SizeOfImage
  buf.writeUInt32LE(0x400, opt + 60); // SizeOfHeaders
  buf.writeUInt16LE(2, opt + 68); // Windows GUI
  buf.writeUInt16LE(0x4160, opt + 70); // HIGH_ENTROPY_VA | DYNAMIC_BASE | NX | GUARD_CF
  buf.writeBigUInt64LE(0x100000n, opt + 72);
  buf.writeBigUInt64LE(0x1000n, opt + 80);
  buf.writeUInt32LE(16, opt + 108); // NumberOfRvaAndSizes

  // Data dir 1 (Imports) -> RVA 0x2000, size 0x100
  buf.writeUInt32LE(0x2000, opt + 112 + 8);
  buf.writeUInt32LE(0x100, opt + 112 + 12);

  // Section table at opt + 240 (0x188)
  const sec = opt + 240;
  // .text
  buf.write('.text\0\0\0', sec, 'ascii');
  buf.writeUInt32LE(0x400, sec + 8);
  buf.writeUInt32LE(0x1000, sec + 12);
  buf.writeUInt32LE(0x200, sec + 16);
  buf.writeUInt32LE(0x400, sec + 20);
  buf.writeUInt32LE(0x60000020, sec + 36);

  // .rdata at file offset 0x600, RVA 0x2000
  const sec2 = sec + 40;
  buf.write('.rdata\0\0', sec2, 'ascii');
  buf.writeUInt32LE(0xa00, sec2 + 8);
  buf.writeUInt32LE(0x2000, sec2 + 12);
  buf.writeUInt32LE(0xa00, sec2 + 16);
  buf.writeUInt32LE(0x600, sec2 + 20);
  buf.writeUInt32LE(0x40000040, sec2 + 36);

  // Write Import Descriptors at 0x600 (RVA 0x2000)
  const mods: Array<{ dll: string; syms: Array<{ name?: string; ordinal?: number }> }> = [
    {
      dll: 'd3d12_xs.dll',
      syms: [
        { name: 'D3D12XboxCreateDevice' },
        { name: 'D3D12ConfigureVirtualMemoryX' },
        { name: 'D3D12SerializeVersionedRootSignature' },
      ],
    },
    {
      dll: 'xgameruntime.dll',
      syms: [{ name: 'XGameRuntimeInitialize' }, { name: 'QueryApiImpl' }],
    },
    {
      dll: 'xmem.dll',
      syms: [{ name: 'XMemAlloc' }, { name: 'XMemAllocatePhysicalPages' }],
    },
    {
      dll: 'gameinput.dll',
      syms: [{ ordinal: 1 }],
    },
    {
      dll: 'KERNEL32.dll',
      syms: [{ name: 'LoadLibraryExA' }, { name: 'GetProcAddress' }, { name: 'VirtualAlloc' }],
    },
    {
      dll: 'xcrdapi.dll',
      syms: [{ name: 'DStorageGetFactory' }],
    },
  ];

  let descOff = 0x600;
  let thunkOff = 0x700; // RVA 0x2100
  let strOff = 0x900; // RVA 0x2300

  const writeStr = (s: string): number => {
    const rva = 0x2000 + (strOff - 0x600);
    buf.write(s + '\0', strOff, 'ascii');
    strOff += s.length + 1;
    return rva;
  };

  for (const mod of mods) {
    const dllRva = writeStr(mod.dll);
    const iltRva = 0x2000 + (thunkOff - 0x600);
    buf.writeUInt32LE(iltRva, descOff);
    buf.writeUInt32LE(dllRva, descOff + 12);
    buf.writeUInt32LE(iltRva, descOff + 16);
    descOff += 20;

    for (const sym of mod.syms) {
      if (sym.ordinal !== undefined) {
        buf.writeBigUInt64LE(0x8000000000000000n | BigInt(sym.ordinal), thunkOff);
      } else if (sym.name) {
        // Align hint/name to 2 bytes
        if (strOff % 2 !== 0) strOff++;
        const hintRva = 0x2000 + (strOff - 0x600);
        buf.writeUInt16LE(0, strOff);
        strOff += 2;
        buf.write(sym.name + '\0', strOff, 'ascii');
        strOff += sym.name.length + 1;
        buf.writeBigUInt64LE(BigInt(hintRva), thunkOff);
      }
      thunkOff += 8;
    }
    buf.writeBigUInt64LE(0n, thunkOff);
    thunkOff += 8;
  }

  return buf;
}
