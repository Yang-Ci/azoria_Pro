import type { ControlRequest, MonitorStatus, MusicControlRequest } from "../../shared/contracts"
import { touchUsageBlePage } from "../../shared/touch-usage"
import type { TouchUsageStatus } from "../../shared/touch-usage"
import { computerBlePage, computerTouchStatus } from "../../shared/computer"
import { touchBluetoothStatus, maxTouchBluetoothDevices } from "../../shared/touch-power"
import { touchSleepDeviceEnabled } from "../../shared/touch-sleep"
import { touchBacklightWire } from "../../shared/touch-backlight"
import { inputFailureReason } from "../../shared/input-targets"

const SERVICE = "7a6f0001-4e6d-4a9b-8f41-3c41588fee68"
const REQUEST = "7a6f0002-4e6d-4a9b-8f41-3c41588fee68"
const RESPONSE = "7a6f0003-4e6d-4a9b-8f41-3c41588fee68"
let usageBleSnapshot: { nonce: string; index: number; at: number; status: TouchUsageStatus } | undefined
let computerBleSnapshot: { nonce: string; at: number; status: ReturnType<typeof computerTouchStatus> } | undefined

type Characteristic = {
  readValue(): Promise<DataView>
  writeValueWithResponse(value: BufferSource): Promise<void>
  value?: DataView
}

type BluetoothDeviceLike = {
  name?: string
  gatt?: {
    connected?: boolean
    connect(): Promise<{ getPrimaryService(uuid: string): Promise<{ getCharacteristic(uuid: string): Promise<unknown> }> }>
    disconnect(): void
  }
  forget?: () => Promise<void>
  addEventListener(type: string, listener: () => void, options?: { once?: boolean }): void
}

function touchText(value: string): string {
  return value
    .replace(/[\u0060\u00b4\u02bc\u2018\u2019\u2032\uff07]/g, "'")
    .replace(/[\u201c\u201d]/g, "\"")
    .replace(/[\u00a0\u1680\u2000-\u200b\u202f\u205f\u3000\ufeff]/g, " ")
    .replace(/[ \t]+/g, " ")
}

async function attachDevice(
  device: BluetoothDeviceLike,
  status: () => Promise<MonitorStatus>,
  control: (request: ControlRequest, sourceNonce: string, sourceCommandId: string) => Promise<ControlRequest["value"]>,
  musicControl: (request: MusicControlRequest) => Promise<unknown>,
  onDisconnect: () => void,
): Promise<string> {
  console.info("AZORIA_BLE_CONNECT stage=gatt")
  const server = await device.gatt?.connect()
  if (!server) throw new Error("无法连接 AZORIA Touch")
  console.info("AZORIA_BLE_CONNECT stage=service")
  const service = await server.getPrimaryService(SERVICE)
  console.info("AZORIA_BLE_CONNECT stage=request-characteristic")
  const request = await service.getCharacteristic(REQUEST) as Characteristic
  console.info("AZORIA_BLE_CONNECT stage=response-characteristic")
  const response = await service.getCharacteristic(RESPONSE) as Characteristic
  const hello = "H"
  const helloSignature = await window.azoria.security.sign(hello)
  await response.writeValueWithResponse(new TextEncoder().encode(`${hello}|${helloSignature}`))
  console.info("AZORIA_BLE_CONNECT stage=authenticated")

  let lastCompletedWire = ""
  let polling = false
  let processing = false
  const processValue = async (value?: DataView) => {
    if (!value) return
    const wire = new TextDecoder().decode(value)
    if (!wire || wire === lastCompletedWire || processing) return
    processing = true
    console.info(`AZORIA_BLE_REQUEST fields=${wire.split("|").length}`)
    try {
      await handleRequest(wire, response, status, control, musicControl)
      lastCompletedWire = wire
    } catch (error) {
      console.error(`AZORIA_BLE_HANDLER_FAILED ${error instanceof Error ? error.message : "unknown"}`)
    } finally {
      processing = false
    }
  }
  const poll = window.setInterval(() => {
    if (polling || processing) return
    polling = true
    void request.readValue().then((value) => processValue(value)).catch(() => undefined).finally(() => { polling = false })
  }, 100)
  device.addEventListener("gattserverdisconnected", () => {
    window.clearInterval(poll)
    onDisconnect()
  }, { once: true })
  console.info("AZORIA_BLE_CONNECT stage=ready")
  return device.name || "AZORIA Touch"
}

