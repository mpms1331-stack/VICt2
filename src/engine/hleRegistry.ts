export interface HleModuleDef {
  name: string;
  dlls: string[];
  exports: string[];
  notes?: string;
}

export const HLE_MODULES: HleModuleDef[] = [
  {
    name: 'kernel',
    dlls: [
      'kernel32.dll',
      'kernelbase.dll',
      'api-ms-win-core-libraryloader-*',
      'api-ms-win-core-processthreads-*',
      'api-ms-win-core-debug-*',
      'api-ms-win-core-errorhandling-*',
      'api-ms-win-crt-runtime-*',
    ],
    exports: [
      '__p___argc',
      '__p___argv',
      'GetModuleHandleW',
      'GetModuleHandleA',
      'GetModuleFileNameW',
      'GetModuleFileNameA',
      'LoadLibraryExA',
      'LoadLibraryExW',
      'LoadLibraryA',
      'LoadLibraryW',
      'GetProcAddress',
      'FreeLibrary',
      'DisableThreadLibraryCalls',
      'OutputDebugStringA',
      'OutputDebugStringW',
      'exit',
      'abort',
      'terminate',
      '_invalid_parameter_noinfo_noreturn',
      'TerminateProcess',
      'SetUnhandledExceptionFilter',
      'SetThreadPriority',
    ],
  },
  {
    name: 'xgameruntime',
    dlls: ['xgameruntime.dll'],
    exports: [
      'XGameRuntimeInitialize',
      'XGameRuntimeUninitialize',
      'InitializeApiImpl',
      'InitializeApiImplEx',
      'InitializeApiImplEx2',
      'UninitializeApiImpl',
      'QueryApiImpl',
      'XErrorReport',
    ],
    notes: 'Also dispatches QueryApiImpl across xasync, xuser, xsystem, xgame, storage, xnetworking, xpackage, display, xgamesave, xstore, xgameui, speech.',
  },
  {
    name: 'gameinput',
    dlls: ['gameinput.dll'],
    exports: ['#1', 'GameInputCreate'],
  },
  {
    name: 'd3d12x',
    dlls: ['d3d12_xs.dll'],
    exports: [
      'D3D12ConfigureVirtualMemoryX',
      'D3D12XboxCreateDevice',
      'D3D12SerializeRootSignature',
      'D3D12SerializeVersionedRootSignature',
      'D3D12CreateRootSignatureDeserializer',
      'IID_ID3D12Device',
    ],
  },
  {
    name: 'audio',
    dlls: ['acphal.dll'],
    exports: [
      'AcpHalAllocateShapeContexts',
      'AcpHalReleaseShapeContexts',
      'AcpHalCreate',
      'ApuAlloc',
      'ApuCreateHeap',
      'ApuFree',
      'ApuIsVirtualAddressValid',
      'ApuMapApuAddress',
      'ApuMapVirtualAddress',
    ],
  },
  {
    name: 'apu',
    dlls: ['xapu.dll'],
    exports: [
      'XApuConnect',
      'XApuDisconnect',
      'XApuEnqueueCommand',
      'XApuDequeueResult',
      'XApuGetResultCount',
    ],
  },
  {
    name: 'dsp',
    dlls: ['chad.dll'],
    exports: [
      'XDspConnectWithMaximumStreamLimit',
      'XDspDisconnect',
      'XDspActivate',
      'XDspDeactivate',
      'XDspSubmitCommand',
    ],
  },
  {
    name: 'xg',
    dlls: ['xg_xs.dll'],
    exports: ['XGCreateTextureComputer', 'XGSuggestSwizzleMode'],
  },
  {
    name: 'media',
    dlls: ['mfplat.dll'],
    exports: ['MFCreateSourceResolver'],
  },
  {
    name: 'dstorage',
    dlls: ['xcrdapi.dll'],
    exports: ['DStorageGetFactory'],
  },
  {
    name: 'files',
    dlls: [
      'kernel32.dll',
      'kernelbase.dll',
      'api-ms-win-core-file-*',
      'api-ms-win-core-processenvironment-*',
      'ucrtbase.dll',
      'api-ms-win-crt-stdio-*',
      'api-ms-win-crt-filesystem-*',
      'api-ms-win-crt-time-*',
      'msvcp140.dll',
    ],
    exports: [
      'ReadFile',
      'fread',
      'CreateFileW',
      'CreateFileA',
      'CreateFile2',
      'DeleteFileA',
      'DeleteFileW',
      'RemoveDirectoryW',
      'SetFileAttributesW',
      'GetFileAttributesA',
      'CreateDirectoryW',
      'GetFileAttributesW',
      'GetFileAttributesExW',
      'GetDiskFreeSpaceExW',
      'GetDiskFreeSpaceW',
      'FindFirstFileW',
      'FindFirstFileExW',
      'MoveFileExW',
      'SetCurrentDirectoryA',
      '_wfopen',
      '_wfopen_s',
      '_wfsopen',
      'fopen',
      'fopen_s',
      '_open',
      '_wopen',
      '_wstat64',
      '_stat64i32',
      'remove',
      '_wchmod',
      '_wutime64',
    ],
  },
  {
    name: 'lifecycle',
    dlls: ['api-ms-win-core-psm-appnotify-*', 'ext-ms-win-rtcore-ntuser-window-*'],
    exports: [
      'RegisterAppStateChangeNotification',
      'UnregisterAppStateChangeNotification',
      'RegisterAppConstrainedChangeNotification',
      'UnregisterAppConstrainedChangeNotification',
      'CreateWindowExW',
      'CreateWindowExA',
    ],
  },
  {
    name: 'net',
    dlls: ['ws2_32.dll', 'winhttp.dll'],
    exports: [
      'connect',
      'WSAConnect',
      'WSAConnectByNameA',
      'WSAConnectByNameW',
      'WSAConnectByList',
      'WSAJoinLeaf',
      'WSAIoctl',
      'sendto',
      'WSASendTo',
      'WSASendMsg',
      'bind',
      'getaddrinfo',
      'GetAddrInfoW',
      'GetAddrInfoExA',
      'GetAddrInfoExW',
      'gethostbyname',
      'WSAAsyncGetHostByName',
      'WSALookupServiceBeginA',
      'WSALookupServiceBeginW',
      'gethostbyaddr',
      'WSAAsyncGetHostByAddr',
      'getnameinfo',
      'GetNameInfoW',
      'WinHttpConnect',
      'WinHttpOpen',
      'WinHttpSetOption',
      'WinHttpDetectAutoProxyConfigUrl',
      'WinHttpGetProxyForUrl',
      'WinHttpGetProxyForUrlEx',
      'WinHttpGetProxyForUrlEx2',
      'WinHttpGetProxySettingsEx',
    ],
  },
  {
    name: 'rpcrt4',
    dlls: ['rpcrt4.dll'],
    exports: [
      'UuidCreate',
      'UuidCreateSequential',
      'UuidFromStringA',
      'UuidFromStringW',
      'UuidToStringA',
      'UuidToStringW',
      'RpcStringFreeA',
      'RpcStringFreeW',
    ],
  },
  {
    name: 'xmem',
    dlls: ['xmem.dll', 'kernel32.dll', 'kernelbase.dll', 'api-ms-win-core-memory-*'],
    exports: [
      'XMemAlloc',
      'XMemFree',
      'XMemAllocDefault',
      'XMemFreeDefault',
      'XMemIsToolsMemAvailable',
      'XMemAllocatePhysicalPages',
      'XMemFreePhysicalPages',
      'XMemMapPhysicalPages',
      'XMemMapPhysicalPagesScatter',
      'XMemVirtualAlloc',
      'XMemVirtualQuery',
      'XMemGetWorkingSetStatistics',
      'XMemTransferMemory',
    ],
  },
  {
    name: 'xsystem',
    dlls: ['advapi32.dll', 'api-ms-win-core-registry-*'],
    exports: ['RegOpenKeyW', 'RegOpenKeyExW', 'RegQueryValueExW', 'RegCloseKey'],
  },
];

