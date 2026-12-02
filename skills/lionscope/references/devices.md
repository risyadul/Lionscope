# Devices: emulators, Wi-Fi connections, mirroring and location

Connecting, pairing, booting and moving the device need the device-control permission (check `status`).

## Emulators

`status` lists the AVDs (`emulators`) with their state, serial and renderer. `boot_emulator --avd-name <avd>`
starts one headless with the host GPU (`--mode cold` skips the Quick Boot snapshot); wait for it with `status`
before using it. `shutdown_emulator --avd-name <avd>` stops it: shut down only an emulator this server booted, or
pass `--confirm true` only with the user's OK. If a boot hangs or the emulator exits on its own, read
the emulator log path the server prints and tell the user; do not keep retrying.

## Physical devices over Wi-Fi

- **USB phone → Wi-Fi**: `enable_wireless_adb --serial <usb serial>` runs `adb tcpip` (port 5555 by default),
  reads the phone's Wi-Fi address and connects to it, so the cable can be unplugged. The adb port stays open on
  that network until the phone reboots: ask the user first.
- **Android 11+ without a cable**: the user opens Developer options → Wireless debugging → Pair device with
  pairing code. `pair_device --address <pairing ip:port> --code <6 digits>` pairs, then connects on the separate
  connect port (pass `--connect-address <ip:port>` from the Wireless debugging screen, or Lionscope looks it up
  over mDNS). The code is never logged or echoed; do not repeat it in your answer.
- **Already paired**: `connect_device --address <ip:port>` (or an mDNS serial).
- **Done**: `disconnect_device --serial <ip:port>` ends any profiling session on that device first.

Only private IPv4 ranges (10/8, 172.16/12, 192.168/16), link-local, IPv6 ULA, Tailscale (100.64/10) and mDNS
serials are accepted. A phone can show up twice (its `ip:port` and an `adb-…._adb-tls-connect._tcp` mDNS serial):
both are the same device, so aim at one serial.

## Mirroring

The dashboard's Device column mirrors the screen: an emulator over its gRPC endpoint, a physical device with
scrcpy (H.264, decoded in the browser). `pinch` needs that mirror open. For a physical device the toolbar's stream
quality preset trades smoothness for bandwidth: **Standard** (60 fps, scrcpy's default bitrate), **Wi-Fi**
(30 fps, 2 Mbps) and **Low** (15 fps, 1 Mbps). If the user says a Wi-Fi mirror lags, suggest **Wi-Fi** or **Low**,
check that the phone and computer are on the same local network (an address in 100.64/10 goes through Tailscale,
possibly over mobile data), and compare over USB: a weak or crowded network can carry less than 1 Mbps.

## Location

To test location-based behaviour, `set_location --latitude -6.1754 --longitude 106.8272` moves the device (an
emulator's GPS; on a physical Android 12+ device, mock location providers that apps can detect as mock), and
`get_location` shows what is set. Its `warning` says when apps won't see it (location switched off). Tell the
user, and `clear_location` when you are done.
