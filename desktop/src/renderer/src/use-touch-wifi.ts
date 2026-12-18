import { useEffect, useState } from "react"
import type { LanDevice, UsbDevice, WifiProvisioning } from "../../shared/contracts"
import { isWifiTarget, visibleTouches } from "./wifi-provisioning"

type Network = { ssid: string; rssi: number; secure: boolean }

function wifiError(error: unknown, fallback: string) {
  if (!(error instanceof Error)) return fallback
  return error.message.replace(/^Error invoking remote method 'device:(?:scan|configure)-wifi': Error: /, "")
}

export function useTouchWifi(usb: UsbDevice | undefined, devices: LanDevice[], updateDevices: (devices: LanDevice[]) => void) {
  const [networks, setNetworks] = useState<Network[]>([])
  const [ssid, setSsid] = useState("")
  const [password, setPassword] = useState("")
  const [operation, setOperation] = useState<"scan" | "save" | null>(null)
  const [notice, setNotice] = useState("")
  const [target, setTarget] = useState<WifiProvisioning | null>(null)
  const [searching, setSearching] = useState(false)
  const visible = visibleTouches(devices, target)
  const online = target && visible.find(device => isWifiTarget(device, target))
  const secure = networks.find(network => network.ssid === ssid)?.secure

  useEffect(() => {
    setPassword("")
    setNetworks([])
    setSsid("")
    setNotice("")
    // The USB port may disappear during reboot. Keep watching the saved target.
  }, [usb?.path, usb?.serialNumber])

  useEffect(() => {
    if (!target || !searching) return
    if (online || (!target.deviceId && !target.address)) {
      setSearching(false)
      return
    }
    let cancelled = false
    let timer: number
    let attempts = 0
    const probe = async () => {
      try {
        const found = await window.azoria.device.discoverLan()
        if (cancelled) return
        updateDevices(found)
      } catch {
        // A discovery failure cannot undo a successful USB save.
      }
      if (cancelled) return
      if (++attempts < 4) timer = window.setTimeout(probe, 2000)
      else setSearching(false)
    }
    timer = window.setTimeout(probe, 2000)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [target, searching, online, updateDevices])

  function resetConfirmation() {
    setTarget(null)
    setSearching(false)
    setNotice("")
  }

  function changeSsid(value: string) {
    if (value === ssid) return
    resetConfirmation()
    setSsid(value)
    setPassword("")
  }

  async function scan() {
    if (!usb || operation) return
    resetConfirmation()
    setOperation("scan")
    setNotice("正在扫描 2.4 GHz 网络，小屏会暂时断开 Wi‑Fi。")
    try {
      const found = await window.azoria.device.scanWifi(usb.path, usb.serialNumber)
      setNetworks(found)
      if (found.find(network => network.ssid === ssid)?.secure === false) setPassword("")
      setNotice(found.length ? `已发现 ${found.length} 个网络。也可以手动输入名称。` : "未发现网络，请手动输入名称或检查 2.4 GHz 信号。")
    } catch (error) {
      setNotice(wifiError(error, "Wi‑Fi 扫描失败"))
    } finally {
      setOperation(null)
    }
  }

  const canSave = !!usb && !!ssid && !operation && !searching && (!secure || !!password)
  async function save() {
    if (!usb || !canSave) return
    resetConfirmation()
    setOperation("save")
    setNotice("小屏正在连接 Wi‑Fi，请保持 USB 连接。")
    try {
      const saved = await window.azoria.device.configureWifi(usb.path, ssid, secure === false ? "" : password, usb.serialNumber)
      setPassword("")
      setTarget(saved)
      setSearching(true)
    } catch (error) {
      setNotice(wifiError(error, "Wi‑Fi 配置失败"))
    } finally {
      setOperation(null)
    }
  }

  // Normal LAN polling continues after active discovery ends, including late registration.
  let message = notice
  if (target) {
    if (online) message = `Wi‑Fi 配置已保存，${online.name} 已上线。`
    else if (!target.address && !target.deviceId) message = "Wi‑Fi 配置已保存，无法自动核对这台小屏，请在小屏上确认连接。"
    else if (searching) message = "Wi‑Fi 配置已保存，正在等待这台 Touch 重启并上线。"
    else message = "Wi‑Fi 配置已保存，尚未发现这台 Touch。请检查电脑和小屏是否在同一局域网，设备上线后会自动更新。"
  }

  return {
    networks, ssid, changeSsid, password, secure, canSave, scan, save, operation, searching, message,
    devices: visible, resetConfirmation,
    changePassword(value: string) { resetConfirmation(); setPassword(value) },
  }
}