export const DEFAULT_HOST_ALLOW_PATTERNS: string[] = [
  'api-ms-win-core-*',
  'api-ms-win-eventing-*',
  'api-ms-win-security-*',
  'api-ms-win-crt-*',
  'kernel32.dll',
  'kernelbase.dll',
  'ntdll.dll',
  'ucrtbase.dll',
  'vcruntime140*',
  'msvcp140*',
  'ws2_32.dll',
  'bcrypt.dll',
  'crypt32.dll',
  'ncrypt.dll',
  'winhttp.dll',
  'sspicli.dll',
  'cabinet.dll',
  'avrt.dll',
  'ext-ms-win-rtcore-ntuser-*',
  'api-ms-win-shcore-*',
  'msvcp_win.dll',
  'ole32.dll',
  'advapi32.dll',
  'iphlpapi.dll',
  'dbghelp.dll',
  'xaudio2_9.dll',
  'mfplat.dll',
  'mfreadwrite.dll',
];

export function matchesPattern(dll: string, pattern: string): boolean {
  const lower = dll.toLowerCase();
  const pat = pattern.toLowerCase();
  if (pat.endsWith('*')) {
    return lower.startsWith(pat.slice(0, -1));
  }
  return lower === pat;
}

export type Provenance = 'hle' | 'host' | 'missing';

export function classifyImport(
  dll: string,
  symbol: string,
  strict: boolean
): { provenance: Provenance; moduleName?: string } {
  for (const mod of HLE_MODULES) {
    if (mod.dlls.some((p) => matchesPattern(dll, p))) {
      if (mod.exports.includes(symbol)) {
        return { provenance: 'hle', moduleName: mod.name };
      }
    }
  }
  if (!strict && DEFAULT_HOST_ALLOW_PATTERNS.some((p) => matchesPattern(dll, p))) {
    return { provenance: 'host' };
  }
  return { provenance: 'missing' };
}
