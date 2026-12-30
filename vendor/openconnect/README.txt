OpenConnect v9.21 (MinGW64-GnuTLS, official Windows build) - bundled for dsh-api-rules
==============================================================================
Source: https://gitlab.com/openconnect/openconnect releases (v9.21)
Installer: openconnect-installer-MinGW64-GnuTLS-v9.21.exe (extracted, no installer runtime)

Files:
  openconnect.exe, list-system-keys.exe, vpnc-script-win.js,
  wintun.dll, and all runtime DLLs from the official package.

Notes:
  - wintun.dll (Wintun Driver 0.14.1) embeds wintun.sys and installs the
    driver automatically on the first WintunCreateAdapter call, which runs
    elevated inside openconnect (UAC). No separate driver package needed.
  - License: OpenConnect is LGPL-2.1+ (see COPYING.LGPL);
    vpnc-script-win.js is GPL-2.0+ (see COPYING.vpnc-script).
  - The plugin does NOT install this to Program Files; it runs directly from
    vendor/openconnect/. The system-wide install (if any) is only a fallback.
