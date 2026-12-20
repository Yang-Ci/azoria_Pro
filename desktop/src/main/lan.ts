import type { TouchMemories } from "./touch-memories"
import { randomBytes } from "node:crypto"
import { createSocket, type RemoteInfo, type Socket } from "node:dgram"
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { networkInterfaces } from "node:os"
import type { ControlRequest, LanDevice, MonitorStatus, MusicControlRequest } from "../shared/contracts"
import { inputFailure, inputFailureReason, isInputFailureReason, touchInputTargets } from "../shared/input-targets"
import type { MonitorController } from "./monitor"
import type { WallpaperManager } from "./wallpaper"
import type { MusicManager } from "./music"
import type { TouchSleepManager } from "./touch-sleep"
import type { DisplayPowerManager } from "./display-power"
import type { PowerDataService } from "./power-data"
import { touchBluetoothStatus, maxTouchBluetoothDevices } from "../shared/touch-power"
import { touchSleepDeviceEnabled } from "../shared/touch-sleep"
import { touchBacklightWire } from "../shared/touch-backlight"
import type { ExternalPowerAction } from "../shared/contracts"
import type { TouchRotationManager } from "./touch-rotation"
import type { TouchUsageService } from "./touch-usage"
import type { SharedDisplayManager } from "./shared-displays"
import type { ComputerStatsService } from "./computer"
import type { BrightnessLinkManager } from "./brightness-link"

const controlPort = 8732
const discoveryPort = 8733
const coordinationPort = 8734
const heartbeatIntervalMs = 700
const peerMaxAgeMs = 2400
const commandCacheMs = 30000
const reachabilityCacheMs = 5000
const touchMaxAgeMs = 75000
const activeControllers = new Set<LanController>()

type PrivateInterface = { address: string; netmask: string; broadcast: string }
type Peer = { id: string; address: string; reachable: boolean; master: boolean; seenAt: number }
type TouchDevice = { device: LanDevice; seenAt: number }

