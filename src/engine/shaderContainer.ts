import { createHash } from 'node:crypto';

export interface DxbcChunkInfo {
  fourcc: string;
  size: number;
  offset: number;
  summary: string;
}

export interface SigElementParsed {
  name: string;
  semanticIndex: number;
  systemValue: number;
  componentType: number;
  register: number;
  mask: string;
}

export interface DxbcContainerInfo {
  offset: number;
  totalSize: number;
  shortHash: string;
  partCount: number;
  hasDxilPart: boolean;
  hasXboxAccc: boolean;
  shaderKind: string | null;
  shaderModel: string | null;
  chunks: DxbcChunkInfo[];
  inputs: SigElementParsed[];
  outputs: SigElementParsed[];
}

export interface ShaderScanResult {
  fileName: string;
  fileSize: number;
  isSgd5: boolean;
  containersFound: number;
  withDxilPart: number;
  withXboxAccc: number;
  containers: DxbcContainerInfo[];
}

const SHADER_KINDS: Record<number, string> = {
  0: 'Pixel (ps)',
  1: 'Vertex (vs)',
  2: 'Geometry (gs)',
  3: 'Hull (hs)',
  4: 'Domain (ds)',
  5: 'Compute (cs)',
  6: 'Library (lib)',
  7: 'RayGeneration',
  8: 'Intersection',
  9: 'AnyHit',
  10: 'ClosestHit',
  11: 'Miss',
  12: 'Callable',
  13: 'Mesh (ms)',
  14: 'Amplification (as)',
};

function formatMask(m: number): string {
  const letters = ['x', 'y', 'z', 'w'];
  let out = '';
  for (let i = 0; i < 4; i++) {
    if ((m & (1 << i)) !== 0) out += letters[i];
  }
  return out || '-';
}

function parseSignatureChunk(chunk: Buffer): SigElementParsed[] {
  if (chunk.length < 8) return [];
  const count = chunk.readUInt32LE(0);
  const offset = chunk.readUInt32LE(4);
  const elements: SigElementParsed[] = [];
  for (let i = 0; i < Math.min(count, 128); i++) {
    const rowOff = offset + i * 24;
    if (rowOff + 24 > chunk.length) break;
    const nameOff = chunk.readUInt32LE(rowOff);
    const semanticIndex = chunk.readUInt32LE(rowOff + 4);
    const systemValue = chunk.readUInt32LE(rowOff + 8);
    const componentType = chunk.readUInt32LE(rowOff + 12);
    const register = chunk.readUInt32LE(rowOff + 16);
    const maskByte = chunk[rowOff + 20];
    let name = '';
    if (nameOff < chunk.length) {
      let end = nameOff;
      while (end < chunk.length && chunk[end] !== 0) end++;
      name = chunk.subarray(nameOff, end).toString('ascii');
    }
    elements.push({
      name: name || 'PARAM',
      semanticIndex,
      systemValue,
      componentType,
      register,
      mask: formatMask(maskByte),
    });
  }
  return elements;
}

export function parseDxbcAt(buf: Buffer, baseOffset: number): DxbcContainerInfo | null {
  if (baseOffset + 32 > buf.length) return null;
  if (buf.subarray(baseOffset, baseOffset + 4).toString('ascii') !== 'DXBC') return null;
  const totalSize = buf.readUInt32LE(baseOffset + 24);
  const partCount = buf.readUInt32LE(baseOffset + 28);
  if (totalSize < 32 || baseOffset + totalSize > buf.length || partCount > 64) {
    return null;
  }

  const chunkOffsets: number[] = [];
  for (let i = 0; i < partCount; i++) {
    const pOff = baseOffset + 32 + i * 4;
    if (pOff + 4 > buf.length) return null;
    chunkOffsets.push(buf.readUInt32LE(pOff));
  }

  const chunks: DxbcChunkInfo[] = [];
  let hasDxilPart = false;
  let hasXboxAccc = false;
  let shaderKind: string | null = null;
  let shaderModel: string | null = null;
  let inputs: SigElementParsed[] = [];
  let outputs: SigElementParsed[] = [];

  for (const relOff of chunkOffsets) {
    const absOff = baseOffset + relOff;
    if (absOff + 8 > baseOffset + totalSize) continue;
    const fourcc = buf.subarray(absOff, absOff + 4).toString('ascii');
    const size = buf.readUInt32LE(absOff + 4);
    const dataStart = absOff + 8;
    const dataEnd = Math.min(dataStart + size, baseOffset + totalSize);
    const payload = buf.subarray(dataStart, dataEnd);

    let summary = `${size} bytes`;
    if (fourcc === 'DXIL' || fourcc === 'ACCC') {
      if (fourcc === 'DXIL') hasDxilPart = true;
      if (fourcc === 'ACCC') hasXboxAccc = true;
      if (payload.length >= 24) {
        const ver = payload.readUInt32LE(0);
        const minor = ver & 0xf;
        const major = (ver >> 4) & 0xf;
        const kindId = (ver >> 16) & 0xffff;
        shaderModel = `SM ${major}.${minor}`;
        shaderKind = SHADER_KINDS[kindId] ?? `Kind(${kindId})`;
        summary = `${shaderKind} ${shaderModel}, ${size} B`;
      }
    } else if (fourcc === 'ISG1' || fourcc === 'ISGN') {
      inputs = parseSignatureChunk(payload);
      summary = `${inputs.length} input element(s)`;
    } else if (fourcc === 'OSG1' || fourcc === 'OSGN') {
      outputs = parseSignatureChunk(payload);
      summary = `${outputs.length} output element(s)`;
    } else if (fourcc === 'SFI0' && payload.length >= 8) {
      const flags = payload.readBigUInt64LE(0);
      summary = `feature flags 0x${flags.toString(16)}`;
    } else if (fourcc === 'PSV0') {
      summary = `pipeline state validation (${size} B)`;
    }

    chunks.push({ fourcc, size, offset: relOff, summary });
  }

  const containerBytes = buf.subarray(baseOffset, baseOffset + totalSize);
  const shortHash = createHash('sha256').update(containerBytes).digest('hex').slice(0, 16);

  return {
    offset: baseOffset,
    totalSize,
    shortHash,
    partCount,
    hasDxilPart,
    hasXboxAccc,
    shaderKind,
    shaderModel,
    chunks,
    inputs,
    outputs,
  };
}