export async function connectBle(
  status: () => Promise<MonitorStatus>,
  control: (request: ControlRequest, sourceNonce: string, sourceCommandId: string) => Promise<ControlRequest["value"]>,
  musicControl: (request: MusicControlRequest) => Promise<unknown>,
  onDisconnect: () => void,
): Promise<string> {
  const bluetooth = (navigator as Navigator & { bluetooth?: any }).bluetooth
  if (!bluetooth) throw new Error("当前 Electron 运行环境不支持蓝牙")
  try {
    const known = typeof bluetooth.getDevices === "function" ? await bluetooth.getDevices() as BluetoothDeviceLike[] : []
    const remembered = known.find((device) => device.name?.toLowerCase().includes("azoria"))
    if (remembered) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          console.info(`AZORIA_BLE_CONNECT stage=remembered-device attempt=${attempt + 1}`)
          return await attachDevice(remembered, status, control, musicControl, onDisconnect)
        } catch {
          remembered.gatt?.disconnect()
          await new Promise((resolve) => window.setTimeout(resolve, 350))
        }
      }
      if (remembered.gatt?.connected) {
        remembered.gatt?.disconnect()
      }
    }
    console.info("AZORIA_BLE_CONNECT stage=chooser")
    const device = await bluetooth.requestDevice({
      filters: [{ services: [SERVICE] }],
      optionalServices: [SERVICE],
    }) as BluetoothDeviceLike
    console.info("AZORIA_BLE_CONNECT stage=device-selected")
    return await attachDevice(device, status, control, musicControl, onDisconnect)
  } catch (error) {
    const name = error instanceof DOMException ? error.name : ""
    const message = error instanceof Error ? error.message : ""
    if (name === "NotFoundError" || /cancelled|canceled/i.test(message)) {
      throw new Error("未发现 AZORIA Touch")
    }
    if (name === "SecurityError" || /permission|not allowed/i.test(message)) {
      throw new Error("蓝牙权限未开启")
    }
    if (message.startsWith("无法连接 AZORIA Touch")) throw error
    throw new Error("AZORIA Touch 蓝牙连接失败")
  }
}

