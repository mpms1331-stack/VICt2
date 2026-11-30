//! Unified host GPU capability detection and automatic fallback routing.
//!
//! Queries D3D12 feature support once at device creation (`ARCHITECTURE1`,
//! `OPTIONS`, `OPTIONS1`, `OPTIONS2`, `OPTIONS3`, `OPTIONS7`, `OPTIONS9`,
//! `OPTIONS11`, `OPTIONS12`, `OPTIONS16`, `OPTIONS19`, `SHADER_MODEL`) along
//! with DXGI adapter metadata and physical RAM size.
//!
//! All compatibility decisions (Mesh-to-Compute emulation, UMA memory budget,
//! descriptor heap capping, FP64/Int64 shader fallbacks, and wave-size
//! relaxation) derive from real detected capabilities rather than hardcoded
//! GPU assumptions, and remain reversible via `VICTORY_*` environment switches.

use victory_shader::caps::{HardwareShaderCaps, Override, TargetCaps};

/// PCI vendor IDs used solely for safe driver-quirk heuristics (e.g. IGC
/// concurrency / descriptor heap sizing), never for faking missing features.
pub const VENDOR_INTEL: u32 = 0x8086;
pub const VENDOR_NVIDIA: u32 = 0x10DE;
pub const VENDOR_AMD: u32 = 0x1002;

/// How console mesh shaders (`ms_6_6`) execute on this host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MeshMode {
    /// Hardware D3D12 mesh shaders (`MeshShaderTier >= 1` and SM >= 6.6).
    Native,
    /// Compute-shader emulation -> ring buffers -> synthetic VS puller (+ PS PSG1).
    ComputeEmulated,
    /// Explicitly disabled (`VICTORY_MESH_EMUL=off` on a GPU without mesh shaders).
    Disabled,
}

/// Host memory architecture profile derived from `D3D12_FEATURE_ARCHITECTURE1`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemoryProfile {
    /// Discrete GPU with dedicated VRAM over PCIe.
    Discrete,
    /// Cache-coherent UMA (e.g. Intel Iris Xe / Gen12.2): CPU and GPU share LLC/DRAM.
    UmaCacheCoherent,
    /// Non-cache-coherent UMA (shared DRAM, explicit write-combine / flush semantics).
    UmaNonCoherent,
}

/// Raw D3D12 + DXGI + OS measurements collected at device creation.
/// Kept platform-independent so capability selection can be exhaustively unit-tested.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawGpuCaps {
    pub adapter_name: String,
    pub vendor_id: u32,
    pub device_id: u32,
    pub driver_version: i64,
    pub dedicated_vram_bytes: u64,
    pub shared_sys_mem_bytes: u64,
    pub total_physical_ram_bytes: u64,
    pub uma: bool,
    pub cache_coherent_uma: bool,
    pub tile_based_renderer: bool,
    /// `D3D12_MESH_SHADER_TIER` raw value (`0` = not supported, `10` = tier 1).
    pub mesh_shader_tier: i32,
    /// Highest shader model encoded as `0xMJ` (e.g. `0x66` for SM 6.6).
    pub shader_model: u32,
    /// `D3D12_RESOURCE_BINDING_TIER` raw value (1, 2, or 3).
    pub resource_binding_tier: i32,
    pub double_precision_float_ops: bool,
    pub rovs_supported: bool,
    pub typed_uav_load_additional: bool,
    pub wave_ops: bool,
    pub wave_lane_count_min: u32,
    pub wave_lane_count_max: u32,
    pub int64_shader_ops: bool,
    pub depth_bounds_test: bool,
    pub barycentrics: bool,
    pub copy_queue_timestamps: bool,
    pub atomic_int64_typed: bool,
    pub atomic_int64_group: bool,
    pub atomic_int64_heap: bool,
    pub enhanced_barriers: bool,
    pub gpu_upload_heap: bool,
    pub aniso_filter_with_point_mip: bool,
}

