import { createHash } from 'node:crypto';

export type OverrideMode = 'auto' | 'on' | 'off';

export interface RawGpuCaps {
  adapterName: string;
  vendorId: number;
  deviceId: number;
  driverVersion: number;
  dedicatedVramMb: number;
  sharedSysMemMb: number;
  totalPhysicalRamGb: number;
  uma: boolean;
  cacheCoherentUma: boolean;
  meshShaderTier: number;
  shaderModel: number; // e.g. 0x66 for 6.6
  tiledResourcesTier: number;
  doublePrecisionFloatOps: boolean;
  waveOps: boolean;
  waveLaneCountMin: number;
  waveLaneCountMax: number;
  int64ShaderOps: boolean;
  depthBoundsTest: boolean;
  barycentrics: boolean;
  atomicInt64Typed: boolean;
  atomicInt64Group: boolean;
  atomicInt64Heap: boolean;
  enhancedBarriers: boolean;
}

export interface CompatSwitches {
  meshEmul: OverrideMode;
  fp64Emul: OverrideMode;
  atomic64Emul: OverrideMode;
  waveRelax: OverrideMode;
  umaMode: OverrideMode;
  viewCap: number | null;
  forceConventionalRenderer: boolean;
  disableMeshShaders: boolean;
  forceShaderFallback: boolean;
  disableGpuAdvancedFeatures: boolean;
  maxGpuMemoryMb: number | null;
  gpuDiagnostics: boolean;
}

export interface ResolvedGpuProfile {
  raw: RawGpuCaps;
  meshMode: 'Native' | 'ComputeEmulated' | 'Disabled';
  memoryProfile: 'Discrete' | 'UmaCacheCoherent' | 'UmaNonCoherent';
  constrainedUma: boolean;
  umaOptimizations: boolean;
  forceConventionalRenderer: boolean;
  disableAdvancedFeatures: boolean;
  recommendedViewCap: number | null;
  defaultDisplayMode: string;
  defaultMeshRingMb: number;
  defaultInplace: number;
  recommendedThinThreads: number;
  recommendedAheadWorkers: number;
  shaderFallbacks: {
    emulateMesh: boolean;
    emulateFp64: boolean;
    emulateInt64Atomics: boolean;
    atomicSpinBound: number;
    relaxWaveSize: boolean;
  };
  activeSwitches: string[];
  profileHash: string;
  psoCacheFile: string;
}

