import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HLE_MODULES, DEFAULT_HOST_ALLOW_PATTERNS } from './src/engine/hleRegistry.js';
import { parsePe32Plus, buildSyntheticXboxPeSample } from './src/engine/peParser.js';
import { scanShaderBinary, buildSyntheticMeshDxbcSample } from './src/engine/shaderContainer.js';
import {
  GPU_HARDWARE_PRESETS,
  resolveGpuCaps,
  generateLauncherArtifacts,
  CompatSwitches,
  RawGpuCaps,
} from './src/engine/gpuCaps.js';
import { analyzeDiagnosticLog, SAMPLE_DIAG_LOG } from './src/engine/diagAnalyzer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '25mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, version: '0.2.0', runtime: 'node' });
  });

  app.get('/api/hle/registry', (_req, res) => {
    const totalExports = HLE_MODULES.reduce((sum, m) => sum + m.exports.length, 0);
    res.json({
      modules: HLE_MODULES,
      totalModules: HLE_MODULES.length,
      totalExports,
      hostAllowPatterns: DEFAULT_HOST_ALLOW_PATTERNS,
    });
  });

  app.post('/api/inspect', (req, res) => {
    try {
      const { fileBase64, fileName, strict, useSample } = req.body ?? {};
      const buf = useSample
        ? buildSyntheticXboxPeSample()
        : Buffer.from(String(fileBase64 || ''), 'base64');
      if (buf.length === 0) {
        res.status(400).json({ error: 'Provide a PE32+ binary or select useSample.' });
        return;
      }
      const result = parsePe32Plus(
        buf,
        useSample ? 'game_scarlett_sample.exe' : String(fileName || 'uploaded.exe'),
        Boolean(strict)
      );
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to parse PE32+' });
    }
  });

  app.post('/api/shader-info', (req, res) => {
    try {
      const { fileBase64, fileName, useSample } = req.body ?? {};
      const buf = useSample
        ? buildSyntheticMeshDxbcSample()
        : Buffer.from(String(fileBase64 || ''), 'base64');
      if (buf.length === 0) {
        res.status(400).json({ error: 'Provide a DXBC/SGD5 binary or select useSample.' });
        return;
      }
      const result = scanShaderBinary(
        buf,
        useSample ? 'sample_ms_6_6.dxbc' : String(fileName || 'uploaded.dxbc')
      );
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to scan shader' });
    }
  });

  app.get('/api/caps/presets', (_req, res) => {
    res.json({ presets: GPU_HARDWARE_PRESETS });
  });

  app.post('/api/caps/resolve', (req, res) => {
    try {
      const { raw, switches, isHybridCpu2P8E } = req.body as {
        raw: RawGpuCaps;
        switches: CompatSwitches;
        isHybridCpu2P8E?: boolean;
      };
      if (!raw || !switches) {
        res.status(400).json({ error: 'Missing raw GPU caps or compatibility switches.' });
        return;
      }
      const profile = resolveGpuCaps(raw, switches, Boolean(isHybridCpu2P8E));
      res.json(profile);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to resolve caps' });
    }
  });

  app.post('/api/launcher/generate', (req, res) => {
    try {
      const { presetKey, ramTier, gameDir, cacheDir, dataDir, raw, switches, isHybridCpu2P8E } =
        req.body as {
          presetKey: string;
          ramTier: '8gb' | '16gb';
          gameDir: string;
          cacheDir: string;
          dataDir: string;
          raw: RawGpuCaps;
          switches: CompatSwitches;
          isHybridCpu2P8E?: boolean;
        };
      const profile = resolveGpuCaps(raw, switches, Boolean(isHybridCpu2P8E));
      const artifacts = generateLauncherArtifacts({
        presetKey: presetKey || 'iris_xe_1335u',
        ramTier: ramTier === '8gb' ? '8gb' : '16gb',
        gameDir: gameDir || '',
        cacheDir: cacheDir || '',
        dataDir: dataDir || '',
        profile,
      });
      res.json({ profile, ...artifacts });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to generate config' });
    }
  });

  app.post('/api/diag/analyze', (req, res) => {
    const { logText, useSample } = req.body ?? {};
    const text = useSample ? SAMPLE_DIAG_LOG : String(logText || '');
    if (!text.trim()) {
      res.status(400).json({ error: 'Provide diagnostic log text to analyze.' });
      return;
    }
    res.json({
      inputText: text,
      analysis: analyzeDiagnosticLog(text),
    });
  });

  // Windows/D3D12 native-only commands stubbed cleanly for web environment
  for (const route of ['/api/runtime/run', '/api/runtime/warm', '/api/runtime/replay']) {
    app.post(route, (_req, res) => {
      res.status(501).json({
        error: 'Not yet migrated',
        detail: 'Live title execution, driver PSO warming, and GPU frame replay require Windows x64 + Direct3D 12 hardware.',
      });
    });
  }

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`VIctory LITE Workbench listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
