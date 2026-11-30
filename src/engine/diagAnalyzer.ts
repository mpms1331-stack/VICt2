export interface HresultDiagnosis {
  codeHex: string;
  symbol: string;
  description: string;
  remediations: string[];
}

const HRESULT_TABLE: Record<number, { symbol: string; description: string; remediations: string[] }> = {
  0x00000000: {
    symbol: 'S_OK',
    description: 'Device still reports healthy; failure originated in host API, allocation, or command validation.',
    remediations: ['Inspect host API logs and shader/pipeline creation traces before the fault.'],
  },
  0x887a0005: {
    symbol: 'DXGI_ERROR_DEVICE_REMOVED',
    description: 'GPU device removed (page fault, driver crash, or invalid memory access).',
    remediations: [
      'Set VICTORY_GPU_DIAGNOSTICS=1 to enable DRED Page Fault VA and Auto-Breadcrumbs.',
      'Ensure VICTORY_INPLACE=0 on Intel Iris Xe / UMA to prevent OpenExistingHeapFromAddress1 faults.',
      'Verify Mesh-to-Compute emulation is active (VICTORY_MESH_EMUL=on) on GPUs without MeshShaderTier >= 1.',
    ],
  },
  0x887a0006: {
    symbol: 'DXGI_ERROR_DEVICE_HUNG',
    description: 'GPU hung past Windows 2s TDR timeout (heavy frame, shader loop, or Int64 atomic spinlock contention).',
    remediations: [
      'Lower VICTORY_DISPLAY_MODE to 1280x720 or 960x540.',
      'Try VICTORY_FORCE_CONVENTIONAL_RENDERER=1 or VICTORY_FORCE_SHADER_FALLBACK=1.',
      'Ensure Int64 atomic spinlock bound is 256 (0.2.0 Xe-LP TDR safety default).',
    ],
  },
  0x887a0007: {
    symbol: 'DXGI_ERROR_DEVICE_RESET',
    description: 'GPU reset due to badly formed command, descriptor/state mismatch, or invalid root binding.',
    remediations: [
      'Delete stale host-pipelines-*.bin PSO cache and re-warm pipelines.',
      'Check for unbound SLOT_ATOMIC64_LOCKS root UAV or root signature mismatches.',
    ],
  },
  0x887a0020: {
    symbol: 'DXGI_ERROR_DRIVER_INTERNAL_ERROR',
    description: 'Display driver internal error (Intel Xe-LP IGC driver fault, PSO cache mismatch, or unsupported feature).',
    remediations: [
      'Update Intel Arc & Iris Xe Graphics driver to latest WHQL.',
      'Set VICTORY_DISABLE_GPU_ADVANCED_FEATURES=1 to disable depth bounds & tiled LOD.',
      'Purge profile-isolated host-pipelines-<hash>.bin cache.',
    ],
  },
  0x887a0001: {
    symbol: 'DXGI_ERROR_INVALID_CALL',
    description: 'Invalid DXGI/D3D12 call parameter or unsupported capability.',
    remediations: ['Run with VICTORY_D3D12_DEBUG=1 to capture exact D3D12 validation layer message.'],
  },
  0x887a0004: {
    symbol: 'DXGI_ERROR_UNSUPPORTED',
    description: 'Requested D3D12/DXGI feature is not supported by this adapter/driver.',
    remediations: ['Enable VICTORY_DISABLE_GPU_ADVANCED_FEATURES=1 and VICTORY_MESH_EMUL=on.'],
  },
  0x8007000e: {
    symbol: 'E_OUTOFMEMORY',
    description: 'Exhausted shared UMA RAM or WDDM commit budget.',
    remediations: [
      'Configure a 24-40 GB manual SSD pagefile in Windows.',
      'Set VICTORY_MAX_GPU_MEMORY_MB=4096 and VICTORY_DISPLAY_MODE=1280x720.',
      'Use Play-4GB-VRAM.cmd 8gb low-memory profile flags (VICTORY_CARD_BUFFERS_MB=128).',
    ],
  },
  0x80070057: {
    symbol: 'E_INVALIDARG',
    description: 'Invalid argument passed to D3D12 API (often Windows 10 System32 D3D12Core.dll too old for SM 6.6).',
    remediations: [
      'Place Microsoft.Direct3D.D3D12 1.620.2 D3D12Core.dll inside target/release/D3D12/.',
      'Purge stale PSO cache files.',
    ],
  },
  0x80004005: {
    symbol: 'E_FAIL',
    description: 'Unspecified D3D12 runtime/driver failure.',
    remediations: ['Enable VICTORY_GPU_DIAGNOSTICS=1 and VICTORY_LOG=debug.'],
  },
};