export const GPU_HARDWARE_PRESETS: Record<string, { label: string; caps: RawGpuCaps; isHybridCpu2P8E?: boolean }> = {
  iris_xe_1335u: {
    label: 'Intel Iris Xe (Xe-LP / i5-1335U, 16 GB UMA)',
    isHybridCpu2P8E: true,
    caps: {
      adapterName: 'Intel(R) Iris(R) Xe Graphics (Gen12.2)',
      vendorId: 0x8086,
      deviceId: 0xa7a0,
      driverVersion: 3101015333,
      dedicatedVramMb: 128,
      sharedSysMemMb: 8064,
      totalPhysicalRamGb: 16,
      uma: true,
      cacheCoherentUma: true,
      meshShaderTier: 0,
      shaderModel: 0x66,
      tiledResourcesTier: 3,
      doublePrecisionFloatOps: false,
      waveOps: true,
      waveLaneCountMin: 8,
      waveLaneCountMax: 32,
      int64ShaderOps: true,
      depthBoundsTest: false,
      barycentrics: false,
      atomicInt64Typed: false,
      atomicInt64Group: true,
      atomicInt64Heap: false,
      enhancedBarriers: false,
    },
  },
  gtx_1650_4gb: {
    label: 'NVIDIA GeForce GTX 1650 (4 GB VRAM / 16 GB RAM)',
    caps: {
      adapterName: 'NVIDIA GeForce GTX 1650',
      vendorId: 0x10de,
      deviceId: 0x1f82,
      driverVersion: 5660300,
      dedicatedVramMb: 4096,
      sharedSysMemMb: 8192,
      totalPhysicalRamGb: 16,
      uma: false,
      cacheCoherentUma: false,
      meshShaderTier: 10,
      shaderModel: 0x66,
      tiledResourcesTier: 3,
      doublePrecisionFloatOps: true,
      waveOps: true,
      waveLaneCountMin: 32,
      waveLaneCountMax: 32,
      int64ShaderOps: true,
      depthBoundsTest: true,
      barycentrics: true,
      atomicInt64Typed: true,
      atomicInt64Group: true,
      atomicInt64Heap: true,
      enhancedBarriers: true,
    },
  },
  rx_7900_xtx: {
    label: 'AMD Radeon RX 7900 XTX (24 GB VRAM / 64 GB RAM)',
    caps: {
      adapterName: 'AMD Radeon RX 7900 XTX',
      vendorId: 0x1002,
      deviceId: 0x744c,
      driverVersion: 2410200,
      dedicatedVramMb: 24576,
      sharedSysMemMb: 32768,
      totalPhysicalRamGb: 64,
      uma: false,
      cacheCoherentUma: false,
      meshShaderTier: 10,
      shaderModel: 0x67,
      tiledResourcesTier: 3,
      doublePrecisionFloatOps: true,
      waveOps: true,
      waveLaneCountMin: 32,
      waveLaneCountMax: 64,
      int64ShaderOps: true,
      depthBoundsTest: true,
      barycentrics: true,
      atomicInt64Typed: true,
      atomicInt64Group: true,
      atomicInt64Heap: true,
      enhancedBarriers: true,
    },
  },
};

function resolveOverride(ov: OverrideMode, fallback: boolean): boolean {
  if (ov === 'on') return true;
  if (ov === 'off') return false;
  return fallback;
}