/// Resolved capability profile for the active host D3D12 device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GpuCaps {
    pub raw: RawGpuCaps,
    pub mesh_mode: MeshMode,
    pub memory_profile: MemoryProfile,
    /// True on UMA systems with <= 18 GiB total physical RAM (e.g. 16 GB laptop).
    pub constrained_uma: bool,
    /// True when UMA optimizations (`UmaBudget`, single-copy buffers, reduced heap cap) are active.
    pub uma_optimizations: bool,
    /// Optional cap for shader-visible CBV/SRV/UAV descriptor heap probe to prevent
    /// multi-hundred-MB shared RAM waste on Tier 3 UMA GPUs.
    pub recommended_view_cap: Option<u32>,
    /// Derived shader translator capabilities passed to `victory-shader`.
    pub shader: TargetCaps,
    /// Stable 64-bit hash of `(vendor_id, device_id, driver_version, shader.cache_bits())`
    /// used to isolate `ID3D12PipelineLibrary` and hardware-scoped caches.
    pub profile_hash: u64,
}

impl GpuCaps {
    /// Resolves capabilities from [`RawGpuCaps`] using process `VICTORY_*` overrides.
    pub fn from_raw(raw: RawGpuCaps) -> Self {
        Self::from_raw_with_overrides(
            raw,
            Override::from_env("VICTORY_MESH_EMUL"),
            Override::from_env("VICTORY_FP64_EMUL"),
            Override::from_env("VICTORY_ATOMIC64_EMUL"),
            Override::from_env("VICTORY_WAVE_RELAX"),
            Override::from_env("VICTORY_UMA_MODE"),
            parse_u32_env("VICTORY_VIEW_CAP"),
        )
    }

    /// Pure deterministic resolver for unit tests.
    pub fn from_raw_with_overrides(
        raw: RawGpuCaps,
        mesh_emul_ov: Override,
        fp64_emul_ov: Override,
        atomic64_emul_ov: Override,
        wave_relax_ov: Override,
        uma_mode_ov: Override,
        view_cap_ov: Option<u32>,
    ) -> Self {
        let native_mesh = raw.mesh_shader_tier > 0 && raw.shader_model >= 0x66;
        let mesh_mode = match mesh_emul_ov {
            Override::ForceOn => MeshMode::ComputeEmulated,
            Override::ForceOff => {
                if native_mesh {
                    MeshMode::Native
                } else {
                    MeshMode::Disabled
                }
            }
            Override::Auto => {
                if native_mesh {
                    MeshMode::Native
                } else if raw.shader_model >= 0x66 {
                    MeshMode::ComputeEmulated
                } else {
                    MeshMode::Disabled
                }
            }
        };

        let memory_profile = if !raw.uma {
            MemoryProfile::Discrete
        } else if raw.cache_coherent_uma {
            MemoryProfile::UmaCacheCoherent
        } else {
            MemoryProfile::UmaNonCoherent
        };

        const GIB_18: u64 = 18 * 1024 * 1024 * 1024;
        let constrained_uma =
            raw.uma && raw.total_physical_ram_bytes > 0 && raw.total_physical_ram_bytes <= GIB_18;
        let uma_optimizations = uma_mode_ov.resolve(raw.uma);

        let recommended_view_cap = if let Some(explicit) = view_cap_ov {
            (explicit > 0).then_some(explicit.clamp(65_536, 1 << 22))
        } else if uma_optimizations || raw.vendor_id == VENDOR_INTEL {
            // 1,000,000 views (matches NVIDIA PORTABLE_VIEWS) avoids allocating
            // 4,194,304 descriptors (2 * RAW_TWINS, ~256+ MB of shared RAM) while
            // keeping full headroom for ~720k title views + 262k dynamic slots.
            Some(1_000_000)
        } else {
            None
        };

        let shader = TargetCaps::from_hardware_with_overrides(
            HardwareShaderCaps {
                native_mesh_shaders: native_mesh,
                native_fp64: raw.double_precision_float_ops,
                atomic_int64_typed: raw.atomic_int64_typed,
                atomic_int64_heap: raw.atomic_int64_heap,
                atomic_int64_group: raw.atomic_int64_group,
                barycentrics: raw.barycentrics,
                wave_lane_min: raw.wave_lane_count_min,
                wave_lane_max: raw.wave_lane_count_max,
                shader_model: raw.shader_model,
            },
            match mesh_mode {
                MeshMode::ComputeEmulated => Override::ForceOn,
                MeshMode::Native | MeshMode::Disabled => Override::ForceOff,
            },
            fp64_emul_ov,
            atomic64_emul_ov,
            wave_relax_ov,
        );

        let mut hasher = blake3::Hasher::new();
        hasher.update(&raw.vendor_id.to_le_bytes());
        hasher.update(&raw.device_id.to_le_bytes());
        hasher.update(&raw.driver_version.to_le_bytes());
        hasher.update(&shader.cache_bits().to_le_bytes());
        hasher.update(&[mesh_mode as u8, memory_profile as u8]);
        let digest = hasher.finalize();
        let profile_hash = u64::from_le_bytes(digest.as_bytes()[..8].try_into().unwrap());

        Self {
            raw,
            mesh_mode,
            memory_profile,
            constrained_uma,
            uma_optimizations,
            recommended_view_cap,
            shader,
            profile_hash,
        }
    }