export function scanShaderBinary(buf: Buffer, fileName = 'shader.dxbc'): ShaderScanResult {
  const isSgd5 = buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'SGD5';
  const containers: DxbcContainerInfo[] = [];

  let pos = 0;
  while (pos < buf.length && containers.length < 128) {
    const idx = buf.indexOf('DXBC', pos, 'ascii');
    if (idx === -1) break;
    const parsed = parseDxbcAt(buf, idx);
    if (parsed) {
      containers.push(parsed);
      pos = idx + parsed.totalSize;
    } else {
      pos = idx + 4;
    }
  }

  return {
    fileName,
    fileSize: buf.length,
    isSgd5,
    containersFound: containers.length,
    withDxilPart: containers.filter((c) => c.hasDxilPart).length,
    withXboxAccc: containers.filter((c) => c.hasXboxAccc).length,
    containers,
  };
}

/**
 * Generates a realistic synthetic DXBC container containing an Xbox Mesh Shader (ms_6_6)
 * with ISG1/OSG1/SFI0/DXIL chunks for testing container inspection & Iris Xe lowering preview.
 */
export function buildSyntheticMeshDxbcSample(): Buffer {
  const mkChunk = (fourcc: string, data: Buffer): Buffer => {
    const hdr = Buffer.alloc(8);
    hdr.write(fourcc, 0, 'ascii');
    hdr.writeUInt32LE(data.length, 4);
    return Buffer.concat([hdr, data]);
  };

  // SFI0 (8 bytes)
  const sfi0 = Buffer.alloc(8);
  sfi0.writeBigUInt64LE(0x00100001n, 0);

  // OSG1: SV_Position + TEXCOORD0
  const sigNames = Buffer.from('SV_Position\0TEXCOORD\0', 'ascii');
  const osg1 = Buffer.alloc(8 + 2 * 24 + sigNames.length);
  osg1.writeUInt32LE(2, 0);
  osg1.writeUInt32LE(8, 4);
  // Row 0
  osg1.writeUInt32LE(8 + 48, 8);
  osg1.writeUInt32LE(0, 12);
  osg1.writeUInt32LE(1, 16); // SV_Position
  osg1.writeUInt32LE(3, 20); // f32
  osg1.writeUInt32LE(0, 24);
  osg1[28] = 0x0f;
  // Row 1
  osg1.writeUInt32LE(8 + 48 + 12, 32);
  osg1.writeUInt32LE(0, 36);
  osg1.writeUInt32LE(0, 40);
  osg1.writeUInt32LE(3, 44);
  osg1.writeUInt32LE(1, 48);
  osg1[52] = 0x03;
  sigNames.copy(osg1, 8 + 48);

  // DXIL program header (kind=13 Mesh, SM 6.6 -> 0x000d0066)
  const dxil = Buffer.alloc(64);
  dxil.writeUInt32LE(0x000d0066, 0); // ms_6_6
  dxil.writeUInt32LE(16, 4); // dwords
  dxil.write('DXIL', 8, 'ascii');
  dxil.writeUInt32LE(0x106, 12);
  dxil.write('BC\xc0\xde', 24, 'latin1');

  const chunks = [mkChunk('SFI0', sfi0), mkChunk('OSG1', osg1), mkChunk('DXIL', dxil)];
  const headerSize = 32 + chunks.length * 4;
  const totalSize = headerSize + chunks.reduce((s, c) => s + c.length, 0);

  const out = Buffer.alloc(totalSize);
  out.write('DXBC', 0, 'ascii');
  out.writeUInt32LE(1, 20); // version
  out.writeUInt32LE(totalSize, 24);
  out.writeUInt32LE(chunks.length, 28);

  let cursor = headerSize;
  chunks.forEach((c, idx) => {
    out.writeUInt32LE(cursor, 32 + idx * 4);
    c.copy(out, cursor);
    cursor += c.length;
  });

  return out;
}