export function resolveGpuCaps(
  raw: RawGpuCaps,
  sw: CompatSwitches,
  isHybridCpu2P8E = false
): ResolvedGpuProfile {
  const disableAdvancedFeatures = sw.disableGpuAdvancedFeatures || sw.forceConventionalRenderer;
  const hwNativeMesh = raw.meshShaderTier > 0 && raw.shaderModel >= 0x66;
  const allowNativeMesh = hwNativeMesh && !sw.disableMeshShaders && !disableAdvancedFeatures;

  let meshMode: ResolvedGpuProfile['meshMode'];
  if (sw.meshEmul === 'on') {
    meshMode = raw.shaderModel >= 0x66 ? 'ComputeEmulated' : 'Disabled';
  } else if (sw.meshEmul === 'off') {
    meshMode = allowNativeMesh ? 'Native' : 'Disabled';
  } else {
    if (allowNativeMesh) meshMode = 'Native';
    else if (raw.shaderModel >= 0x66) meshMode = 'ComputeEmulated';
    else meshMode = 'Disabled';
  }

  const memoryProfile: ResolvedGpuProfile['memoryProfile'] = !raw.uma
    ? 'Discrete'
    : raw.cacheCoherentUma
      ? 'UmaCacheCoherent'
      : 'UmaNonCoherent';

  const constrainedUma = raw.uma && raw.totalPhysicalRamGb > 0 && raw.totalPhysicalRamGb <= 18;
  const umaOptimizations = resolveOverride(sw.umaMode, raw.uma);

  let recommendedViewCap: number | null = null;
  if (sw.viewCap !== null && sw.viewCap > 0) {
    recommendedViewCap = Math.max(65536, Math.min(1 << 22, sw.viewCap));
  } else if (umaOptimizations || raw.vendorId === 0x8086 || sw.forceConventionalRenderer) {
    recommendedViewCap = 1_000_000;
  }

  const emulateFp64 = resolveOverride(
    sw.forceShaderFallback && sw.fp64Emul === 'auto' ? 'on' : sw.fp64Emul,
    !(raw.doublePrecisionFloatOps && !disableAdvancedFeatures)
  );
  const emulateInt64Atomics = resolveOverride(
    sw.forceShaderFallback && sw.atomic64Emul === 'auto' ? 'on' : sw.atomic64Emul,
    !(raw.atomicInt64Typed && raw.atomicInt64Heap && !disableAdvancedFeatures)
  );
  const relaxWaveSize = resolveOverride(
    sw.forceShaderFallback && sw.waveRelax === 'auto' ? 'on' : sw.waveRelax,
    raw.waveLaneCountMax < 64
  );

  const activeSwitches: string[] = [];
  if (sw.forceConventionalRenderer) activeSwitches.push('VICTORY_FORCE_CONVENTIONAL_RENDERER=1');
  if (sw.disableMeshShaders) activeSwitches.push('VICTORY_DISABLE_MESH_SHADERS=1');
  if (sw.forceShaderFallback) activeSwitches.push('VICTORY_FORCE_SHADER_FALLBACK=1');
  if (sw.disableGpuAdvancedFeatures) activeSwitches.push('VICTORY_DISABLE_GPU_ADVANCED_FEATURES=1');
  if (sw.maxGpuMemoryMb) activeSwitches.push(`VICTORY_MAX_GPU_MEMORY_MB=${sw.maxGpuMemoryMb}`);
  if (sw.gpuDiagnostics || (raw.uma && !hwNativeMesh)) {
    activeSwitches.push('VICTORY_GPU_DIAGNOSTICS=1');
  }
  if (sw.meshEmul !== 'auto') activeSwitches.push(`VICTORY_MESH_EMUL=${sw.meshEmul}`);
  if (sw.fp64Emul !== 'auto') activeSwitches.push(`VICTORY_FP64_EMUL=${sw.fp64Emul}`);
  if (sw.atomic64Emul !== 'auto') activeSwitches.push(`VICTORY_ATOMIC64_EMUL=${sw.atomic64Emul}`);
  if (sw.waveRelax !== 'auto') activeSwitches.push(`VICTORY_WAVE_RELAX=${sw.waveRelax}`);
  if (sw.umaMode !== 'auto') activeSwitches.push(`VICTORY_UMA_OPTIMIZATION=${sw.umaMode}`);
  if (sw.viewCap) activeSwitches.push(`VICTORY_VIEW_CAP=${sw.viewCap}`);

  const hashInput = [
    raw.vendorId.toString(16),
    raw.deviceId.toString(16),
    raw.driverVersion,
    meshMode,
    memoryProfile,
    emulateFp64,
    emulateInt64Atomics,
    relaxWaveSize,
    disableAdvancedFeatures,
  ].join('|');
  const profileHash = createHash('sha256').update(hashInput).digest('hex').slice(0, 16);

  return {
    raw,
    meshMode,
    memoryProfile,
    constrainedUma,
    umaOptimizations,
    forceConventionalRenderer: sw.forceConventionalRenderer,
    disableAdvancedFeatures,
    recommendedViewCap,
    defaultDisplayMode: constrainedUma || sw.forceConventionalRenderer ? '1280x720' : '1920x1080',
    defaultMeshRingMb: raw.uma ? 32 : 64,
    defaultInplace: raw.uma ? 0 : 1,
    recommendedThinThreads: isHybridCpu2P8E ? 4 : 8,
    recommendedAheadWorkers: isHybridCpu2P8E ? 2 : 4,
    shaderFallbacks: {
      emulateMesh: meshMode === 'ComputeEmulated',
      emulateFp64,
      emulateInt64Atomics,
      atomicSpinBound: raw.vendorId === 0x8086 ? 256 : 1024,
      relaxWaveSize,
    },
    activeSwitches,
    profileHash,
    psoCacheFile: `host-pipelines-${profileHash}.bin`,
  };
}