function ipv4Number(value: string): number | undefined {
  const parts = value.split(".").map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return undefined
  return (((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0)
}

function isPrivateIpv4(value: string): boolean {
  const parts = value.split(".").map(Number)
  return parts.length === 4 && (
    parts[0] === 10 ||
    (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) ||
    (parts[0] === 192 && parts[1] === 168) ||
    (parts[0] === 169 && parts[1] === 254)
  )
}

function artworkAccent(bitmap: Buffer): number {
  let red = 0
  let green = 0
  let blue = 0
  let totalWeight = 0
  for (let offset = 0; offset + 3 < bitmap.length; offset += 4) {
    const alpha = bitmap[offset + 3]! / 255
    const b = bitmap[offset]!
    const g = bitmap[offset + 1]!
    const r = bitmap[offset + 2]!
    const brightness = Math.max(r, g, b)
    if (alpha < 0.5 || brightness < 28) continue
    const weight = alpha * (1 + (brightness - Math.min(r, g, b)) / 64)
    red += r * weight
    green += g * weight
    blue += b * weight
    totalWeight += weight
  }
  if (!totalWeight) return 0x168bff
  let r = red / totalWeight
  let g = green / totalWeight
  let b = blue / totalWeight
  const brightest = Math.max(r, g, b)
  const lift = brightest < 150 ? Math.min(1.65, 150 / Math.max(1, brightest)) : 1
  r = Math.min(235, Math.round(r * lift))
  g = Math.min(235, Math.round(g * lift))
  b = Math.min(235, Math.round(b * lift))
  return (r << 16) | (g << 8) | b
}

function privateInterfaces(): PrivateInterface[] {
  const found: PrivateInterface[] = []
  for (const addresses of Object.values(networkInterfaces())) {
    for (const item of addresses || []) {
      if (item.family !== "IPv4" || item.internal || !isPrivateIpv4(item.address)) continue
      const address = ipv4Number(item.address)
      const mask = ipv4Number(item.netmask)
      if (address === undefined || mask === undefined) continue
      const broadcast = (address | (~mask >>> 0)) >>> 0
      found.push({
        address: item.address,
        netmask: item.netmask,
        broadcast: [broadcast >>> 24, (broadcast >>> 16) & 255, (broadcast >>> 8) & 255, broadcast & 255].join("."),
      })
    }
  }
  return found
}

function sameSubnet(remote: string, local: PrivateInterface): boolean {
  const remoteValue = ipv4Number(remote)
  const localValue = ipv4Number(local.address)
  const mask = ipv4Number(local.netmask)
  return remoteValue !== undefined && localValue !== undefined && mask !== undefined &&
    (remoteValue & mask) === (localValue & mask)
}

export class LanController {
  private readonly servers: Server[] = []
  private readonly coordination = new Map<string, { socket: Socket; timer: NodeJS.Timeout; network: PrivateInterface }>()
  private coordinationSocket?: Socket
  private coordinationReady?: Promise<Socket>
  private readonly peers = new Map<string, Peer>()
  private readonly claims = new Map<string, string>()
  private readonly commandResults = new Map<string, { wire: string; expiresAt: number }>()
  private readonly inflightCommands = new Set<string>()
  private readonly touchDevices = new Map<string, TouchDevice>()
  private readonly relayWaiters = new Map<string, { control: ControlRequest["control"]; resolve(value: ControlRequest["value"]): void; reject(error: Error): void; timeout: NodeJS.Timeout; repeat: NodeJS.Timeout }>()
  private heartbeatSequence = 0
  private reachable = false
  private lastProbeAt = 0
  private reachabilityProbe?: Promise<boolean>
  private masterId = ""
  private isMaster = false

  constructor(
    private readonly desktopId: string,
    private readonly monitor: MonitorController,
    private readonly wallpaper?: WallpaperManager,
    private readonly music?: MusicManager,
    private readonly touchSleep?: TouchSleepManager,
    private readonly touchUsage?: TouchUsageService,
    private readonly computer?: ComputerStatsService,
    private readonly brightnessLink?: BrightnessLinkManager,
    private readonly touchRotation?: TouchRotationManager,
    private readonly displayPower?: DisplayPowerManager,
    private readonly powerData?: PowerDataService,
    private readonly sharedDisplays?: SharedDisplayManager,
    private readonly memories?: TouchMemories,
  ) {
    activeControllers.add(this)
  }

  private control(request: ControlRequest, source: "touch" | "desktop-peer"): Promise<MonitorStatus> {
    if (this.displayPower?.snapshot().off && (request.control === "input"
      ? request.value !== "internal" : this.monitor.connectionSnapshot().transport !== "internal-panel")) {
      return Promise.reject(inputFailure("asleep"))
    }
    return this.brightnessLink ? this.brightnessLink.control(request, source) : this.monitor.control(request, source)
  }

  async start(): Promise<void> {
    await Promise.all(privateInterfaces().flatMap((network) => [this.listen(network.address), this.coordinate(network)]))
  }

  private listen(address: string): Promise<void> {
    if (this.servers.some((server) => (server.address() as AddressInfo | null)?.address === address)) return Promise.resolve()
    const server = createServer((request, response) => { void this.handleHttp(request, response) })
    this.servers.push(server)
    return new Promise((resolve) => {
      server.once("error", () => resolve())
      server.listen(controlPort, address, resolve)
    })
  }

  private coordinate(network: PrivateInterface): Promise<void> {
    if (this.coordination.has(network.address)) return Promise.resolve()
    this.coordinationReady ??= new Promise((resolve, reject) => {
      const socket = createSocket({ type: "udp4", reuseAddr: true })
      socket.on("message", (message, remote) => {
        const entry = [...this.coordination.values()].find((candidate) => sameSubnet(remote.address, candidate.network))
        if (entry) void this.handleCoordination(socket, entry.network, message, remote)
      })
      const bindFailed = (error: Error) => reject(error)
      socket.once("error", bindFailed)
      // Touch commands are subnet broadcasts. Binding to one interface's
      // unicast address drops those packets on macOS, so receive on INADDR_ANY
      // and select the matching private interface from the sender address.
      socket.bind(coordinationPort, "0.0.0.0", () => {
        socket.off("error", bindFailed)
        socket.on("error", () => { /* A later heartbeat will retry normal traffic. */ })
        socket.setBroadcast(true)
        this.coordinationSocket = socket
        resolve(socket)
      })
    })
    return this.coordinationReady.then((socket) => {
      if (this.coordination.has(network.address)) return
      const send = () => { void this.sendHeartbeat(socket, network) }
      const timer = setInterval(send, heartbeatIntervalMs)
      this.coordination.set(network.address, { socket, timer, network })
      send()
    })
  }

  private probeLocalReachability(maxAgeMs = reachabilityCacheMs): Promise<boolean> {
    // Keep the host available to Touch when its video outputs are intentionally
    // disabled; wake-up commands must not depend on DDC reachability.
    if (this.displayPower?.snapshot().off) { this.reachable = true; this.lastProbeAt = Date.now(); return Promise.resolve(true) }
    if (Date.now() - this.lastProbeAt < maxAgeMs) return Promise.resolve(this.reachable)
    if (this.reachabilityProbe) return this.reachabilityProbe
    this.reachabilityProbe = this.monitor.reachable()
      .catch(() => false)
      .then((reachable) => {
        this.reachable = reachable
        this.lastProbeAt = Date.now()
        return reachable
      })
      .finally(() => { this.reachabilityProbe = undefined })
    return this.reachabilityProbe
  }

  private async sendHeartbeat(socket: Socket, network: PrivateInterface): Promise<void> {
    const now = Date.now()
    if (now - this.lastProbeAt >= reachabilityCacheMs) void this.probeLocalReachability()
    if (!this.reachable && this.isMaster) this.releaseMaster(socket, network)
    this.peers.set(this.desktopId, { id: this.desktopId, address: network.address, reachable: this.reachable, master: false, seenAt: Date.now() })
    this.refreshMaster()
    const self = this.peers.get(this.desktopId)
    if (self) self.master = this.isMaster
    const status = this.reachable && this.isMaster && this.monitor.hasStatus()
      ? this.monitor.snapshot()
      : undefined
    const statusSuffix = status
      ? `|${status.brightness}|${status.volume}|${status.mute ? 1 : 0}|${status.input}`
      : ""
    const heartbeat = Buffer.from(
      `AZORIA_DESKTOP_HEARTBEAT_V1|${this.desktopId}|${network.address}|${this.reachable ? 1 : 0}|${this.isMaster ? 1 : 0}|${++this.heartbeatSequence}${statusSuffix}`
    )
    socket.send(heartbeat, coordinationPort, network.broadcast)
    socket.send(heartbeat, discoveryPort, network.broadcast)
    for (const [id, peer] of this.peers) if (Date.now() - peer.seenAt > peerMaxAgeMs) this.peers.delete(id)
    for (const [id, result] of this.commandResults) if (result.expiresAt <= Date.now()) this.commandResults.delete(id)
  }

  private refreshMaster(): string {
    const now = Date.now()
    const candidates = [...this.peers.values()]
      .filter((peer) => peer.reachable && now - peer.seenAt <= peerMaxAgeMs)
      .sort((left, right) => left.id.localeCompare(right.id))
    const current = candidates.find((peer) => peer.id === this.masterId)
    const claimed = candidates.filter((peer) => peer.master)
    // Keep the established DDC/CI owner while its heartbeat and control path
    // remain healthy. Election is needed only on first contact, disconnect or
    // a split-brain recovery after two previously separated peers reconnect.
    if (!current || claimed.length > 1) {
      this.masterId = claimed[0]?.id || candidates[0]?.id || ""
    }
    this.isMaster = this.masterId === this.desktopId
    return this.masterId
  }

  private releaseMaster(socket: Socket, network: PrivateInterface): void {
    if (!this.isMaster && this.masterId !== this.desktopId) return
    this.isMaster = false
    this.masterId = ""
    const self = this.peers.get(this.desktopId)
    if (self) { self.reachable = false; self.master = false }
    this.broadcast(socket, network, `AZORIA_DESKTOP_RELEASE_V1|${this.desktopId}|${this.heartbeatSequence}`)
  }

  private broadcast(socket: Socket, network: PrivateInterface, wire: string): string {
    socket.send(Buffer.from(wire), coordinationPort, network.broadcast)
    return wire
  }

  private parseControl(control: string, encoded: string): ControlRequest["value"] | undefined {
    if (control === "input") return ["dp1", "hdmi1", "hdmi2", "usbc", "internal"].includes(encoded) ? encoded as ControlRequest["value"] : undefined
    if (control === "mute") return encoded === "1" ? true : encoded === "0" ? false : undefined
    const value = Number(encoded)
    return Number.isInteger(value) && value >= 0 && value <= 100 ? value : undefined
  }

  private rememberTouch(id: string, address: string, details?: {
    name?: string
    firmware?: string
    wallpaperHash?: string
    wallpaperStorage?: LanDevice["wallpaperStorage"]
    wallpaperLimit?: number
  }): void {
    if (!/^[0-9A-F]{12}$/i.test(id) || !isPrivateIpv4(address)) return
    const existing = this.touchDevices.get(id)?.device
    const name = details?.name && /^azoria-touch-[a-z0-9-]{1,32}$/i.test(details.name)
      ? details.name
      : existing?.name || "AZORIA Touch"
    const firmware = details?.firmware && details.firmware.length <= 32
      ? details.firmware
      : existing?.firmware || ""
    const wallpaperHash = details?.wallpaperHash === "" || (details?.wallpaperHash && /^[0-9a-f]{64}$/.test(details.wallpaperHash))
      ? details.wallpaperHash
      : existing?.wallpaperHash || ""
    const wallpaperStorage = details?.wallpaperStorage ?? existing?.wallpaperStorage
    const reportedWallpaperLimit = details?.wallpaperLimit
    const wallpaperLimit = typeof reportedWallpaperLimit === "number" &&
      Number.isInteger(reportedWallpaperLimit) && reportedWallpaperLimit >= 0
      ? reportedWallpaperLimit
      : existing?.wallpaperLimit
    this.touchDevices.set(id, {
      device: { id, name, address, firmware, paired: true, wallpaperHash, wallpaperStorage, wallpaperLimit },
      seenAt: Date.now(),
    })
  }

  private activeTouches(): LanDevice[] {
    const now = Date.now()
    for (const [id, touch] of this.touchDevices) {
      if (now - touch.seenAt > touchMaxAgeMs) this.touchDevices.delete(id)
    }
    return [...this.touchDevices.values()].map(({ device, seenAt }) => ({ ...device, seenAt }))
  }

  private async handleCoordination(socket: Socket, network: PrivateInterface, message: Buffer, remote: RemoteInfo): Promise<void> {
    if (!sameSubnet(remote.address, network) || message.length > 512) return
    const fields = message.toString("utf8").split("|")

    // The elected host adds its four control values to the normal heartbeat.
    if (fields[0] === "AZORIA_DESKTOP_HEARTBEAT_V1" && (fields.length === 6 || fields.length === 10)) {
      const id = fields[1] || ""
      if (!/^[0-9a-f]{32}$/i.test(id) || fields[2] !== remote.address || !["0", "1"].includes(fields[3] || "") ||
          !["0", "1"].includes(fields[4] || "") || !/^\d+$/.test(fields[5] || "")) return
      if (fields.length === 10 && (fields[3] !== "1" || fields[4] !== "1" ||
        !fields.slice(6, 8).every(value => /^\d{1,3}$/.test(value) && Number(value) <= 100) ||
        !["0", "1"].includes(fields[8]!) || this.parseControl("input", fields[9]!) === undefined)) return
      this.peers.set(id, { id, address: remote.address, reachable: fields[3] === "1", master: fields[4] === "1", seenAt: Date.now() })
      this.refreshMaster()
      return
    }

    if (fields[0] === "AZORIA_DESKTOP_RELEASE_V1" && fields.length === 3) {
      const released = fields[1] || ""
      if (released === this.masterId) this.masterId = ""
      const peer = this.peers.get(released)
      if (peer) peer.master = false
      return
    }

    if (fields[0] === "AZORIA_DESKTOP_CLAIM_V1" && fields.length === 6) {
      const key = `${fields[1]}:${fields[2]}:${fields[3]}`
      const claimant = fields[4] || ""
      if (!/^[0-9a-f]{32}$/i.test(claimant)) return
      const current = this.claims.get(key)
      if (!current || claimant.localeCompare(current) < 0) this.claims.set(key, claimant)
      return
    }

    if (fields[0] === "AZORIA_DESKTOP_RESULT_V1" && fields.length === 9) {
      const key = `${fields[1]}:${fields[2]}:${fields[3]}`
      this.commandResults.set(key, { wire: message.toString("utf8"), expiresAt: Date.now() + commandCacheMs })
      if (fields[5] === "1" && /^[0-9a-f]{32}$/i.test(fields[4] || "")) {
        this.masterId = fields[4]!
        this.isMaster = this.masterId === this.desktopId
      }
      const waiter = this.relayWaiters.get(key)
      if (waiter) {
        clearTimeout(waiter.timeout)
        clearInterval(waiter.repeat)
        this.relayWaiters.delete(key)
        const value = fields[5] === "1" && fields[7] === waiter.control ? this.parseControl(waiter.control, fields[8] || "") : undefined
        if (fields[5] === "0" && waiter.control === "input" && fields[7] === "input" && isInputFailureReason(fields[8])) {
          waiter.reject(inputFailure(fields[8]))
        } else if (value === undefined) waiter.reject(new Error("没有 Desktop 能执行当前 DDC/CI 命令"))
        else waiter.resolve(value)
      }
      return
    }

    if (fields[0] !== "AZORIA_TOUCH_COMMAND_V1" || fields.length !== 7) return
    const [touchId, bootNonce, commandId, control, encodedValue, finalValue] = fields.slice(1, 7)
    if (!/^[0-9A-F]{12}$/i.test(touchId || "") || !/^[0-9a-f]{8}$/i.test(bootNonce || "") || !/^\d+$/.test(commandId || "") ||
        !["brightness", "volume", "mute", "input"].includes(control || "") || !["0", "1"].includes(finalValue || "")) return
    const value = this.parseControl(control!, encodedValue!)
    if (value === undefined) return
    this.rememberTouch(touchId!, remote.address)
    const key = `${touchId}:${bootNonce}:${commandId}`
    const cached = this.commandResults.get(key)
    if (cached && cached.expiresAt > Date.now()) {
      socket.send(Buffer.from(cached.wire), discoveryPort, remote.address)
      return
    }
    if (cached) this.commandResults.delete(key)
    if (this.inflightCommands.has(key)) return
    this.inflightCommands.add(key)
    const master = this.refreshMaster()
    const peers = [...this.peers.keys()].sort()
    const rank = Math.max(0, peers.indexOf(this.desktopId))
    const delay = master === this.desktopId ? 0 : master ? 850 + rank * 120 : 120 + rank * 180
    void this.consumeCommand(socket, network, remote.address, {
      touchId: touchId!, bootNonce: bootNonce!, commandId: commandId!, control: control as ControlRequest["control"],
      value, final: finalValue === "1", finalValue: finalValue!, key, delay,
    })
  }

  async relayControl(request: ControlRequest, sourceNonce: string, sourceCommandId: string): Promise<ControlRequest["value"]> {
    if (!/^[0-9a-f]{8}$/i.test(sourceNonce) || !/^\d+$/.test(sourceCommandId)) throw new Error("蓝牙转发命令标识无效")
    const entry = this.coordination.values().next().value as { socket: Socket; network: PrivateInterface } | undefined
    const encoded = typeof request.value === "boolean" ? (request.value ? "1" : "0") : String(request.value)
    if (this.parseControl(request.control, encoded) === undefined) throw new Error("蓝牙转发命令值无效")
    this.reachable = await this.probeLocalReachability(2500)
    this.peers.set(this.desktopId, {
      id: this.desktopId,
      address: entry?.network.address || "127.0.0.1",
      reachable: this.reachable,
      master: false,
      seenAt: Date.now(),
    })
    const master = this.refreshMaster()
    if (this.reachable && master === this.desktopId) {
      this.isMaster = true
      const status = await this.control(request, "touch")
      return status[request.control]
    }
    if (!master && request.control === "input") {
      const reason = this.monitor.controlState?.().targets.find(target => target.input === request.value)?.reason
      if (reason) throw inputFailure(reason)
    }
    if (!entry) throw new Error("没有可用的局域网接口")
    const touchId = this.desktopId.slice(0, 12).toUpperCase()
    const key = `${touchId}:${sourceNonce.toLowerCase()}:${sourceCommandId}`
    const unsigned = `AZORIA_TOUCH_COMMAND_V1|${touchId}|${sourceNonce.toLowerCase()}|${sourceCommandId}|${request.control}|${encoded}|${request.final === false ? 0 : 1}`
    return new Promise((resolve, reject) => {
      const send = () => this.broadcast(entry.socket, entry.network, unsigned)
      const repeat = setInterval(send, 350)
      const timeout = setTimeout(() => {
        clearInterval(repeat)
        this.relayWaiters.delete(key)
        reject(new Error("局域网内没有 Desktop 完成命令"))
      }, 9000)
      this.relayWaiters.set(key, { control: request.control, resolve, reject, timeout, repeat })
      send()
    })
  }

  private localTouchStatus(available: boolean): MonitorStatus {
    const wallpaper = this.wallpaper?.info()
    const touchSleep = this.touchSleep?.settings()
    const state = this.monitor.controlState?.()
    return {
      ...(state?.status ?? this.monitor.snapshot()),
      available,
      wallpaperHash: wallpaper?.sha256 || "",
      wallpaperSize: wallpaper?.size || 0,
      wallpaperIdleMinutes: this.wallpaper?.settings().idleMinutes ?? 5,
      touchSleepEnabled: touchSleep ? touchSleepDeviceEnabled(touchSleep) : false,
      touchSleepStartMinutes: touchSleep?.startMinutes ?? 0,
      touchSleepEndMinutes: touchSleep?.endMinutes ?? 0,
      touchSleepActive: touchSleep?.active ?? false,
      ...touchBacklightWire(this.displayPower?.snapshot().touchBacklight),
      touchRotationDegrees: this.touchRotation?.settings().degrees ?? 0,
      touchInputIcons: this.sharedDisplays?.touchInputIcons(state?.targets),
      touchInputTargets: touchInputTargets(state?.targets ?? []),
      ...this.displayPower?.touchStatus(),
      ...this.music?.touchStatus(),
    }
  }

  async relayStatus(): Promise<MonitorStatus> {
    let master = this.refreshMaster()
    if (!master) {
      const entry = this.coordination.values().next().value as { network: PrivateInterface } | undefined
      this.reachable = await this.probeLocalReachability(2500)
      this.peers.set(this.desktopId, {
        id: this.desktopId,
        address: entry?.network.address || "127.0.0.1",
        reachable: this.reachable,
        master: false,
        seenAt: Date.now(),
      })
      master = this.refreshMaster()
    }
    // An online Desktop without a controllable display still knows which
    // shortcuts are missing. Report that separately from a lost BLE link.
    if (!master || master === this.desktopId) return this.localTouchStatus(this.reachable && this.monitor.hasStatus())
    const now = Date.now()
    const peer = (master ? this.peers.get(master) : undefined) || [...this.peers.values()]
      .filter((candidate) => candidate.reachable && now - candidate.seenAt <= peerMaxAgeMs)
      .sort((left, right) => left.id.localeCompare(right.id))[0]
    if (!peer || !isPrivateIpv4(peer.address)) throw new Error("局域网内没有可用的 Desktop")
    return new Promise((resolve, reject) => {
      const request = httpRequest({
        host: peer.address, port: controlPort, path: "/v1/status", method: "GET", timeout: 3500,
      }, (response) => {
        const chunks: Buffer[] = []
        let length = 0
        response.on("data", (chunk) => {
          length += Buffer.byteLength(chunk)
          if (length <= 4096) chunks.push(Buffer.from(chunk))
        })
        response.on("end", () => {
          if (response.statusCode !== 200 || length > 4096) return reject(new Error("Desktop 状态读取失败"))
          try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as MonitorStatus) }
          catch { reject(new Error("Desktop 状态响应无效")) }
        })
      })
      request.on("timeout", () => request.destroy(new Error("Desktop 状态读取超时")))
      request.on("error", reject)
      request.end()
    })
  }

  private async consumeCommand(
    socket: Socket,
    network: PrivateInterface,
    touchAddress: string,
    command: { touchId: string; bootNonce: string; commandId: string; control: ControlRequest["control"]; value: ControlRequest["value"]; final: boolean; finalValue: string; key: string; delay: number },
  ): Promise<void> {
    const reply = (accepted: boolean, value: string) => {
      const confirmed = accepted && command.control !== "input" ? command.finalValue : "0"
      const result = `AZORIA_DESKTOP_RESULT_V1|${command.touchId}|${command.bootNonce}|${command.commandId}|${this.desktopId}|${accepted ? 1 : 0}|${confirmed}|${command.control}|${value}`
      const wire = this.broadcast(socket, network, result)
      this.commandResults.set(command.key, { wire, expiresAt: Date.now() + commandCacheMs })
      socket.send(Buffer.from(wire), discoveryPort, touchAddress)
    }
    try {
      if (command.delay) await new Promise((resolve) => setTimeout(resolve, command.delay))
      if (this.commandResults.has(command.key)) return
      const currentMaster = this.refreshMaster()
      if (currentMaster && currentMaster !== this.desktopId) return
      if (command.control === "input" && this.monitor.hasStatus()) {
        // Switching back to this host is exactly the case where a live DDC
        // reachability probe can be temporarily circular. Trust the known
        // monitor state and let the write attempt prove the route.
        this.reachable = true
        this.lastProbeAt = Date.now()
        this.peers.set(this.desktopId, { id: this.desktopId, address: network.address, reachable: true, master: this.isMaster, seenAt: Date.now() })
      } else {
        this.reachable = await this.probeLocalReachability(2500)
        this.peers.set(this.desktopId, { id: this.desktopId, address: network.address, reachable: this.reachable, master: this.isMaster, seenAt: Date.now() })
        if (!this.reachable) {
          this.releaseMaster(socket, network)
          if (!this.refreshMaster() && command.control === "input") {
            const reason = this.monitor.controlState?.().targets.find(target => target.input === command.value)?.reason
            if (reason) reply(false, reason)
          }
          return
        }
      }
      const establishingMaster = currentMaster !== this.desktopId
      if (establishingMaster) {
        this.claims.set(command.key, this.desktopId)
        this.broadcast(socket, network, `AZORIA_DESKTOP_CLAIM_V1|${command.touchId}|${command.bootNonce}|${command.commandId}|${this.desktopId}|${this.heartbeatSequence}`)
        await new Promise((resolve) => setTimeout(resolve, 120))
        if (this.commandResults.has(command.key) || this.claims.get(command.key) !== this.desktopId) return
      }
      const status = await this.control({ control: command.control, value: command.value, final: command.final }, "touch")
      const returned = status[command.control as keyof typeof status]
      const encoded = typeof returned === "boolean" ? (returned ? "1" : "0") : String(returned)
      this.isMaster = true
      this.masterId = this.desktopId
      const self = this.peers.get(this.desktopId)
      if (self) self.master = true
      reply(true, encoded)
    } catch (error) {
      // A known routing decision is final. Send it back immediately so the
      // Touch doesn't spend the retry window waiting for a different master.
      const reason = command.control === "input" && inputFailureReason(error)
      if (reason) reply(false, reason)
      // A DDC/CI write failure does not prove that this Desktop is offline or
      // unelectable. Keep the current master so the next touch retry can use
      // the route immediately; the heartbeat probe will update health.
    } finally {
      this.claims.delete(command.key)
      this.inflightCommands.delete(command.key)
    }
  }

  private authorized(request: IncomingMessage): boolean {
    const remote = request.socket.remoteAddress?.replace(/^::ffff:/, "") || ""
    return isPrivateIpv4(remote)
  }

  private json(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
    response.end(JSON.stringify(body))
  }

  private clock(): { unixTime: number; timezoneOffsetMinutes: number } {
    const now = new Date()
    return {
      unixTime: Math.floor(now.getTime() / 1000),
      timezoneOffsetMinutes: -now.getTimezoneOffset(),
    }
  }

  private async body(request: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = []
    let length = 0
    for await (const chunk of request) {
      const value = Buffer.from(chunk)
      length += value.length
      if (length > 2048) throw new Error("请求内容过大")
      chunks.push(value)
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("请求格式无效")
    return parsed as Record<string, unknown>
  }

  private async handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.authorized(request)) return this.json(response, 401, { ok: false, error: "unauthorized" })
    try {
      if (request.method === "GET" && request.url?.startsWith("/v1/usage/status")) {
        const url = new URL(request.url, "http://localhost")
        if (url.pathname !== "/v1/usage/status" || !this.touchUsage) return this.json(response, 404, { error: "usage unavailable" })
        const index = Number(url.searchParams.get("index") ?? 0)
        if (!Number.isInteger(index) || index < 0 || index >= 20) return this.json(response, 400, { error: "invalid provider index" })
        return this.json(response, 200, await this.touchUsage.snapshot(index))
      }
      if (request.method === "GET" && request.url === "/v1/music/artwork") {
        const artwork = this.music?.touchArtwork()
        if (!artwork?.url.startsWith("data:image/")) return this.json(response, 404, { error: "artwork unavailable" })
        const { nativeImage } = await import("electron")
        const source = nativeImage.createFromDataURL(artwork.url)
        if (source.isEmpty()) return this.json(response, 404, { error: "invalid artwork" })
        const size = source.getSize()
        const side = Math.min(size.width, size.height)
        const bitmap = source.crop({ x: Math.floor((size.width - side) / 2), y: Math.floor((size.height - side) / 2), width: side, height: side })
          .resize({ width: 64, height: 64, quality: "best" }).toBitmap()
        const accent = artworkAccent(bitmap)
        const pixels = Buffer.alloc(64 * 64 * 2)
        for (let index = 0; index < 64 * 64; index++) {
          const offset = index * 4
          // NativeImage's bitmap uses premultiplied BGRA on our desktop platforms.
          pixels.writeUInt16LE(((bitmap[offset + 2]! >> 3) << 11) | ((bitmap[offset + 1]! >> 2) << 5) | (bitmap[offset]! >> 3), index * 2)
        }
        return this.json(response, 200, { hash: artwork.hash, accent, pixels: pixels.toString("base64") })
      }
      if (request.method === "GET" && request.url === "/v1/touch/memories") {
        if (!this.memories?.authorized(request.headers.authorization)) return this.json(response, 401, { error: "pairing required" })
        const bytes = this.memories.bytes()
        response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": bytes.length, "Cache-Control": "no-store" })
        response.end(bytes)
        return
      }
      if (request.method === "GET" && request.url === "/v1/status") {
        // Touch needs a fast heartbeat and clock sync. DDC/CI reads are slow
        // and already run in the monitor's background queue; return its latest
        // snapshot immediately so this endpoint never times out behind them.
        return this.json(response, 200, {
          ...this.localTouchStatus(this.monitor.hasStatus()),
          ...this.clock(),
          wallpaperKind: this.wallpaper?.info()?.kind || "",
          ...(this.memories?.authorized(request.headers.authorization) ? this.memories.info() : {}),
          wallpaperLibraryHash: this.wallpaper?.touchManifestHash(),
        })
      }
      if (request.method === "GET" && request.url === "/v1/computer/status") {
        if (!this.computer) return this.json(response, 404, { ok: false, error: "computer statistics unavailable" })
        return this.json(response, 200, this.computer.touchStatus())
      }
      if (request.method === "GET" && request.url?.startsWith("/v1/power/status")) {
        const url = new URL(request.url, "http://localhost")
        if (url.pathname !== "/v1/power/status") return this.json(response, 404, { error: "power unavailable" })
        if (!this.displayPower || !this.powerData) return this.json(response, 404, { error: "power unavailable" })
        const index = Number(url.searchParams.get("device") ?? 0)
        if (!Number.isInteger(index) || index < 0 || index >= maxTouchBluetoothDevices) return this.json(response, 400, { error: "invalid device index" })
        const data = await this.powerData.collect()
        return this.json(response, 200, { ...this.displayPower.snapshot(), batteryLevel: data.batteryLevel,
          batteryStatus: data.batteryStatus, mode: data.mode, dataAvailable: data.available,
          ...touchBluetoothStatus(data, index), ...this.touchSleep?.settings() })
      }
      if (request.method === "POST" && request.url === "/v1/power/backlight") {
        if (!this.memories?.authorized(request.headers.authorization)) return this.json(response, 401, { error: "pairing required" })
        if (!this.displayPower) return this.json(response, 404, { error: "power unavailable" })
        this.displayPower.reportBacklight((await this.body(request)).receipt, "wifi")
        return this.json(response, 200, { accepted: true })
      }
      if (request.method === "POST" && request.url === "/v1/power/control") {
        if (!this.displayPower) return this.json(response, 404, { error: "power unavailable" })
        const body = await this.body(request)
        if (!["off", "on", "link-on", "link-off", "auto"].includes(String(body.action))) return this.json(response, 400, { error: "invalid power action" })
        // This endpoint remains callable while external displays are off.
        return this.json(response, 200, await this.displayPower.control(body.action as ExternalPowerAction, new Date(), body.holdMinutes as number | undefined))
      }
      if (request.method === "POST" && request.url === "/v1/music/control") {
        if (!this.music) return this.json(response, 404, { ok: false, error: "music unavailable" })
        const payload = await this.body(request)
        const action = typeof payload.action === "string" ? payload.action : ""
        const state = this.music.touchStatus()
        const requestAction = action === "toggle-play"
          ? (state.musicPlaying ? "pause" : "play")
          : action === "cycle-mode"
            ? (state.musicSource === "netease" ? "cycle-play-mode" : "cycle-repeat")
            : action
        if (!["play", "pause", "previous", "next", "cycle-play-mode", "cycle-repeat", "seek"].includes(requestAction)) {
          return this.json(response, 400, { ok: false, error: "unsupported music control" })
        }
        if (requestAction === "seek" && (!state.musicCanSeek || typeof payload.positionMs !== "number" || !Number.isFinite(payload.positionMs) || payload.positionMs < 0)) {
          return this.json(response, 400, { ok: false, error: "invalid or unsupported seek" })
        }
        await this.music.control(requestAction === "seek"
          ? { action: "seek", positionMs: Math.min(payload.positionMs as number, Number(state.musicDurationMs)) }
          : { action: requestAction } as MusicControlRequest)
        return this.json(response, 200, { accepted: true, ...this.music.touchStatus() })
      }
      if (request.method === "GET" && request.url === "/v1/wallpaper/library" && this.wallpaper) {
        const body = this.wallpaper.touchManifest()
        response.writeHead(200, { "Content-Type": "text/plain", "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store" })
        response.end(body)
        return
      }
      const asset = request.method === "GET" && /^\/v1\/wallpaper\/([0-9a-f]{64})$/.exec(request.url ?? "")
      if (asset && this.wallpaper) {
        this.wallpaper.stream(response, asset[1])
        return
      }
      if (request.method === "GET" && request.url === "/v1/wallpaper") {
        if (!this.wallpaper) return this.json(response, 404, { ok: false, error: "wallpaper unavailable" })
        this.wallpaper.stream(response)
        return
      }
      if (request.method === "POST" && request.url === "/v1/control") {
        if (this.refreshMaster() !== this.desktopId || !this.reachable) return this.json(response, 409, { ok: false, error: "not active DDC/CI host" })
        const payload = await this.body(request)
        const control = payload.control
        if (!["brightness", "volume", "mute", "input"].includes(String(control))) return this.json(response, 400, { ok: false, error: "unsupported control" })
        const status = await this.control(payload as unknown as ControlRequest, "desktop-peer")
        return this.json(response, 200, { accepted: true, confirmed: control !== "input" && payload.final !== false, value: status[control as keyof typeof status] })
      }
      if (request.method === "POST" && request.url === "/v1/device/register") {
        const payload = await this.body(request)
        const remote = request.socket.remoteAddress?.replace(/^::ffff:/, "") || ""
        const id = typeof payload.device_id === "string" ? payload.device_id : ""
        const name = typeof payload.hostname === "string" ? payload.hostname : ""
        const firmware = typeof payload.firmware === "string" ? payload.firmware : ""
        const wallpaperHash = typeof payload.wallpaper_hash === "string" ? payload.wallpaper_hash : ""
        const wallpaperStorage = ["tf", "flash", "unavailable"].includes(String(payload.wallpaper_storage))
          ? payload.wallpaper_storage as LanDevice["wallpaperStorage"]
          : undefined
        const wallpaperLimit = typeof payload.wallpaper_limit === "number" ? payload.wallpaper_limit : undefined
        const address = typeof payload.address === "string" ? payload.address : ""
        if (!/^[0-9A-F]{12}$/i.test(id) || !/^azoria-touch-[a-z0-9-]{1,32}$/i.test(name) ||
            !firmware || firmware.length > 32 || address !== remote ||
            (wallpaperHash !== "" && !/^[0-9a-f]{64}$/.test(wallpaperHash))) {
          return this.json(response, 400, { ok: false, error: "invalid device registration" })
        }
        this.rememberTouch(id, remote, { name, firmware, wallpaperHash, wallpaperStorage, wallpaperLimit })
        return this.json(response, 200, { ok: true })
      }
      return this.json(response, 404, { ok: false, error: "not found" })
    } catch (error) {
      const reason = inputFailureReason(error)
      if (reason) return this.json(response, 409, { accepted: false, confirmed: false, error: reason })
      return this.json(response, 400, { ok: false, error: error instanceof Error ? error.message : "request failed" })
    }
  }

  async discover(): Promise<LanDevice[]> {
    await this.start()
    await Promise.all(privateInterfaces().map((network) => this.discoverOn(network)))
    // Only actual replies refresh seenAt. Finishing a probe must not renew old entries.
    return this.activeTouches()
  }

  devices(): LanDevice[] {
    return this.activeTouches()
  }

  private discoverOn(network: PrivateInterface): Promise<void> {
    return new Promise((resolve) => {
      const socket = createSocket("udp4")
      const nonce = randomBytes(12).toString("hex")
      const probe = Buffer.from(`AZORIA_DESKTOP_DISCOVER_V1|${nonce}`)
      const pending = new Map<string, { id: string; name: string; firmware: string }>()
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        socket.close()
        resolve()
      }
      socket.on("message", (message, remote) => {
        if (!sameSubnet(remote.address, network)) return
        const fields = message.toString("utf8").split("|")
        if (fields[1] !== nonce) return
        if (fields[0] === "AZORIA_TOUCH_V1" && fields.length === 5) {
          const id = fields[2] || ""
          const name = fields[3] || ""
          const firmware = fields[4] || ""
          if (!/^[0-9A-F]{12}$/i.test(id) || !/^azoria-touch-[a-z0-9-]{1,32}$/i.test(name)) return
          pending.set(remote.address, { id, name, firmware })
          const config = `AZORIA_DESKTOP_CONFIG_V1|${nonce}|${network.address}|${controlPort}`
          socket.send(Buffer.from(config), discoveryPort, remote.address)
        } else if (fields[0] === "AZORIA_TOUCH_CONFIGURED_V1" && fields.length === 3) {
          const found = pending.get(remote.address)
          if (!found || found.id !== fields[2]) return
          this.rememberTouch(found.id, remote.address, found)
        }
      })
      socket.on("error", finish)
      socket.bind(0, network.address, () => {
        socket.setBroadcast(true)
        socket.send(probe, discoveryPort, network.broadcast)
        setTimeout(finish, 1200)
      })
    })
  }

  stop(): void {
    for (const { socket, network } of this.coordination.values()) this.releaseMaster(socket, network)
    for (const server of this.servers) server.close()
    this.servers.length = 0
    for (const { timer } of this.coordination.values()) clearInterval(timer)
    this.coordinationSocket?.close()
    this.coordinationSocket = undefined
    this.coordinationReady = undefined
    this.coordination.clear()
    for (const waiter of this.relayWaiters.values()) {
      clearTimeout(waiter.timeout)
      clearInterval(waiter.repeat)
      waiter.reject(new Error("Desktop 已停止"))
    }
    this.relayWaiters.clear()
    this.touchDevices.clear()
    activeControllers.delete(this)
  }

  static stopAll(): void {
    for (const controller of [...activeControllers]) controller.stop()
  }
}