export const DRED_OP_NAMES: Record<number, string> = {
  0: 'SetMarker',
  1: 'BeginEvent',
  2: 'EndEvent',
  3: 'DrawInstanced',
  4: 'DrawIndexedInstanced',
  5: 'ExecuteIndirect',
  6: 'Dispatch',
  7: 'CopyBufferRegion',
  8: 'CopyTextureRegion',
  9: 'CopyResource',
  10: 'CopyTiles',
  11: 'ResolveSubresource',
  12: 'ClearRenderTargetView',
  13: 'ClearUnorderedAccessView',
  14: 'ClearDepthStencilView',
  15: 'ResourceBarrier',
  16: 'ExecuteBundle',
  17: 'Present',
  18: 'ResolveQueryData',
  19: 'BeginSubmission',
  20: 'EndSubmission',
  26: 'WriteBufferImmediate',
  31: 'BuildRaytracingAccelerationStructure',
  34: 'DispatchRays',
  39: 'SetPipelineState1',
  42: 'DispatchMesh',
};

export interface DiagAnalysisResult {
  hresultsFound: HresultDiagnosis[];
  detectedStage: string | null;
  lastPso: string | null;
  dredOpsFound: Array<{ opcode: number; name: string }>;
  pageFaultVa: string | null;
  meshEmulDraws: number | null;
  activeSwitches: string[];
  summaryRecommendations: string[];
}

export function describeHresult(hrUnsigned: number): HresultDiagnosis {
  const code = hrUnsigned >>> 0;
  const codeHex = `0x${code.toString(16).toUpperCase().padStart(8, '0')}`;
  const found = HRESULT_TABLE[code];
  if (found) {
    return { codeHex, ...found };
  }
  return {
    codeHex,
    symbol: 'UNKNOWN_HRESULT',
    description: 'Unrecognized D3D12/DXGI error code; inspect crashes.log with VICTORY_GPU_DIAGNOSTICS=1.',
    remediations: ['Run isolation pass A: VICTORY_DISABLE_GPU_ADVANCED_FEATURES=1'],
  };
}

export function analyzeDiagnosticLog(logText: string): DiagAnalysisResult {
  const hresultMatches = [...logText.matchAll(/0x[0-9a-fA-F]{8}/g)].map((m) =>
    parseInt(m[0], 16)
  );
  const uniqueHrs = [...new Set(hresultMatches)].filter(
    (v) => v === 0 || (v >>> 0) >= 0x80000000
  );
  const hresultsFound = uniqueHrs.map(describeHresult);

  const stageMatch = logText.match(/stage=([a-zA-Z0-9_]+)/);
  const psoMatch = logText.match(/last_pso="([^"]+)"/);
  const meshMatch = logText.match(/mesh_emul_draws=(\d+)/);
  const pfMatch = logText.match(/PageFault(?:VA)?[:=]\s*(0x[0-9a-fA-F]+)/i);

  const dredOpsFound: Array<{ opcode: number; name: string }> = [];
  for (const [opStr, opName] of Object.entries(DRED_OP_NAMES)) {
    if (logText.includes(opName)) {
      dredOpsFound.push({ opcode: Number(opStr), name: opName });
    }
  }

  const activeSwitches = [...new Set([...logText.matchAll(/VICTORY_[A-Z0-9_]+=[^\s,;]+/g)].map((m) => m[0]))];

  const recs = new Set<string>();
  for (const h of hresultsFound) {
    for (const r of h.remediations) recs.add(r);
  }
  if (dredOpsFound.some((o) => o.name === 'DispatchMesh')) {
    recs.add('DRED breadcrumb hit DispatchMesh — verify VICTORY_MESH_EMUL=on is active and not overridden to off.');
  }
  if (dredOpsFound.some((o) => o.name === 'ExecuteIndirect')) {
    recs.add('DRED breadcrumb hit ExecuteIndirect — check VICTORY_MESH_RING_MB (try 64) and indirect mesh clamping.');
  }
  if (recs.size === 0) {
    recs.add('No fatal D3D12 HRESULT detected in log snippet. Verify VICTORY_GPU_DIAGNOSTICS=1 if capturing a crash.');
  }

  return {
    hresultsFound,
    detectedStage: stageMatch?.[1] ?? null,
    lastPso: psoMatch?.[1] ?? null,
    dredOpsFound,
    pageFaultVa: pfMatch?.[1] ?? null,
    meshEmulDraws: meshMatch ? Number(meshMatch[1]) : null,
    activeSwitches,
    summaryRecommendations: [...recs],
  };
}

export const SAMPLE_DIAG_LOG = `[VIctory] DeviceRemoved detected!
RemovedReason: 0x887A0005 (DXGI_ERROR_DEVICE_REMOVED)
stage=mesh_to_compute_emulation frame=412 submissions=1840 draws=29140 mesh_emul_draws=4180 presents=411 last_pso="CS_MeshLower_7f3a91c0" dred=Light
Adapter: Intel(R) Iris(R) Xe Graphics (vendor=0x8086 device=0xA7A0)
DRED Auto-Breadcrumbs: ExecuteIndirect -> ResourceBarrier -> Dispatch
DRED PageFaultVA: 0x0000000142A8F000
Active switches: VICTORY_GPU_DIAGNOSTICS=1 VICTORY_MESH_EMUL=auto VICTORY_INPLACE=0 VICTORY_DISPLAY_MODE=1280x720`;