export function generateLauncherArtifacts(opts: {
  presetKey: string;
  ramTier: '8gb' | '16gb';
  gameDir: string;
  cacheDir: string;
  dataDir: string;
  profile: ResolvedGpuProfile;
}): { cmdScript: string; victoryToml: string; xsemuEnv: string } {
  const { ramTier, gameDir, cacheDir, dataDir, profile } = opts;
  const safeGameDir = gameDir || 'D:\\Games\\MyDump';
  const is8gb = ramTier === '8gb';

  const envLines = [
    `set "VICTORY_GAME_DIR=${safeGameDir}"`,
    cacheDir ? `set "VICTORY_CACHE_DIR=${cacheDir}"` : `set "VICTORY_CACHE_DIR=%LOCALAPPDATA%\\VIctory\\cache-pareto"`,
    `set "VICTORY_DISPLAY_MODE=${profile.defaultDisplayMode}"`,
    `set "VICTORY_RENDER_SCALE=${profile.constrainedUma ? '0.65' : '0.5'}"`,
    `set "VICTORY_MESH_EMUL=${profile.meshMode === 'ComputeEmulated' ? 'on' : 'auto'}"`,
    `set "VICTORY_MESH_RING_MB=${profile.defaultMeshRingMb}"`,
    `set "VICTORY_INPLACE=${profile.defaultInplace}"`,
    `set "VICTORY_GPU_DIAGNOSTICS=${profile.activeSwitches.includes('VICTORY_GPU_DIAGNOSTICS=1') ? '1' : '0'}"`,
    `set "VICTORY_MAX_GPU_MEMORY_MB=${profile.raw.uma ? 4096 : profile.raw.dedicatedVramMb}"`,
    `set "VICTORY_THIN_THREADS=${profile.recommendedThinThreads}"`,
    `set "VICTORY_AHEAD_WORKERS=${profile.recommendedAheadWorkers}"`,
    `set "VICTORY_DYNAMIC_SLOTS=${is8gb ? '262144' : '524288'}"`,
    `set "VICTORY_TEXTURE_STAGE_MB=${is8gb ? '64' : '256'}"`,
    `set "VICTORY_CARD_BUFFERS_MB=${is8gb ? '128' : '512'}"`,
    `set "VICTORY_WINDOW_IDLE_MS=${is8gb ? '1500' : '2000'}"`,
    `set "VICTORY_SEND_SPARE_MB=${is8gb ? '16' : '32'}"`,
    `set "VICTORY_AMBIENT=1.0"`,
    `set "VICTORY_AMBIENT_FLOOR=0.05"`,
    `set "VICTORY_SHADOW_LIFT=0.8"`,
    `set "VICTORY_SHARPEN=0.55"`,
    `set "VICTORY_LOG=warn"`,
  ];

  const cmdScript = [
    '@echo off',
    'setlocal EnableExtensions DisableDelayedExpansion',
    `rem Generated by VIctory LITE Workbench for ${profile.raw.adapterName} (${profile.profileHash})`,
    ...envLines,
    `".\\target\\release\\victory.exe" run "%VICTORY_GAME_DIR%\\game_scarlett_master.exe" --console series-s --execute`,
    '',
  ].join('\r\n');

  const victoryToml = [
    '# Generated by VIctory LITE Workbench',
    '[paths]',
    `game_dir = '${safeGameDir}'`,
    cacheDir ? `cache_dir = '${cacheDir}'` : `# cache_dir = 'D:\\victory-data\\cache'`,
    dataDir ? `data_dir = '${dataDir}'` : `# data_dir = 'D:\\victory-data\\data'`,
    'test_titles = []',
    '',
  ].join('\n');

  const xsemuEnv = envLines
    .map((l) => l.replace(/^set "/, '').replace(/"$/, ''))
    .join('\n');

  return { cmdScript, victoryToml, xsemuEnv };
}
