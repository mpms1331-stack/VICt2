# VIctory Iris Xe Compatibility 0.2.0 — Technical Architecture & Guide

This document details the engineering work on branch `feature/intel-iris-xe-graphics-compatibility` to adapt **VIctory** for **Intel Iris Xe Graphics (Xe-LP / Gen12.2)** on **Windows 11 / DirectX 12** (reference machine: Samsung Galaxy Book 4, Intel Core i5-1335U 2P+8E / 12 threads, 16 GB shared UMA RAM, launched via **XSEmu**).

> **Verification Status Notice:** All code in `0.2.0` has been cross-type-checked for `x86_64-pc-windows-msvc` (debug, test, and `--release --locked`) and validated with automated unit tests and `cargo xtask policy` on Linux. **Real-hardware execution on an Intel Iris Xe laptop inside XSEmu has not yet been performed in this build environment** and must be verified on the target machine using the protocol at the end of this document.

---

## 1. Forensic Analysis of `0x887A0005` (`DXGI_ERROR_DEVICE_REMOVED`) on Intel Iris Xe

When XSEmu launches `VICt3` on Intel Iris Xe, the process boots and initializes D3D12, then exits with `0x887A0005` (`DXGI_ERROR_DEVICE_REMOVED`) when loading the first cutscene. Static audit of the rendering backend identified **seven concrete root causes** that can trigger `DXGI_ERROR_DEVICE_REMOVED` / `DXGI_ERROR_DEVICE_HUNG` on Xe-LP:

| # | Root Cause | Location | Effect on Intel Iris Xe (Xe-LP) | Mitigation in 0.2.0 |
|---|---|---|---|---|
| 1 | **No hardware Mesh Shaders (`ms_6_6`)** | `pipeline/host.rs`, `draw.rs` | Xe-LP supports SM 6.6 but `MeshShaderTier == NOT_SUPPORTED`; native mesh PSOs and `DISPATCH_MESH` indirect signatures fail or drop world/character geometry. | Real **Mesh-to-Compute Emulation Path** (`ms_6_6` -> `cs_6_6` -> ring buffers -> synthetic `vs_6_6` puller + `SV_PrimitiveID` PS). |
| 2 | **`OpenExistingHeapFromAddress1` (`VICTORY_INPLACE=1` on UMA)** | `inplace.rs` | Previously defaulted ON for UMA; Intel Xe-LP WDDM drivers frequently fault (`DEVICE_REMOVED`) when GPU accesses CPU-backed virtual memory mapped via `OpenExistingHeapFromAddress1` across page protection transitions. | Reverted default `VICTORY_INPLACE` to **`0` (OFF)** on UMA (still opt-in via `VICTORY_INPLACE=1`). |
| 3 | **Unbound `SLOT_ATOMIC64_LOCKS` root UAV** | `draw.rs` | If the 256 KiB software atomic64 lock table allocation failed, the draw still executed with an unbound root UAV -> immediate GPU page fault. | Safe draw drop (`return false`) if `atomic64_locks_va()` is `None`. |
| 4 | **Long spinlock loop in software Int64 atomics** | `victory-shader/src/emit/lower.rs` | `max_spin = 1024` inside contended Xe-LP sub-slices can trigger Windows WDDM 2-second GPU TDR (`DXGI_ERROR_DEVICE_HUNG`). | Reduced `max_spin` to **`256`** for Xe-LP TDR safety. |
| 5 | **4K (`3840x2160`) swapchain/target pressure on 16 GB UMA** | `dxgi.rs`, `residency.rs` | 4K render targets + shadow buffers exhaust the 8 GB WDDM shared GPU memory cap during cutscene load. | Default `1280x720` on constrained UMA / conventional profiles + `VICTORY_MAX_GPU_MEMORY_MB` residency clamp. |
| 6 | **Depth bounds / Tiled resources / Stale PSO blobs** | `host.rs`, `tiles.rs`, `pipeline/library.rs` | Enabling unsupported/fragile features or loading a PSO cache compiled under a different Intel IGC driver or mesh mode causes `E_INVALIDARG` / `0x887A0005`. | Gated depth bounds & tiled resources (`tier >= 2`), and isolated PSO cache files by `profile_hash` (`host-pipelines-<hash>.bin`). |
| 7 | **Zero release diagnostics in XSEmu builds** | `diag.rs`, `host.rs`, `d3d12x.rs` | Previous DRED/crash reporting only compiled under `--features diagnostics`, leaving XSEmu `--release` users with only `Exit code 0x887A0005`. | Always-compiled release diagnostic module with DRED, stage/PSO breadcrumbs, and `victory-gpu-diag.log`. |

