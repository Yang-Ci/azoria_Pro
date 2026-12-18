import type { LanDevice, UsbDevice, WifiProvisioning } from "../../shared/contracts"

export function verifiedTouch(devices: UsbDevice[], preferred: string) {
  return devices.find(device => device.verified && device.path === preferred)
    ?? devices.find(device => device.verified)
}

export function isWifiTarget(device: LanDevice, target: WifiProvisioning): boolean {
  return target.deviceId
    ? device.id.toUpperCase() === target.deviceId
    : Boolean(target.address && device.address === target.address)
}

export function visibleTouches(devices: LanDevice[], target: WifiProvisioning | null) {
  if (!target) return devices
  // The firmware flushes the USB acknowledgement, then waits 250 ms before reboot.
  // Ignore both the old LAN lease and packets from that pre-reboot interval.
  return devices.filter(device => !isWifiTarget(device, target) || (device.seenAt ?? 0) > target.savedAt + 250)
}