    pub fn is_intel(&self) -> bool {
        self.raw.vendor_id == VENDOR_INTEL
    }

    pub fn is_amd(&self) -> bool {
        self.raw.vendor_id == VENDOR_AMD
    }

    pub fn is_nvidia(&self) -> bool {
        self.raw.vendor_id == VENDOR_NVIDIA
    }

    pub fn is_uma(&self) -> bool {
        self.raw.uma
    }

    pub fn is_cache_coherent_uma(&self) -> bool {
        self.memory_profile == MemoryProfile::UmaCacheCoherent
    }

    pub fn native_mesh_shaders(&self) -> bool {
        self.mesh_mode == MeshMode::Native
    }

    pub fn emulate_mesh_shaders(&self) -> bool {
        self.mesh_mode == MeshMode::ComputeEmulated
    }

    /// True when console mesh shaders can run either natively or via compute emulation.
    pub fn mesh_supported(&self) -> bool {
        matches!(self.mesh_mode, MeshMode::Native | MeshMode::ComputeEmulated)
    }

    /// Logs a concise diagnostic report of detected capabilities and selected paths.
    pub fn log_summary(&self) {
        tracing::info!(
            adapter = %self.raw.adapter_name,
            vendor = format_args!("{:#06x}", self.raw.vendor_id),
            device = format_args!("{:#06x}", self.raw.device_id),
            driver = self.raw.driver_version,
            vram_mb = self.raw.dedicated_vram_bytes >> 20,
            shared_mb = self.raw.shared_sys_mem_bytes >> 20,
            ram_mb = self.raw.total_physical_ram_bytes >> 20,
            uma = self.raw.uma,
            cache_coherent_uma = self.raw.cache_coherent_uma,
            tbr = self.raw.tile_based_renderer,
            memory_profile = ?self.memory_profile,
            uma_optimizations = self.uma_optimizations,
            constrained_uma = self.constrained_uma,
            "host GPU architecture profile"
        );
        tracing::info!(
            shader_model = format_args!("{:#x}", self.raw.shader_model),
            mesh_tier = self.raw.mesh_shader_tier,
            mesh_mode = ?self.mesh_mode,
            binding_tier = self.raw.resource_binding_tier,
            wave_min = self.raw.wave_lane_count_min,
            wave_max = self.raw.wave_lane_count_max,
            wave_relax = self.shader.relax_wave_size,
            fp64_native = self.raw.double_precision_float_ops,
            fp64_emul = self.shader.emulate_fp64,
            atomic64_typed = self.raw.atomic_int64_typed,
            atomic64_heap = self.raw.atomic_int64_heap,
            atomic64_emul = self.shader.emulate_atomic64,
            barycentrics = self.raw.barycentrics,
            depth_bounds = self.raw.depth_bounds_test,
            gpu_upload_heap = self.raw.gpu_upload_heap,
            view_cap = ?self.recommended_view_cap,
            profile_hash = format_args!("{:#018x}", self.profile_hash),
            "host GPU feature matrix and fallbacks"
        );
    }
}

fn parse_u32_env(name: &str) -> Option<u32> {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse::<u32>().ok())
}