---

## 2. Release-Ready `0x887A0005` Diagnostic System (`crates/victory-gpu/src/diag.rs`)

- **Always compiled into `--release` builds** (no `--features diagnostics` required).
- **Pre-device DRED activation:** Calls `ID3D12DeviceRemovedExtendedDataSettings::SetAutoBreadcrumbsEnablement` and `SetPageFaultEnablement` (`D3D12_DRED_ENABLEMENT_FORCED_ON`) prior to `D3D12CreateDevice` whenever `VICTORY_GPU_DIAGNOSTICS=1` or automatically on UMA GPUs lacking native Mesh Shaders.
- **Low-overhead atomic tracking:** Records current `GpuStage` (DeviceInit, PipelineCreate, Draw, Dispatch, Present, Submit), last built PSO name, submission count, draw count, and emulated mesh draw count.
- **Structured Crash Report:** On any `DXGI_ERROR_DEVICE_REMOVED` / `DEVICE_RESET` / `DEVICE_HUNG` HRESULT, queries `ID3D12Device::GetDeviceRemovedReason()`, decodes DRED Auto-Breadcrumbs and Page Fault VA/allocations (`ID3D12DeviceRemovedExtendedData`), logs the full GPU capability profile and active `VICTORY_*` overrides, and writes `victory-gpu-diag.log`.
- **Safe Device-Loss Guard:** Sets a global `DEVICE_LOST` flag so subsequent draws/submissions return cleanly rather than compounding errors.

---

## 3. GPU Capability Detection & Automatic Fallback Routing (`crates/victory-gpu/src/caps.rs`)

At device initialization, `query_device_caps` queries:
- Adapter vendor/device ID, driver version, dedicated vs shared memory, UMA & Cache-Coherent UMA (`D3D12_FEATURE_ARCHITECTURE1`).
- Highest D3D12 feature level, highest root signature version, Shader Model (`6.6` required).
- `MeshShaderTier` & amplification shader support, `TiledResourcesTier`, `DepthBoundsTestSupported`, `DoublePrecisionFloatShaderOps`, `Int64ShaderOps`, `AtomicInt64OnTypedResourceSupported`, `AnisoFilterWithPointMip`, and `WaveLaneCountMin`/`Max`.
- Propagates the resulting target capability flags into `victory_shader::caps::set_target_caps(...)` and computes a 64-bit `profile_hash` used to isolate both the shader cache (`shader_cache.rs`) and PSO library (`pipeline/library.rs`).

**Automatic Routing on Intel Iris Xe (Xe-LP):**
- `MeshMode`: `Emulated` (Compute-to-Graphics path) — discrete GPUs with `MeshShaderTier >= 1` remain on `Native` with zero overhead.
- `ShaderFallback`: `Int64Atomics` software spinlock (`max_spin = 256`), `Fp64` lowering when unsupported, wave size clamping to hardware `WaveLaneCountMin..=Max`.
- `UMA`: `constrained_uma = true` (16 GB shared RAM), `VICTORY_INPLACE` defaults to `0`, display mode defaults to `1280x720`, mesh emulation ring defaults to `32 MiB`.

---

## 4. Mesh-to-Compute Emulation Path

### Architecture Overview

```
Console MS (ms_6_6)
   │  victory-shader (lower.rs + mesh_emul.rs)
   ▼
Lowered Compute Shader (cs_6_6)          Synthetic Vertex Puller (vs_6_6)
   │  Writes into intermediate UAVs          ▲  Reads SV_VertexID + SLOT_MESH_META
   ▼                                         │  + SLOT_MESH_VERTS (t251, space 1)
┌────────────────────────────────────────────┴─────────────────────────┐
│ MeshEmulPool (lazily allocated on first emulated mesh draw)          │
│  - SLOT_MESH_VERTS   (u251 / t251, space 1): ~62% of ring budget     │
│  - SLOT_MESH_INDICES (u250, space 1 -> R32_UINT IB): ~25%            │
│  - SLOT_MESH_PRIMS   (u249 / t249, space 1): ~13% (PSG1 attrs)       │
│  - SLOT_MESH_META    (t248, space 1): 4096 x 256 B upload ring       │
└────────────────────────────────────────────┬─────────────────────────┘
                                             ▼  (if prim_stride > 0)
                                    Patched Pixel Shader (ps_6_6)
                                      Reads SV_PrimitiveID + SLOT_MESH_META
                                      + SLOT_MESH_PRIMS (t249, space 1)
```

