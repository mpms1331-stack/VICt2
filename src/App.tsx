import React, { useEffect, useState } from 'react';
import {
  Cpu,
  FileCode2,
  Layers,
  AlertTriangle,
  Settings2,
  Upload,
  Play,
  Copy,
  Check,
  Download,
} from 'lucide-react';
import type { PeInspectionResult } from './engine/peParser';
import type { ShaderScanResult } from './engine/shaderContainer';
import type { CompatSwitches, RawGpuCaps, ResolvedGpuProfile } from './engine/gpuCaps';
import type { DiagAnalysisResult } from './engine/diagAnalyzer';
import type { HleModuleDef } from './engine/hleRegistry';

type TabId = 'caps' | 'pe' | 'shader' | 'diag' | 'hle';

interface PresetEntry {
  label: string;
  caps: RawGpuCaps;
  isHybridCpu2P8E?: boolean;
}

const DEFAULT_SWITCHES: CompatSwitches = {
  meshEmul: 'auto',
  fp64Emul: 'auto',
  atomic64Emul: 'auto',
  waveRelax: 'auto',
  umaMode: 'auto',
  viewCap: null,
  forceConventionalRenderer: false,
  disableMeshShaders: false,
  forceShaderFallback: false,
  disableGpuAdvancedFeatures: false,
  maxGpuMemoryMb: 4096,
  gpuDiagnostics: true,
};

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const comma = res.indexOf(',');
      resolve(comma >= 0 ? res.slice(comma + 1) : res);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export default function App() {
  const [tab, setTab] = useState<TabId>('caps');

  // Tab 1: GPU Caps & Launcher Generator
  const [presets, setPresets] = useState<Record<string, PresetEntry>>({});
  const [presetKey, setPresetKey] = useState<string>('iris_xe_1335u');
  const [rawCaps, setRawCaps] = useState<RawGpuCaps | null>(null);
  const [isHybrid, setIsHybrid] = useState<boolean>(true);
  const [switches, setSwitches] = useState<CompatSwitches>(DEFAULT_SWITCHES);
  const [resolved, setResolved] = useState<ResolvedGpuProfile | null>(null);
  const [ramTier, setRamTier] = useState<'8gb' | '16gb'>('16gb');
  const [gameDir, setGameDir] = useState('D:\\Games\\MyDump');
  const [cacheDir, setCacheDir] = useState('');
  const [dataDir, setDataDir] = useState('');
  const [launcherFiles, setLauncherFiles] = useState<{
    cmdScript: string;
    victoryToml: string;
    xsemuEnv: string;
  } | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);

  // Tab 2: PE32+ & HLE Census
  const [strictCensus, setStrictCensus] = useState(false);
  const [peResult, setPeResult] = useState<PeInspectionResult | null>(null);
  const [peError, setPeError] = useState<string | null>(null);
  const [peLoading, setPeLoading] = useState(false);

  // Tab 3: Shader Container Scanner
  const [shaderResult, setShaderResult] = useState<ShaderScanResult | null>(null);
  const [shaderError, setShaderError] = useState<string | null>(null);
  const [shaderLoading, setShaderLoading] = useState(false);

  // Tab 4: 0x887A0005 / DRED Diagnostic Analyzer
  const [diagInput, setDiagInput] = useState('');
  const [diagResult, setDiagResult] = useState<DiagAnalysisResult | null>(null);
  const [diagError, setDiagError] = useState<string | null>(null);

  // Tab 5: HLE Registry
  const [hleData, setHleData] = useState<{
    modules: HleModuleDef[];
    totalModules: number;
    totalExports: number;
    hostAllowPatterns: string[];
  } | null>(null);

  useEffect(() => {
    fetch('/api/caps/presets')
      .then((r) => r.json())
      .then((d) => {
        setPresets(d.presets || {});
        const first = d.presets?.iris_xe_1335u;
        if (first) {
          setRawCaps(first.caps);
          setIsHybrid(Boolean(first.isHybridCpu2P8E));
        }
      })
      .catch(() => {});

    fetch('/api/hle/registry')
      .then((r) => r.json())
      .then((d) => setHleData(d))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!rawCaps) return;
    fetch('/api/launcher/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        presetKey,
        ramTier,
        gameDir,
        cacheDir,
        dataDir,
        raw: rawCaps,
        switches,
        isHybridCpu2P8E: isHybrid,
      }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (d.profile) {
          setResolved(d.profile);
          setLauncherFiles({
            cmdScript: d.cmdScript,
            victoryToml: d.victoryToml,
            xsemuEnv: d.xsemuEnv,
          });
        }
      })
      .catch(() => {});
  }, [rawCaps, switches, isHybrid, presetKey, ramTier, gameDir, cacheDir, dataDir]);

  const handlePresetChange = (key: string) => {
    setPresetKey(key);
    const p = presets[key];
    if (p) {
      setRawCaps(p.caps);
      setIsHybrid(Boolean(p.isHybridCpu2P8E));
    }
  };

  const handleCopy = (label: string, text: string) => {
    navigator.clipboard?.writeText(text).then(() => {
      setCopiedField(label);
      setTimeout(() => setCopiedField(null), 1500);
    });
  };

  const handleDownload = (filename: string, content: string) => {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const runPeInspect = async (opts: { file?: File; useSample?: boolean }) => {
    setPeLoading(true);
    setPeError(null);
    try {
      const payload = opts.useSample
        ? { useSample: true, strict: strictCensus }
        : {
            fileName: opts.file!.name,
            fileBase64: await fileToBase64(opts.file!),
            strict: strictCensus,
          };
      const res = await fetch('/api/inspect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to inspect PE');
      setPeResult(data);
    } catch (e) {
      setPeError(e instanceof Error ? e.message : 'Inspection error');
    } finally {
      setPeLoading(false);
    }
  };

  const runShaderScan = async (opts: { file?: File; useSample?: boolean }) => {
    setShaderLoading(true);
    setShaderError(null);
    try {
      const payload = opts.useSample
        ? { useSample: true }
        : {
            fileName: opts.file!.name,
            fileBase64: await fileToBase64(opts.file!),
          };
      const res = await fetch('/api/shader-info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to scan shader');
      setShaderResult(data);
    } catch (e) {
      setShaderError(e instanceof Error ? e.message : 'Scan error');
    } finally {
      setShaderLoading(false);
    }
  };

  const runDiagAnalyze = async (useSample = false) => {
    setDiagError(null);
    try {
      const res = await fetch('/api/diag/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(useSample ? { useSample: true } : { logText: diagInput }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to analyze log');
      if (useSample && data.inputText) setDiagInput(data.inputText);
      setDiagResult(data.analysis);
    } catch (e) {
      setDiagError(e instanceof Error ? e.message : 'Analysis error');
    }
  };

  const tabs: Array<{ id: TabId; label: string; icon: React.ReactNode }> = [
    { id: 'caps', label: 'Iris Xe & GPU Router', icon: <Cpu className="h-4 w-4" /> },
    { id: 'pe', label: 'PE32+ & HLE Census', icon: <FileCode2 className="h-4 w-4" /> },
    { id: 'shader', label: 'DXBC / SGD5 Shaders', icon: <Layers className="h-4 w-4" /> },
    { id: 'diag', label: '0x887A0005 DRED Analyzer', icon: <AlertTriangle className="h-4 w-4" /> },
    { id: 'hle', label: 'HLE Registry', icon: <Settings2 className="h-4 w-4" /> },
  ];

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      <header className="border-b border-zinc-800 bg-zinc-900/70">
        <div className="mx-auto flex max-w-6xl flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-zinc-50">
              VIctory LITE <span className="text-emerald-400">0.2.0</span> — Iris Xe &amp; 4 GB VRAM Workbench
            </h1>
            <p className="text-xs text-zinc-400">
              Capability router, PE32+ &amp; HLE import census, DXBC/SGD5 container scanner, and DRED crash analyzer
            </p>
          </div>
          <nav className="flex flex-wrap gap-1.5">
            {tabs.map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition ${
                  tab === t.id
                    ? 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/40'
                    : 'bg-zinc-900 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200'
                }`}
              >
                {t.icon}
                {t.label}
              </button>
            ))}
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-6">
        {tab === 'caps' && rawCaps && (
          <div className="grid gap-6 lg:grid-cols-12">
            <section className="space-y-4 rounded-lg border border-zinc-800 bg-zinc-900/50 p-4 lg:col-span-5">
              <h2 className="text-sm font-semibold text-zinc-100">Host Hardware &amp; Switches</h2>

              <div>
                <label className="mb-1 block text-xs text-zinc-400">Hardware Profile Preset</label>
                <select
                  value={presetKey}
                  onChange={(e) => handlePresetChange(e.target.value)}
                  className="w-full rounded border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-100"
                >
                  {Object.entries(presets).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-xs text-zinc-400">RAM Profile</label>
                  <select
                    value={ramTier}
                    onChange={(e) => setRamTier(e.target.value as '8gb' | '16gb')}
                    className="w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs"
                  >
                    <option value="16gb">16 GB RAM (Standard)</option>
                    <option value="8gb">8 GB RAM (Ultra-Low)</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-xs text-zinc-400">VICTORY_MESH_EMUL</label>
                  <select
                    value={switches.meshEmul}
                    onChange={(e) =>
                      setSwitches({ ...switches, meshEmul: e.target.value as CompatSwitches['meshEmul'] })
                    }
                    className="w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs"
                  >
                    <option value="auto">auto</option>
                    <option value="on">on (ComputeEmulated)</option>
                    <option value="off">off</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-xs text-zinc-400">VICTORY_MAX_GPU_MEMORY_MB</label>
                  <input
                    type="number"
                    value={switches.maxGpuMemoryMb ?? ''}
                    onChange={(e) =>
                      setSwitches({
                        ...switches,
                        maxGpuMemoryMb: e.target.value ? Number(e.target.value) : null,
                      })
                    }
                    className="w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-zinc-400">Game Dump Path</label>
                  <input
                    type="text"
                    value={gameDir}
                    onChange={(e) => setGameDir(e.target.value)}
                    className="w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs"
                  />
                </div>
              </div>

              <div className="space-y-2 pt-1 text-xs">
                {[
                  ['forceConventionalRenderer', 'VICTORY_FORCE_CONVENTIONAL_RENDERER=1'],
                  ['disableMeshShaders', 'VICTORY_DISABLE_MESH_SHADERS=1'],
                  ['forceShaderFallback', 'VICTORY_FORCE_SHADER_FALLBACK=1'],
                  ['disableGpuAdvancedFeatures', 'VICTORY_DISABLE_GPU_ADVANCED_FEATURES=1'],
                  ['gpuDiagnostics', 'VICTORY_GPU_DIAGNOSTICS=1 (DRED)'],
                ].map(([field, label]) => (
                  <label key={field} className="flex items-center gap-2 text-zinc-300">
                    <input
                      type="checkbox"
                      checked={Boolean(switches[field as keyof CompatSwitches])}
                      onChange={(e) =>
                        setSwitches({ ...switches, [field]: e.target.checked })
                      }
                      className="rounded border-zinc-700 bg-zinc-950 accent-emerald-500"
                    />
                    <span className="font-mono">{label}</span>
                  </label>
                ))}
              </div>
            </section>

            <section className="space-y-4 lg:col-span-7">
              {resolved && (
                <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-4">
                  <div className="mb-3 flex items-center justify-between">
                    <h2 className="text-sm font-semibold text-zinc-100">Resolved D3D12 Capability Profile</h2>
                    <span className="font-mono text-xs text-emerald-400">
                      hash: {resolved.profileHash}
                    </span>
                  </div>
                  <div className="grid gap-3 text-xs sm:grid-cols-3">
                    <div className="rounded border border-zinc-800 bg-zinc-950 p-3">
                      <div className="text-zinc-400">Mesh Mode</div>
                      <div className="mt-1 font-mono text-sm font-semibold text-zinc-100">
                        {resolved.meshMode}
                      </div>
                    </div>
                    <div className="rounded border border-zinc-800 bg-zinc-950 p-3">
                      <div className="text-zinc-400">Memory Profile</div>
                      <div className="mt-1 font-mono text-sm font-semibold text-zinc-100">
                        {resolved.memoryProfile}
                      </div>
                    </div>
                    <div className="rounded border border-zinc-800 bg-zinc-950 p-3">
                      <div className="text-zinc-400">Default Display / Ring</div>
                      <div className="mt-1 font-mono text-sm font-semibold text-zinc-100">
                        {resolved.defaultDisplayMode} · {resolved.defaultMeshRingMb} MiB
                      </div>
                    </div>
                  </div>

                  <div className="mt-3 grid gap-2 text-xs text-zinc-300 sm:grid-cols-2">
                    <div>
                      <span className="text-zinc-500">PSO Cache:</span>{' '}
                      <span className="font-mono">{resolved.psoCacheFile}</span>
                    </div>
                    <div>
                      <span className="text-zinc-500">View Heap Cap:</span>{' '}
                      <span className="font-mono">
                        {resolved.recommendedViewCap ? resolved.recommendedViewCap.toLocaleString() : 'Uncapped'}
                      </span>
                    </div>
                    <div>
                      <span className="text-zinc-500">Threads (Thin / Ahead):</span>{' '}
                      <span className="font-mono">
                        {resolved.recommendedThinThreads} / {resolved.recommendedAheadWorkers}
                      </span>
                    </div>
                    <div>
                      <span className="text-zinc-500">Int64 Spin / Inplace:</span>{' '}
                      <span className="font-mono">
                        {resolved.shaderFallbacks.atomicSpinBound} / {resolved.defaultInplace}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {launcherFiles && (
                <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-4">
                  <div className="mb-2 flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-zinc-100">
                      Generated Play-4GB-VRAM.cmd &amp; XSEmu Env
                    </h3>
                    <div className="flex gap-2">
                      <button
                        onClick={() => handleCopy('xsemu', launcherFiles.xsemuEnv)}
                        className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-xs hover:bg-zinc-800"
                      >
                        {copiedField === 'xsemu' ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                        Copy XSEmu Env
                      </button>
                      <button
                        onClick={() => handleDownload('Play-4GB-VRAM.cmd', launcherFiles.cmdScript)}
                        className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-500"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Download .cmd
                      </button>
                    </div>
                  </div>
                  <pre className="max-h-72 overflow-auto rounded border border-zinc-800 bg-zinc-950 p-3 font-mono text-xs text-zinc-300">
                    {launcherFiles.cmdScript}
                  </pre>
                </div>
              )}
            </section>
          </div>
        )}

        {tab === 'pe' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-900/50 p-4">
              <div className="flex flex-wrap items-center gap-3">
                <label className="inline-flex cursor-pointer items-center gap-2 rounded bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500">
                  <Upload className="h-3.5 w-3.5" />
                  Upload PE32+ (.exe / .dll)
                  <input
                    type="file"
                    accept=".exe,.dll"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) runPeInspect({ file: f });
                    }}
                  />
                </label>
                <button
                  onClick={() => runPeInspect({ useSample: true })}
                  disabled={peLoading}
                  className="inline-flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs font-medium hover:bg-zinc-800"
                >
                  <Play className="h-3.5 w-3.5 text-emerald-400" />
                  Inspect Sample Xbox PE32+
                </button>
              </div>
              <label className="flex items-center gap-2 text-xs text-zinc-300">
                <input
                  type="checkbox"
                  checked={strictCensus}
                  onChange={(e) => setStrictCensus(e.target.checked)}
                  className="accent-emerald-500"
                />
                Strict HLE census (no host DLL pass-through)
              </label>
            </div>

            {peError && (
              <div className="rounded border border-red-800 bg-red-950/40 p-3 text-xs text-red-300">
                {peError}
              </div>
            )}

            {peResult && (
              <div className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-4">
                  <div className="rounded border border-zinc-800 bg-zinc-900/60 p-3 text-xs">
                    <div className="text-zinc-400">Image</div>
                    <div className="mt-1 font-mono font-semibold">{peResult.fileName}</div>
                    <div className="text-zinc-500">{peResult.kind.toUpperCase()} · {peResult.subsystemName}</div>
                  </div>
                  <div className="rounded border border-zinc-800 bg-zinc-900/60 p-3 text-xs">
                    <div className="text-zinc-400">HLE Covered</div>
                    <div className="mt-1 font-mono text-base font-semibold text-emerald-400">
                      {peResult.census.hleCovered} / {peResult.census.totalImports}
                    </div>
                  </div>
                  <div className="rounded border border-zinc-800 bg-zinc-900/60 p-3 text-xs">
                    <div className="text-zinc-400">Host Pass-Through</div>
                    <div className="mt-1 font-mono text-base font-semibold text-sky-400">
                      {peResult.census.hostCovered}
                    </div>
                  </div>
                  <div className="rounded border border-zinc-800 bg-zinc-900/60 p-3 text-xs">
                    <div className="text-zinc-400">Missing Imports</div>
                    <div className="mt-1 font-mono text-base font-semibold text-amber-400">
                      {peResult.census.missingCount}
                    </div>
                  </div>
                </div>

                <div className="grid gap-4 lg:grid-cols-2">
                  <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-4">
                    <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                      Import Census by DLL
                    </h3>
                    <table className="w-full text-left font-mono text-xs">
                      <thead>
                        <tr className="border-b border-zinc-800 text-zinc-500">
                          <th className="py-1.5">DLL</th>
                          <th className="py-1.5 text-right">Funcs</th>
                          <th className="py-1.5 text-right">HLE</th>
                          <th className="py-1.5 text-right">Host</th>
                          <th className="py-1.5 text-right">Missing</th>
                        </tr>
                      </thead>
                      <tbody>
                        {peResult.census.byDll.map((row) => (
                          <tr key={row.dll} className="border-b border-zinc-800/60">
                            <td className="py-1.5 text-zinc-200">{row.dll}</td>
                            <td className="py-1.5 text-right">{row.funcs}</td>
                            <td className="py-1.5 text-right text-emerald-400">{row.hle}</td>
                            <td className="py-1.5 text-right text-sky-400">{row.host}</td>
                            <td className="py-1.5 text-right text-amber-400">{row.missing}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-4">
                    <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                      Sections &amp; Flags ({peResult.dllFlags.join(', ') || 'none'})
                    </h3>
                    <table className="w-full text-left font-mono text-xs">
                      <thead>
                        <tr className="border-b border-zinc-800 text-zinc-500">
                          <th className="py-1.5">Name</th>
                          <th className="py-1.5 text-right">RVA</th>
                          <th className="py-1.5 text-right">VSize</th>
                          <th className="py-1.5 text-right">RawSize</th>
                        </tr>
                      </thead>
                      <tbody>
                        {peResult.sections.map((s) => (
                          <tr key={s.name + s.rva} className="border-b border-zinc-800/60">
                            <td className="py-1.5 text-zinc-200">{s.name}</td>
                            <td className="py-1.5 text-right">0x{s.rva.toString(16)}</td>
                            <td className="py-1.5 text-right">0x{s.virtualSize.toString(16)}</td>
                            <td className="py-1.5 text-right">0x{s.fileSize.toString(16)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {tab === 'shader' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-zinc-800 bg-zinc-900/50 p-4">
              <label className="inline-flex cursor-pointer items-center gap-2 rounded bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500">
                <Upload className="h-3.5 w-3.5" />
                Upload DXBC / CSO / SGD5
                <input
                  type="file"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) runShaderScan({ file: f });
                  }}
                />
              </label>
              <button
                onClick={() => runShaderScan({ useSample: true })}
                disabled={shaderLoading}
                className="inline-flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs font-medium hover:bg-zinc-800"
              >
                <Play className="h-3.5 w-3.5 text-emerald-400" />
                Scan Sample ms_6_6 Mesh DXBC
              </button>
            </div>

            {shaderError && (
              <div className="rounded border border-red-800 bg-red-950/40 p-3 text-xs text-red-300">
                {shaderError}
              </div>
            )}

            {shaderResult && (
              <div className="space-y-4">
                <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-4 text-xs">
                  <div className="flex flex-wrap gap-6">
                    <div>
                      <span className="text-zinc-400">File:</span>{' '}
                      <span className="font-mono font-semibold">{shaderResult.fileName}</span>
                    </div>
                    <div>
                      <span className="text-zinc-400">Containers:</span>{' '}
                      <span className="font-mono font-semibold text-emerald-400">
                        {shaderResult.containersFound}
                      </span>
                    </div>
                    <div>
                      <span className="text-zinc-400">SGD5 Archive:</span>{' '}
                      <span className="font-mono">{shaderResult.isSgd5 ? 'yes' : 'no'}</span>
                    </div>
                  </div>
                </div>

                {shaderResult.containers.map((c) => (
                  <div key={c.shortHash + c.offset} className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-4">
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                      <div className="font-mono text-xs">
                        <span className="text-emerald-400">#{c.shortHash}</span> · {c.shaderKind ?? 'Unknown'} {c.shaderModel ?? ''} · {c.totalSize} B
                      </div>
                      {c.shaderKind?.includes('Mesh') && (
                        <span className="rounded bg-amber-500/15 px-2 py-0.5 text-xs text-amber-300">
                          Iris Xe Route: Lower ms_6_6 → cs_6_6 + Synthetic VS Puller
                        </span>
                      )}
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <div className="mb-1 text-xs font-semibold text-zinc-400">DXBC Chunks</div>
                        <ul className="space-y-1 font-mono text-xs">
                          {c.chunks.map((ch, idx) => (
                            <li key={idx} className="flex justify-between rounded bg-zinc-950 px-2.5 py-1">
                              <span className="text-zinc-200">{ch.fourcc}</span>
                              <span className="text-zinc-400">{ch.summary}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                      <div>
                        <div className="mb-1 text-xs font-semibold text-zinc-400">Output Signature</div>
                        {c.outputs.length === 0 ? (
                          <div className="text-xs text-zinc-500">No OSG1 elements decoded.</div>
                        ) : (
                          <ul className="space-y-1 font-mono text-xs">
                            {c.outputs.map((o, idx) => (
                              <li key={idx} className="flex justify-between rounded bg-zinc-950 px-2.5 py-1">
                                <span>{o.name}{o.semanticIndex}</span>
                                <span className="text-zinc-400">r{o.register}.{o.mask}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === 'diag' && (
          <div className="grid gap-6 lg:grid-cols-12">
            <section className="space-y-3 rounded-lg border border-zinc-800 bg-zinc-900/50 p-4 lg:col-span-6">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">Paste victory-gpu-diag.log</h2>
                <button
                  onClick={() => runDiagAnalyze(true)}
                  className="rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-xs hover:bg-zinc-800"
                >
                  Load 0x887A0005 Sample
                </button>
              </div>
              <textarea
                rows={11}
                value={diagInput}
                onChange={(e) => setDiagInput(e.target.value)}
                placeholder="Paste contents of victory-gpu-diag.log or crashes.log..."
                className="w-full rounded border border-zinc-700 bg-zinc-950 p-3 font-mono text-xs text-zinc-200"
              />
              <button
                onClick={() => runDiagAnalyze(false)}
                className="rounded bg-emerald-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
              >
                Analyze DRED &amp; HRESULT
              </button>
              {diagError && (
                <div className="text-xs text-red-400">{diagError}</div>
              )}
            </section>

            <section className="space-y-4 rounded-lg border border-zinc-800 bg-zinc-900/50 p-4 lg:col-span-6">
              <h2 className="text-sm font-semibold">Diagnostic Findings</h2>
              {!diagResult ? (
                <p className="text-xs text-zinc-500">
                  Run analysis on a log snippet to decode DXGI/D3D12 HRESULTs, active GPU stage, DRED breadcrumbs, and page fault VAs.
                </p>
              ) : (
                <div className="space-y-4 text-xs">
                  {diagResult.hresultsFound.map((h) => (
                    <div key={h.codeHex} className="rounded border border-amber-500/30 bg-amber-500/10 p-3">
                      <div className="font-mono font-semibold text-amber-300">
                        {h.codeHex} — {h.symbol}
                      </div>
                      <p className="mt-1 text-zinc-300">{h.description}</p>
                    </div>
                  ))}
                  <div className="grid grid-cols-2 gap-2 font-mono">
                    <div className="rounded bg-zinc-950 p-2.5">
                      <span className="text-zinc-500">Stage:</span> {diagResult.detectedStage ?? 'n/a'}
                    </div>
                    <div className="rounded bg-zinc-950 p-2.5">
                      <span className="text-zinc-500">Last PSO:</span> {diagResult.lastPso ?? 'n/a'}
                    </div>
                    <div className="rounded bg-zinc-950 p-2.5">
                      <span className="text-zinc-500">PageFault VA:</span> {diagResult.pageFaultVa ?? 'n/a'}
                    </div>
                    <div className="rounded bg-zinc-950 p-2.5">
                      <span className="text-zinc-500">Mesh Emul Draws:</span> {diagResult.meshEmulDraws ?? 'n/a'}
                    </div>
                  </div>
                  {diagResult.dredOpsFound.length > 0 && (
                    <div>
                      <div className="mb-1 font-semibold text-zinc-300">DRED Auto-Breadcrumbs</div>
                      <div className="flex flex-wrap gap-1.5 font-mono">
                        {diagResult.dredOpsFound.map((op) => (
                          <span key={op.opcode} className="rounded bg-zinc-950 px-2 py-1 text-emerald-300">
                            #{op.opcode} {op.name}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  <div>
                    <div className="mb-1 font-semibold text-zinc-300">Recommended Actions</div>
                    <ul className="list-disc space-y-1 pl-4 text-zinc-300">
                      {diagResult.summaryRecommendations.map((r, i) => (
                        <li key={i}>{r}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}
            </section>
          </div>
        )}

        {tab === 'hle' && hleData && (
          <div className="space-y-4">
            <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-4 text-xs text-zinc-300">
              <span className="font-semibold text-zinc-100">{hleData.totalModules} HLE Modules</span> ·{' '}
              <span className="font-semibold text-emerald-400">{hleData.totalExports} Exported Symbols</span> ·{' '}
              <span>{hleData.hostAllowPatterns.length} Host Pass-Through DLL Patterns</span>
            </div>
            <div className="grid gap-4 md:grid-cols-2">
              {hleData.modules.map((m) => (
                <div key={m.name} className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-4">
                  <div className="flex items-center justify-between">
                    <h3 className="font-mono text-sm font-semibold text-emerald-300">{m.name}</h3>
                    <span className="text-xs text-zinc-400">{m.exports.length} exports</span>
                  </div>
                  <div className="mt-1 font-mono text-[11px] text-zinc-400">
                    DLLs: {m.dlls.join(', ')}
                  </div>
                  {m.notes && <p className="mt-2 text-xs text-zinc-300">{m.notes}</p>}
                  <div className="mt-2 flex flex-wrap gap-1 font-mono text-[11px] text-zinc-300">
                    {m.exports.map((ex) => (
                      <span key={ex} className="rounded bg-zinc-950 px-1.5 py-0.5">
                        {ex}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