#[cfg(windows)]
pub(crate) fn query_device_caps(
    device: &windows::Win32::Graphics::Direct3D12::ID3D12Device,
    adapter: Option<&windows::Win32::Graphics::Dxgi::IDXGIAdapter3>,
    driver_version: i64,
) -> GpuCaps {
    use windows::Win32::Graphics::Direct3D12::*;

    // SAFETY: each CheckFeatureSupport call writes its matching D3D12_FEATURE_DATA_* struct.
    unsafe {
        let mut arch = D3D12_FEATURE_DATA_ARCHITECTURE1::default();
        let arch_ok = device
            .CheckFeatureSupport(
                D3D12_FEATURE_ARCHITECTURE1,
                (&raw mut arch).cast(),
                size_of_val(&arch) as u32,
            )
            .is_ok();

        let mut o0 = D3D12_FEATURE_DATA_D3D12_OPTIONS::default();
        let o0_ok = device
            .CheckFeatureSupport(
                D3D12_FEATURE_D3D12_OPTIONS,
                (&raw mut o0).cast(),
                size_of_val(&o0) as u32,
            )
            .is_ok();

        let mut o1 = D3D12_FEATURE_DATA_D3D12_OPTIONS1::default();
        let o1_ok = device
            .CheckFeatureSupport(
                D3D12_FEATURE_D3D12_OPTIONS1,
                (&raw mut o1).cast(),
                size_of_val(&o1) as u32,
            )
            .is_ok();

        let mut o2 = D3D12_FEATURE_DATA_D3D12_OPTIONS2::default();
        let o2_ok = device
            .CheckFeatureSupport(
                D3D12_FEATURE_D3D12_OPTIONS2,
                (&raw mut o2).cast(),
                size_of_val(&o2) as u32,
            )
            .is_ok();

        let mut o3 = D3D12_FEATURE_DATA_D3D12_OPTIONS3::default();
        let o3_ok = device
            .CheckFeatureSupport(
                D3D12_FEATURE_D3D12_OPTIONS3,
                (&raw mut o3).cast(),
                size_of_val(&o3) as u32,
            )
            .is_ok();

        let mut o7 = D3D12_FEATURE_DATA_D3D12_OPTIONS7::default();
        let o7_ok = device
            .CheckFeatureSupport(
                D3D12_FEATURE_D3D12_OPTIONS7,
                (&raw mut o7).cast(),
                size_of_val(&o7) as u32,
            )
            .is_ok();

        let mut o9 = D3D12_FEATURE_DATA_D3D12_OPTIONS9::default();
        let o9_ok = device
            .CheckFeatureSupport(
                D3D12_FEATURE_D3D12_OPTIONS9,
                (&raw mut o9).cast(),
                size_of_val(&o9) as u32,
            )
            .is_ok();

        let mut o11 = D3D12_FEATURE_DATA_D3D12_OPTIONS11::default();
        let o11_ok = device
            .CheckFeatureSupport(
                D3D12_FEATURE_D3D12_OPTIONS11,
                (&raw mut o11).cast(),
                size_of_val(&o11) as u32,
            )
            .is_ok();

        let mut o12 = D3D12_FEATURE_DATA_D3D12_OPTIONS12::default();
        let o12_ok = device
            .CheckFeatureSupport(
                D3D12_FEATURE_D3D12_OPTIONS12,
                (&raw mut o12).cast(),
                size_of_val(&o12) as u32,
            )
            .is_ok();

        let mut o16 = D3D12_FEATURE_DATA_D3D12_OPTIONS16::default();
        let o16_ok = device
            .CheckFeatureSupport(
                D3D12_FEATURE_D3D12_OPTIONS16,
                (&raw mut o16).cast(),
                size_of_val(&o16) as u32,
            )
            .is_ok();

        let mut o19 = D3D12_FEATURE_DATA_D3D12_OPTIONS19::default();
        let o19_ok = device
            .CheckFeatureSupport(
                D3D12_FEATURE_D3D12_OPTIONS19,
                (&raw mut o19).cast(),
                size_of_val(&o19) as u32,
            )
            .is_ok();

        let mut sm = D3D12_FEATURE_DATA_SHADER_MODEL {
            HighestShaderModel: D3D_SHADER_MODEL_6_6,
        };
        let sm_ok = device
            .CheckFeatureSupport(
                D3D12_FEATURE_SHADER_MODEL,
                (&raw mut sm).cast(),
                size_of_val(&sm) as u32,
            )
            .is_ok();

        let (adapter_name, vendor_id, device_id, dedicated_vram_bytes, shared_sys_mem_bytes) =
            match adapter.and_then(|a| a.GetDesc1().ok()) {
                Some(desc) => {
                    let end = desc
                        .Description
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(desc.Description.len());
                    let name = String::from_utf16_lossy(&desc.Description[..end]);
                    (
                        name,
                        desc.VendorId,
                        desc.DeviceId,
                        desc.DedicatedVideoMemory as u64,
                        desc.SharedSystemMemory as u64,
                    )
                }
                None => (String::from("unknown"), 0, 0, 0, 0),
            };

        let total_physical_ram_bytes = query_total_physical_ram();

        let raw = RawGpuCaps {
            adapter_name,
            vendor_id,
            device_id,
            driver_version,
            dedicated_vram_bytes,
            shared_sys_mem_bytes,
            total_physical_ram_bytes,
            uma: arch_ok && arch.UMA.as_bool(),
            cache_coherent_uma: arch_ok && arch.CacheCoherentUMA.as_bool(),
            tile_based_renderer: arch_ok && arch.TileBasedRenderer.as_bool(),
            mesh_shader_tier: if o7_ok { o7.MeshShaderTier.0 } else { 0 },
            shader_model: if sm_ok { sm.HighestShaderModel.0 as u32 } else { 0 },
            resource_binding_tier: if o0_ok { o0.ResourceBindingTier.0 } else { 1 },
            double_precision_float_ops: o0_ok && o0.DoublePrecisionFloatShaderOps.as_bool(),
            rovs_supported: o0_ok && o0.ROVsSupported.as_bool(),
            typed_uav_load_additional: o0_ok && o0.TypedUAVLoadAdditionalFormats.as_bool(),
            wave_ops: o1_ok && o1.WaveOps.as_bool(),
            wave_lane_count_min: if o1_ok { o1.WaveLaneCountMin } else { 0 },
            wave_lane_count_max: if o1_ok { o1.WaveLaneCountMax } else { 0 },
            int64_shader_ops: o1_ok && o1.Int64ShaderOps.as_bool(),
            depth_bounds_test: o2_ok && o2.DepthBoundsTestSupported.as_bool(),
            barycentrics: o3_ok && o3.BarycentricsSupported.as_bool(),
            copy_queue_timestamps: o3_ok && o3.CopyQueueTimestampQueriesSupported.as_bool(),
            atomic_int64_typed: o9_ok && o9.AtomicInt64OnTypedResourceSupported.as_bool(),
            atomic_int64_group: o9_ok && o9.AtomicInt64OnGroupSharedSupported.as_bool(),
            atomic_int64_heap: o11_ok && o11.AtomicInt64OnDescriptorHeapResourceSupported.as_bool(),
            enhanced_barriers: o12_ok && o12.EnhancedBarriersSupported.as_bool(),
            gpu_upload_heap: o16_ok && o16.GPUUploadHeapSupported.as_bool(),
            aniso_filter_with_point_mip: o19_ok && o19.AnisoFilterWithPointMipSupported.as_bool(),
        };

        let caps = GpuCaps::from_raw(raw);
        victory_shader::caps::set_target_caps(caps.shader);
        caps.log_summary();
        caps
    }
}