### Key Implementation Details
1. **Per-Slice Header (`SLOT_MESH_META`, `t248, space 1`):** 4 dwords `[base_vert_bytes, base_prim_idx, base_prim_bytes, group_offset]` written per chunk into a rotating 256-byte upload ring slot (zero CPU/GPU write hazards).
2. **Exact Index & Stride Layout (`MeshEmulLayout`):**
   - Vertex and per-primitive strides are 16-byte aligned.
   - `setMeshOutputCounts` initializes unused triangle indices in the group to `(0, 0, 0)` (degenerate triangles, discarded cleanly by the rasterizer).
   - `emitIndices` writes global vertex indices `local_gx * max_vertices + i_k` into `SLOT_MESH_INDICES`.
   - `Input::GroupId(0)` / `Input::MeshGroup` automatically adds `group_offset` so multi-chunk dispatches preserve exact console mesh group IDs.
3. **Title Root State Fidelity:** In `draw.rs::bind_stage`, title root arguments are read from **graphics** root state (`title_compute = false`) even during the lowered compute pass (`host_compute = true`), matching Xbox/D3D12 where Mesh Shaders receive `SetGraphicsRoot*` bindings.
4. **Indirect Mesh Support (`ExecuteIndirect(DISPATCH_MESH)`):**
   - Preserves `indirect::bound` GPU argument clamping.
   - Runs a tiny SM 5.1 compute shader (`MESH_INDIRECT_PREP_CS`) on the GPU to expand the clamped mesh group count into `DispatchArguments`, `DrawIndexedArguments`, and `SliceMeta`, then runs `ExecuteIndirect(Dispatch)` -> barriers -> `ExecuteIndirect(DrawIndexed)` without any CPU readback or `DISPATCH_MESH` command signature.
5. **Shader Cache `VSH2`:** `crates/victory-gpu/src/shader_cache.rs` persists `EmulatedMeshInfo` (layout + synthetic `puller_vs_dxil`) alongside the lowered `cs_6_6` bytecode and invalidates cache entries whenever GPU capabilities or compatibility env vars change.