async function handleRequest(
  wire: string,
  response: Characteristic,
  status: () => Promise<MonitorStatus>,
  control: (request: ControlRequest, sourceNonce: string, sourceCommandId: string) => Promise<ControlRequest["value"]>,
  musicControl: (request: MusicControlRequest) => Promise<unknown>,
) {
  const fields = wire.split("|")
  if (fields.length < 5 || fields[0] !== "Q") return
  const supplied = fields.at(-1) || ""
  const unsigned = fields.slice(0, -1).join("|")
  if (await window.azoria.security.sign(unsigned) !== supplied) {
    console.warn(`AZORIA_BLE_AUTH_REJECTED id=${fields[2] || "unknown"}`)
    return
  }
  const nonce = fields[1] || ""
  const id = fields[2] || ""
  let payload = "E|protocol"
  const clean = (value: unknown, maxBytes: number) => {
    const normalized = typeof value === "string"
      ? touchText(value.replace(/[\\"|\r\n]/g, " ")).trim()
      : ""
    let result = ""
    for (const character of normalized) {
      if (new TextEncoder().encode(result + character).byteLength > maxBytes) break
      result += character
    }
    return result
  }
  try {
    if ((fields[3] === "S" || fields[3] === "S2" || fields[3] === "S3") && fields.length === 5) {
      const current = await status()
      const now = new Date()
      payload = `S|${current.brightness}|${current.volume}|${current.mute ? 1 : 0}|${current.input}|${current.available === false ? 0 : 1}|${Math.floor(now.getTime() / 1000)}|${-now.getTimezoneOffset()}|${current.wallpaperHash || ""}|${current.wallpaperSize || 0}|${current.wallpaperIdleMinutes ?? 5}|${current.touchSleepEnabled ? 1 : 0}|${current.touchSleepStartMinutes ?? 0}|${current.touchSleepEndMinutes ?? 0}|${current.touchSleepActive ? 1 : 0}|${current.touchRotationDegrees ?? 0}`
      const icons = /^[wmld-]{4}$/.test(current.touchInputIcons ?? "") ? current.touchInputIcons : undefined
      if (fields[3] === "S2" && icons) payload += `|${icons}`
      if (fields[3] === "S3") {
        const targets = /^[01az?]{5}$/.test(current.touchInputTargets ?? "") ? current.touchInputTargets : "?????"
        payload += `|${icons ?? "----"}|${targets}`
      }
    } else if (fields[3] === "B" && fields.length === 6) {
      await window.azoria.touchSleep.reportBacklight(fields[4]!)
      payload = "B|1"
    } else if (fields[3] === "V" && fields.length === 7) {
      const page = Number(fields[4])
      const index = Number(fields[5])
      if (!Number.isInteger(page) || page < 0 || page > 2 || !Number.isInteger(index) || index < 0 || index >= 20) throw new Error("unsupported")
      if (page === 0) usageBleSnapshot = { nonce, index, at: Date.now(), status: await window.azoria.usage.touch(index) }
      if (!usageBleSnapshot || usageBleSnapshot.nonce !== nonce || usageBleSnapshot.index !== index || Date.now() - usageBleSnapshot.at > 10_000) throw new Error("usage snapshot expired")
      payload = touchUsageBlePage(usageBleSnapshot.status, page)
    } else if (fields[3] === "P" && fields.length === 6) {
      const page = Number(fields[4])
      if (!Number.isInteger(page) || page < 0 || page > 2) throw new Error("unsupported")
      if (page === 0) computerBleSnapshot = { nonce, at: Date.now(), status: computerTouchStatus(await window.azoria.computer.snapshot()) }
      if (!computerBleSnapshot || computerBleSnapshot.nonce !== nonce || Date.now() - computerBleSnapshot.at > 10_000) throw new Error("computer snapshot expired")
      payload = computerBlePage(computerBleSnapshot.status, page)
    } else if (fields[3] === "W" && (fields.length === 6 || fields.length === 7)) {
      const action = fields[4]
      if (action === "status" || /^status-\d{1,3}$/.test(action || "")) {
        const index = action === "status" ? 0 : Number(action!.slice(7))
        if (index >= maxTouchBluetoothDevices) throw new Error("unsupported")
        const [power, data, sleep] = await Promise.all([window.azoria.power.externalState(), window.azoria.power.data(), window.azoria.touchSleep.settings()])
        const linkedSleep = touchBacklightWire(power.touchBacklight)
        payload = `W|${power.supported ? 1 : 0}|${power.off ? 1 : 0}|${power.externalCount}|${power.linked ? 1 : 0}|${power.busy ? 1 : 0}|${data.batteryLevel ?? -1}|${data.batteryStatus}|${data.mode}|${(linkedSleep.touchSleepEnabled ?? touchSleepDeviceEnabled(sleep)) ? 1 : 0}|${linkedSleep.touchSleepStartMinutes ?? sleep.startMinutes}|${linkedSleep.touchSleepEndMinutes ?? sleep.endMinutes}`
        // Keep the legacy status reply unchanged for older firmware.
        if (action !== "status") {
          const bluetooth = touchBluetoothStatus(data, index)
          payload += `|${data.available ? 1 : 0}|${bluetooth.bluetoothCount}|${bluetooth.bluetoothIndex}|${bluetooth.bluetoothName}|${bluetooth.bluetoothLevel}`
        }
      } else if (action === "off" || action === "on" || action === "link-on" || action === "link-off" || action === "auto") {
        await window.azoria.power.externalControl(action, fields.length === 7 ? Number(fields[5]) : undefined)
        payload = "W|1"
      } else throw new Error("unsupported")
    } else if (fields[3] === "M" && fields.length === 6) {
      const current = await status()
      const page = fields[4]
      if (page === "0") {
        payload = `M|0|${current.musicAvailable ? 1 : 0}|${current.musicPlaying ? 1 : 0}|${current.musicCanSeek ? 1 : 0}|${current.musicPositionMs || 0}|${current.musicDurationMs || 0}|${clean(current.musicMode, 10)}|${clean(current.musicSource, 10)}|${clean(current.musicTitle, 54)}|${clean(current.musicArtist, 36)}`
      } else if (page === "1") {
        payload = `M|1|${clean(current.musicLyricPrevious3, 60)}|${clean(current.musicLyricPrevious2, 60)}|${clean(current.musicLyricPrevious, 60)}`
      } else if (page === "2") {
        payload = `M|2|${clean(current.musicLyricCurrent, 45)}|${clean(current.musicLyricNext, 45)}|${clean(current.musicLyricNext2, 45)}|${clean(current.musicLyricNext3, 45)}`
      } else {
        throw new Error("unsupported")
      }
    } else if (fields[3] === "C" && fields.length === 8) {
      const rawName = fields[4] || ""
      const raw = fields[5] || "0"
      if (!["brightness", "volume", "mute", "input"].includes(rawName)) throw new Error("unsupported")
      const name = rawName as ControlRequest["control"]
      const value = name === "mute" ? raw === "1" : name === "input" ? raw : Number(raw)
      const returned = await control({ control: name, value, final: fields[6] === "1" } as ControlRequest, nonce, id)
      payload = `C|1|${name === "input" ? 0 : 1}|${typeof returned === "boolean" ? (returned ? 1 : 0) : returned}`
    } else if (fields[3] === "U" && fields.length === 7) {
      const action = fields[4] || ""
      const current = await status()
      const mapped = action === "toggle-play"
        ? (current.musicPlaying ? "pause" : "play")
        : action === "cycle-mode"
          ? (current.musicSource === "netease" ? "cycle-play-mode" : "cycle-repeat")
          : action
      if (!["play", "pause", "previous", "next", "cycle-play-mode", "cycle-repeat", "seek"].includes(mapped)) {
        throw new Error("unsupported")
      }
      const positionMs = Number(fields[5] || 0)
      await musicControl(mapped === "seek"
        ? { action: "seek", positionMs }
        : { action: mapped } as MusicControlRequest)
      payload = "U|1"
    }
  } catch (error) {
    const reason = fields[3] === "C" && fields[4] === "input" ? inputFailureReason(error) : undefined
    payload = `E|${reason ?? "desktop"}`
  }
  const reply = `R|${nonce}|${id}|${payload}`
  const signature = await window.azoria.security.sign(reply)
  await response.writeValueWithResponse(new TextEncoder().encode(`${reply}|${signature}`))
  console.info(`AZORIA_BLE_RESPONSE id=${id} type=${payload[0] || "unknown"}`)
}