#[cfg(windows)]
fn query_total_physical_ram() -> u64 {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut m = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    // SAFETY: sized MEMORYSTATUSEX output struct.
    if unsafe { GlobalMemoryStatusEx(&mut m) } != 0 {
        m.ullTotalPhys
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn iris_xe_raw() -> RawGpuCaps {
        RawGpuCaps {
            adapter_name: "Intel(R) Iris(R) Xe Graphics".into(),
            vendor_id: VENDOR_INTEL,
            device_id: 0xA7A0,
            driver_version: 31_0_101_5333,
            dedicated_vram_bytes: 128 << 20,
            shared_sys_mem_bytes: 8 << 30,
            total_physical_ram_bytes: 16 << 30,
            uma: true,
            cache_coherent_uma: true,
            tile_based_renderer: false,
            mesh_shader_tier: 0,
            shader_model: 0x66,
            resource_binding_tier: 3,
            double_precision_float_ops: false,
            rovs_supported: true,
            typed_uav_load_additional: true,
            wave_ops: true,
            wave_lane_count_min: 8,
            wave_lane_count_max: 32,
            int64_shader_ops: true,
            depth_bounds_test: false,
            barycentrics: true,
            copy_queue_timestamps: true,
            atomic_int64_typed: false,
            atomic_int64_group: true,
            atomic_int64_heap: false,
            enhanced_barriers: true,
            gpu_upload_heap: false,
            aniso_filter_with_point_mip: true,
        }
    }

    fn discrete_nvidia_raw() -> RawGpuCaps {
        RawGpuCaps {
            adapter_name: "NVIDIA GeForce RTX 4070".into(),
            vendor_id: VENDOR_NVIDIA,
            device_id: 0x2786,
            driver_version: 560_00,
            dedicated_vram_bytes: 12 << 30,
            shared_sys_mem_bytes: 16 << 30,
            total_physical_ram_bytes: 32 << 30,
            uma: false,
            cache_coherent_uma: false,
            tile_based_renderer: false,
            mesh_shader_tier: 10,
            shader_model: 0x66,
            resource_binding_tier: 3,
            double_precision_float_ops: true,
            rovs_supported: true,
            typed_uav_load_additional: true,
            wave_ops: true,
            wave_lane_count_min: 32,
            wave_lane_count_max: 32,
            int64_shader_ops: true,
            depth_bounds_test: true,
            barycentrics: true,
            copy_queue_timestamps: true,
            atomic_int64_typed: true,
            atomic_int64_group: true,
            atomic_int64_heap: true,
            enhanced_barriers: true,
            gpu_upload_heap: true,
            aniso_filter_with_point_mip: true,
        }
    }

    #[test]
    fn iris_xe_selects_mesh_emulation_uma_and_fallbacks() {
        let caps = GpuCaps::from_raw_with_overrides(
            iris_xe_raw(),
            Override::Auto,
            Override::Auto,
            Override::Auto,
            Override::Auto,
            Override::Auto,
            None,
        );
        assert_eq!(caps.mesh_mode, MeshMode::ComputeEmulated);
        assert!(caps.mesh_supported());
        assert_eq!(caps.memory_profile, MemoryProfile::UmaCacheCoherent);
        assert!(caps.constrained_uma);
        assert!(caps.uma_optimizations);
        assert_eq!(caps.recommended_view_cap, Some(1_000_000));
        assert!(caps.shader.emulate_mesh);
        assert!(caps.shader.emulate_fp64);
        assert!(caps.shader.emulate_atomic64);
        assert!(caps.shader.relax_wave_size);
    }

    #[test]
    fn discrete_gpu_preserves_original_native_paths() {
        let caps = GpuCaps::from_raw_with_overrides(
            discrete_nvidia_raw(),
            Override::Auto,
            Override::Auto,
            Override::Auto,
            Override::Auto,
            Override::Auto,
            None,
        );
        assert_eq!(caps.mesh_mode, MeshMode::Native);
        assert_eq!(caps.memory_profile, MemoryProfile::Discrete);
        assert!(!caps.constrained_uma);
        assert!(!caps.uma_optimizations);
        assert_eq!(caps.recommended_view_cap, None);
        assert!(!caps.shader.emulate_mesh);
        assert!(!caps.shader.emulate_fp64);
        assert!(!caps.shader.emulate_atomic64);
        assert!(!caps.shader.relax_wave_size);
    }

    #[test]
    fn overrides_allow_ab_testing_and_reverting() {
        let forced = GpuCaps::from_raw_with_overrides(
            discrete_nvidia_raw(),
            Override::ForceOn,
            Override::ForceOn,
            Override::Auto,
            Override::Auto,
            Override::Auto,
            Some(262_144),
        );
        assert_eq!(forced.mesh_mode, MeshMode::ComputeEmulated);
        assert!(forced.shader.emulate_fp64);
        assert_eq!(forced.recommended_view_cap, Some(262_144));

        let disabled = GpuCaps::from_raw_with_overrides(
            iris_xe_raw(),
            Override::ForceOff,
            Override::ForceOff,
            Override::ForceOff,
            Override::ForceOff,
            Override::ForceOff,
            None,
        );
        assert_eq!(disabled.mesh_mode, MeshMode::Disabled);
        assert!(!disabled.uma_optimizations);
        assert!(!disabled.shader.emulate_mesh);
        assert!(!disabled.shader.emulate_fp64);
        assert!(!disabled.shader.emulate_atomic64);
    }
}