### Known Scope & Limitations
- Amplification Shaders (`as_6_6`) are explicitly refused with a descriptive diagnostic message if encountered (the target title's primary mesh path does not require them, and Intel Xe-LP lacks hardware AS/MS).
- Very large indirect mesh dispatches exceeding one ring buffer chunk (`max_groups_per_chunk`) are clamped to `max_groups_per_chunk` on GPU (increase `VICTORY_MESH_RING_MB` up to `256` if needed; direct `DispatchMesh` automatically splits into arbitrarily many chunks).
- Multi-draw indirect mesh records are capped at 64 records per `ExecuteIndirect` call.

---

## 5. Intel Core i5-1335U Hybrid CPU Scheduling & PSO Cache Isolation

- **Hybrid Topology (`crates/victory-gpu/src/cores.rs`):** Queries Windows CPU Sets (`GetSystemCpuSetInformation`) and identifies narrow-P-core CPUs (`<= 4` fast logical threads + E-cores, such as i5-1335U's 2P/4T + 8E/8T).
  - `victory-submit` / `victory-relay` stay on P-cores (`VICTORY_FAST_CORES=1` default on 2P+8E).
  - `list/thin.rs` defaults to `4` workers steered onto E-cores (`keep_on_efficiency_cores`).
  - `texture/ahead.rs` defaults to `2` copy-queue workers steered onto E-cores (`VICTORY_AHEAD_WORKERS` override).
  - PSO background workers burst on E-cores with Windows EcoQoS (`VICTORY_ECO_QOS`).
- **Profile-Isolated PSO Cache (`crates/victory-gpu/src/pipeline/library.rs`):** Stores `host-pipelines-<profile_hash>.bin` so switching compatibility modes or updating Intel graphics drivers never loads incompatible driver PSO blobs.

---

## 6. Compatibility Environment Variables Reference

| Variable | Values | Default on Iris Xe | Purpose |
|---|---|---|---|
| `VICTORY_GPU_DIAGNOSTICS` | `0` / `1` | Auto ON (UMA without MS) | Enables DRED breadcrumbs, page-fault diagnostics, and `victory-gpu-diag.log`. |
| `VICTORY_MESH_EMUL` | `auto` / `on` / `off` | `auto` (-> `on`) | Controls Mesh-to-Compute emulation path. |
| `VICTORY_MESH_RING_MB` | `8`..`256` | `32` (UMA) / `64` (dGPU) | Total size in MiB of intermediate Mesh-to-Compute GPU ring buffers. |
| `VICTORY_FORCE_CONVENTIONAL_RENDERER` | `0` / `1` | `0` | Forces conventional VS/CS/PS + emulated mesh rendering even on Mesh-capable GPUs. |
| `VICTORY_DISABLE_MESH_SHADERS` | `0` / `1` | `0` | Disables native hardware Mesh Shaders (routes to emulation unless `VICTORY_MESH_EMUL=off`). |
| `VICTORY_FORCE_SHADER_FALLBACK` | `0` / `1` | `0` | Forces software Int64 atomics / FP64 fallback paths for testing/stability. |
| `VICTORY_UMA_OPTIMIZATION` | `0` / `1` | `1` (on UMA) | Enables UMA-aware memory budgets and residency tuning. |
| `VICTORY_DISABLE_GPU_ADVANCED_FEATURES` | `0` / `1` | `0` | Disables depth bounds test, tiled resources, and forces conservative 720p defaults. |
| `VICTORY_MAX_GPU_MEMORY_MB` | integer MiB | WDDM budget | Hard cap on GPU memory budget reported to `residency.rs` (e.g. `4096` or `5120`). |
| `VICTORY_DISPLAY_MODE` | `WxH` | `1280x720` (UMA) | Overrides resolution reported to the title (e.g. `1280x720`, `960x540`). |
| `VICTORY_INPLACE` | `0` / `1` | `0` (safe default) | Controls `OpenExistingHeapFromAddress1` in-place UMA mapping (`0` recommended on Xe-LP). |
| `VICTORY_AHEAD_WORKERS` | `1`..`8` | `2` (i5-1335U) / `4` | Number of background copy-queue texture upload workers. |
| `VICTORY_THIN_THREADS` | `1`..`32` | `4` (i5-1335U) / `8` | Number of `VICTORY_THIN=1` command-list translation workers. |

---

## 7. Real-Hardware Test Protocol (Samsung Galaxy Book 4 + XSEmu)

1. **Pre-requisites on Windows 11:**
   - Update **Intel Arc & Iris Xe Graphics** driver to the latest WHQL release.
   - Ensure Windows 11 has a **24–32 GB SSD pagefile** (16 GB RAM is shared between OS, game dump, and Iris Xe).
   - Push branch `feature/intel-iris-xe-graphics-compatibility` to `https://github.com/mpms1331-stack/VICt3`.
2. **Import in XSEmu:**
   - Open XSEmu -> **Add custom runner** -> Repository `https://github.com/mpms1331-stack/VICt3` -> select commit/branch `feature/intel-iris-xe-graphics-compatibility`.
3. **Baseline Run (Recommended First Test):**
   - Run with default Iris Xe auto-detection (automatically enables `VICTORY_GPU_DIAGNOSTICS=1`, `MeshMode::Emulated`, `VICTORY_INPLACE=0`, `1280x720`, `32 MiB` mesh ring, E-core scheduling).
   - Optional extra-safe env vars if memory pressure is high:
     ```
     VICTORY_GPU_DIAGNOSTICS=1
     VICTORY_MAX_GPU_MEMORY_MB=4096
     VICTORY_DISPLAY_MODE=1280x720
     VICTORY_MESH_RING_MB=32
     ```
4. **Diagnostic Isolation (If `0x887A0005` Still Occurs):**
   - Inspect `victory-gpu-diag.log` (check `RemovedReason`, `DRED Auto-Breadcrumbs`, `DRED Page Fault VA`, `Last Stage`, `Last PSO`, and `MeshEmulDraws`).
   - Run isolation pass A (disable advanced features): add `VICTORY_DISABLE_GPU_ADVANCED_FEATURES=1`.
   - Run isolation pass B (verify whether crash is inside emulated mesh vs other passes): add `VICTORY_MESH_EMUL=off`.
   - Share `victory-gpu-diag.log` to pinpoint the exact failing command/shader on real Intel Xe-LP silicon.
