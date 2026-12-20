import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import type {
  ControlName,
  ControlRequest,
  ControlTarget,
  InputSource,
  InputUnavailableReason,
  MonitorDisplaySummary,
  MonitorControlState,
  MonitorInputTarget,
  MonitorConnectionInfo,
  MonitorProfileMatchState,
  MonitorProfileSource,
  MonitorProfileWizardInfo,
  MonitorStatus,
  MonitorSystem,
  MonitorTransport,
} from "../shared/contracts"
import { inputFailure } from "../shared/input-targets"
import type { LocalLogger } from "./logger"

const run = promisify(execFile)
const controls: ControlName[] = ["brightness", "volume", "mute", "input"]
const inputSources: InputSource[] = ["dp1", "hdmi1", "hdmi2", "usbc"]
const transportIds: MonitorTransport[] = ["usb-hid-ddc", "video-ddc", "internal-panel"]
export type ControlSource = "desktop-ui" | "touch" | "desktop-peer" | "internal"
export interface DisplayPowerTarget { id: string; index: number; name: string; originalValue: number; offValue: number }

// A stale index can point at a different monitor immediately after unplugging.
function displayIdentity(id: string) {
  return process.platform === "linux" || (process.platform === "win32" &&
    (id.startsWith("winapi:") || id.startsWith("internal-panel:"))) ? { display_id: id } : {}
}

interface MonitorProfile {
  id: string
  name: string
  fallback?: boolean
  match?: { displayNamePattern?: string; usbHid?: { vendorId: number; productId: number } }
  transports: MonitorTransport[]
  usbHid?: {
    adapter: "lg-monitor-controls-v1"
    vcp: Record<ControlName, number>
    inputWriteMode: "vendor-private" | "vcp"
    inputReadValues: Record<string, InputSource>
    inputWriteValues?: Record<InputSource, number>
  }
  ddc?: {
    inputReadValues: Record<string, InputSource>
    inputWriteValues: Record<InputSource, string>
    inputWriteFeature: "input" | "input-alt"
  }
}

interface SidecarResponse {
  ok: boolean
  result?: unknown
  error?: string
}

interface CachedDisplayControl {
  signature: string
  at: number
  profile: MonitorProfile
  manualProfileId?: string
  hid?: { vendorId: number; productId: number }
  available: MonitorTransport[]
  transport: MonitorTransport
  status: MonitorStatus
  statusReady: boolean
  lastSuccessAt: number
  selectedInputTarget?: { displayId: string; input: InputSource }
}

const initialStatus: MonitorStatus = { brightness: 50, volume: 20, mute: false, input: "usbc" }

function isInput(value: unknown): value is InputSource {
  return typeof value === "string" && inputSources.includes(value as InputSource)
}

function isControlTarget(value: unknown): value is ControlTarget {
  return value === "internal" || isInput(value)
}

function isUnsigned16(value: unknown): boolean {
  return Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 65535
}

function isUnsigned16Text(value: unknown): boolean {
  return typeof value === "string" && /^\d{1,5}$/.test(value) && isUnsigned16(Number(value))
}

function percentage(value: number): number {
  if (!Number.isFinite(value)) throw new Error("显示器返回值无效")
  return Math.max(0, Math.min(100, value))
}

function validateProfile(value: unknown): MonitorProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("配置档必须是 JSON 对象")
  const profile = value as Partial<MonitorProfile>
  if (!profile.id || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(profile.id) || !profile.name || profile.name.length > 80) {
    throw new Error("配置档名称或 ID 无效")
  }
  if (!Array.isArray(profile.transports) || !profile.transports.length ||
      profile.transports.some((item) => !transportIds.includes(item)) ||
      new Set(profile.transports).size !== profile.transports.length) {
    throw new Error("配置档显示器承载路径无效")
  }
  const requested = profile.transports
  if (requested.includes("usb-hid-ddc") && !profile.usbHid) throw new Error("配置档缺少 USB HID DDC/CI 映射")
  if (requested.includes("video-ddc") && !profile.ddc) throw new Error("配置档缺少视频链路 DDC/CI 映射")
  if (profile.match?.displayNamePattern) {
    if (profile.match.displayNamePattern.length > 120) throw new Error("显示器匹配规则过长")
    new RegExp(profile.match.displayNamePattern, "i")
  }
  if (profile.usbHid && controls.some((control) => {
    const opcode = profile.usbHid?.vcp?.[control]
    return !Number.isInteger(opcode) || opcode! < 0 || opcode! > 255
  })) throw new Error("DDC/CI VCP 映射无效")
  if (profile.usbHid && profile.usbHid.adapter !== "lg-monitor-controls-v1") throw new Error("配置档引用了未内置的 USB HID DDC/CI 适配器")
  if (profile.usbHid && (!["vcp", "vendor-private"].includes(profile.usbHid.inputWriteMode) ||
      !profile.usbHid.inputReadValues ||
      Object.entries(profile.usbHid.inputReadValues).some(([raw, input]) => !isUnsigned16Text(raw) || !isInput(input)) ||
      (profile.usbHid.inputWriteValues &&
       inputSources.some((input) => !isUnsigned16(profile.usbHid?.inputWriteValues?.[input]))) ||
      (profile.usbHid.inputWriteMode === "vcp" && !profile.usbHid.inputWriteValues))) {
    throw new Error("USB HID 输入源映射无效")
  }
  if (profile.ddc && ((profile.ddc.inputWriteFeature !== "input" && profile.ddc.inputWriteFeature !== "input-alt") ||
      !profile.ddc.inputReadValues || Object.entries(profile.ddc.inputReadValues).some(([raw, input]) => !isUnsigned16Text(raw) || !isInput(input)) ||
      inputSources.some((input) => !isUnsigned16Text(profile.ddc?.inputWriteValues?.[input])))) {
    throw new Error("视频链路输入源映射无效")
  }
  if (profile.match?.usbHid && (!Number.isInteger(profile.match.usbHid.vendorId) || !Number.isInteger(profile.match.usbHid.productId) ||
      profile.match.usbHid.vendorId < 0 || profile.match.usbHid.vendorId > 65535 ||
      profile.match.usbHid.productId < 0 || profile.match.usbHid.productId > 65535)) throw new Error("USB HID 识别条件无效")
  return profile as MonitorProfile
}

function collectDisplayNames(value: unknown, result: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) collectDisplayNames(item, result)
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if ((key === "spdisplays_display-product-name" || key === "_name") && typeof item === "string" && !item.startsWith("Apple M")) result.push(item)
      collectDisplayNames(item, result)
    }
  }
  return result
}

export class MonitorController {
  private profiles: MonitorProfile[] = []
  private profile?: MonitorProfile
  private profileSources = new Map<string, MonitorProfileSource>()
  private manualProfileId?: string
  private detectedUsbHid?: { vendorId: number; productId: number }
  private displays: MonitorDisplaySummary[] = []
  private displayName = "未检测到显示器"
  private available = new Set<MonitorTransport>()
  private transport: MonitorTransport = "unavailable"
  private detectedAt = 0
  private lastStatus: MonitorStatus = { ...initialStatus }
  private statusReady = false
  private backgroundTimer?: NodeJS.Timeout
  private topologyTimer?: NodeJS.Timeout
  private readonly trustedControls = new Set<ControlName>()
  private transportFailures = 0
  private lastKnownTransport?: MonitorTransport
  private lastTransportSuccessAt = 0
  private readonly transportGraceMs = 30000
  private operationQueue: Promise<void> = Promise.resolve()
  private controlSequence = 0
  private pendingControls = 0
  private lastControlAt = 0
  private inputSettleUntil = 0
  private topologySignature?: string
  private backgroundPending = false
  private externalPowerOff = false
  private readonly latestControl = new Map<ControlName, number>()
  private requestSequence = 0
  private displayGeneration = 0
  private externalDisplayId?: string
  private lastExternalInput: InputSource = "usbc"
  private readonly inputDetection = new Map<string, { signature: string; at: number; current?: InputSource; supported: InputSource[] | null; selectOnly: boolean }>()
  private inputDetectionRefresh?: Promise<void>
  private inputProbeAbort?: AbortController
  private backgroundAbort?: AbortController
  private displayTopologyRefresh?: Promise<void>
  private selectedInputTarget?: { displayId: string; input: InputSource }
  private readonly displayControlCache = new Map<string, CachedDisplayControl>()
  private publishedControlState?: MonitorControlState
  private lastPreview?: { control: ControlName; value: ControlRequest["value"]; source: ControlSource; transport: MonitorTransport; at: number }
  private readonly brightnessControllers = new Map<string, { ready: Promise<MonitorController>; expiresAt: number }>()
  private readonly inputChangeListeners = new Set<() => void>()

  constructor(
    private display = "1",
    private readonly bundledProfiles = path.resolve("desktop/profiles"),
    private readonly userProfiles = path.resolve("profiles"),
    private readonly sidecarBinary = path.resolve("sidecar/target/release/azoria-ddc-sidecar"),
    private readonly logger?: LocalLogger,
    private readonly targetedBrightnessOnly = false,
  ) {}

  async forDisplay(displayId: string): Promise<MonitorController> {
    const cached = this.brightnessControllers.get(displayId)
    if (cached && Date.now() < cached.expiresAt) return cached.ready
    const ready = (async () => {
      const controller = cached ? await cached.ready : new MonitorController(displayId, this.bundledProfiles, this.userProfiles, this.sidecarBinary, this.logger, true)
      // Hardware requests with stable IDs can safely reuse the
      // main controller's discovered topology instead of probing all buses
      // again for each linked screen (including the first drag after idle).
      if (displayIdentity(displayId).display_id && this.displays.some(display => display.id === displayId) && this.profiles.length) {
        controller.profiles = this.profiles
        controller.profileSources = new Map(this.profileSources)
        await controller.detect(true, this.displays)
      } else if (cached) await controller.detect(true)
      else await controller.initialize()
      if (!controller.displays.some(display => display.id === displayId) || controller.activeDisplayId() !== displayId || !controller.candidates().length) {
        throw new Error("显示器已断开或亮度控制不可用，请刷新显示器列表")
      }
      return controller
    })()
    const entry = { ready, expiresAt: Date.now() + 5000 }
    this.brightnessControllers.set(displayId, entry)
    try { return await ready }
    catch (error) {
      if (this.brightnessControllers.get(displayId) === entry) this.brightnessControllers.delete(displayId)
      throw error
    }
  }

  brightness(): Promise<number> {
    return this.enqueue(async () => {
      await this.detect()
      const value = await this.readWithFallback("brightness")
      if (typeof value !== "number") throw new Error("无法读取显示器亮度")
      this.lastStatus.brightness = value
      return value
    })
  }

  acceptBrightness(displayId: string, brightness: number): void {
    if (this.activeDisplayId() !== displayId) return
    this.lastPreview = undefined
    this.lastStatus.brightness = brightness
    this.trustedControls.add("brightness")
  }

  coordinateBrightness<T>(operation: () => Promise<T>): Promise<T> {
    this.pendingControls++
    this.lastControlAt = Date.now()
    return this.enqueue(operation).finally(() => { this.pendingControls--; this.lastControlAt = Date.now() })
  }

  setExternalPowerOff(off: boolean): void {
    const restored = this.externalPowerOff && !off
    this.externalPowerOff = off
    if (restored && this.backgroundTimer) this.scheduleDisplayRefresh()
  }

  displayPowerTargets(): Promise<DisplayPowerTarget[]> {
    return this.enqueue(async () => {
      const displays = await this.enumerateDisplays()
      const targets: DisplayPowerTarget[] = []
      for (const display of displays) {
        if (display.transport === "internal-panel") continue
        try {
          const info = await this.sidecarValue({ operation: "power_info", display: display.index,
            ...displayIdentity(display.id) })
          if (info.supported !== true || !Array.isArray(info.values) || !info.values.includes(1) ||
              ![1, 2, 3, 4].includes(Number(info.current))) continue
          // D6=5 cuts power to the DDC receiver on some monitors and cannot be software-woken.
          const offValue = [2, 3, 4].find(value => (info.values as unknown[]).includes(value))
          if (offValue !== undefined) targets.push({ id: display.id, index: display.index, name: display.name, originalValue: Number(info.current), offValue })
        } catch { /* The OS will still disable outputs for panels without DDC power support. */ }
      }
      return targets
    })
  }

  async setDisplayPower(target: DisplayPowerTarget, value: number): Promise<void> {
    await this.sidecarValue({ operation: "set", transport: "native-ddc", display: target.index,
      ...displayIdentity(target.id), vcp: 0xd6, value })
  }

  async initialize(): Promise<void> {
    this.brightnessControllers.clear()
    await mkdir(this.userProfiles, { recursive: true, mode: 0o700 })
    const loaded = await Promise.all([
      this.loadDirectory(this.bundledProfiles, "built-in"),
      this.loadDirectory(this.userProfiles, "user"),
    ])
    const unique = new Map<string, MonitorProfile>()
    this.profileSources.clear()
    for (const entry of loaded.flat()) {
      unique.set(entry.profile.id, entry.profile)
      this.profileSources.set(entry.profile.id, entry.source)
    }
    if (this.manualProfileId && !unique.has(this.manualProfileId)) this.manualProfileId = undefined
    this.statusReady = false
    this.profiles = [...unique.values()]
    const cachedDisplays = await this.readDisplayCache()
    await this.detect(true, cachedDisplays, false)
    const usedCache = cachedDisplays !== undefined && this.available.size > 0
    if (cachedDisplays && !usedCache) {
      await this.detect(true, undefined, false)
    }
    if (!this.targetedBrightnessOnly) {
      const refresh = this.enqueue(async () => {
        if (usedCache) await this.refreshDisplayTopology()
        else { await this.saveDisplayCache(); await this.refreshInputDetection(true) }
      })
      const pending = refresh.finally(() => {
        if (this.displayTopologyRefresh === pending) this.displayTopologyRefresh = undefined
      })
      this.displayTopologyRefresh = pending
      void this.displayTopologyRefresh.catch(() => undefined)
    }
  }

  private displayCacheFile(): string {
    return path.join(this.userProfiles, "display-topology.cache")
  }

  private async readDisplayCache(): Promise<MonitorDisplaySummary[] | undefined> {
    try {
      const value = JSON.parse(await readFile(this.displayCacheFile(), "utf8")) as unknown
      if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
      const cache = value as { version?: unknown; displays?: unknown }
      if (cache.version !== 1 || !Array.isArray(cache.displays)) return undefined
      const displays = cache.displays.flatMap(item => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return []
        const display = item as Record<string, unknown>
        const id = typeof display.id === "string" ? display.id.trim() : ""
        const index = Number(display.index)
        if (!id || id.length > 128 || !Number.isSafeInteger(index) || index < 1 || typeof display.name !== "string" || !display.name.trim()) return []
        return [{
          id,
          index,
          name: display.name,
          ...(typeof display.manufacturer === "string" ? { manufacturer: display.manufacturer } : {}),
          ...(typeof display.model === "string" ? { model: display.model } : {}),
          ...(typeof display.driver === "string" ? { driver: display.driver } : {}),
          ...(display.system === "linux" || display.system === "windows" ? { system: display.system } : {}),
          ...(display.transport === "internal-panel" ? { transport: "internal-panel" as const } : {}),
          ...(typeof display.connector === "string" ? { connector: display.connector } : {}),
          ...(isInput(display.connectionType) ? { connectionType: display.connectionType } : {}),
        } satisfies MonitorDisplaySummary]
      })
      // Old Windows caches could contain both the raw WinAPI alias and its WMI panel.
      if (process.platform === "win32" && displays.some(d => d.driver === "winapi" && !d.id.startsWith("winapi:"))) return
      return displays.length ? displays : undefined
    } catch { return undefined }
  }

  private async saveDisplayCache(): Promise<void> {
    await this.saveDisplayCacheFor(this.displays)
  }

  private async refreshDisplayTopology(): Promise<void> {
    const displays = await this.enumerateDisplays()
    await this.saveDisplayCacheFor(displays)
    if (this.reconcileDisplays(displays)) await this.detect(true, displays, false)
    await this.refreshInputDetection(true)
  }

  private reconcileDisplays(displays: MonitorDisplaySummary[], replaced = false): boolean {
    const before = this.activeDisplay()
    const hadInventory = this.displays.length > 0
    const changed = replaced || JSON.stringify(displays) !== JSON.stringify(this.displays)
    this.displays = displays
    if (changed) {
      if (hadInventory || replaced) this.brightnessControllers.clear()
      for (const [id, info] of this.inputDetection) {
        const display = displays.find(display => display.id === id)
        if (replaced || !display || info.signature !== this.inputSignature(display)) this.inputDetection.delete(id)
      }
      for (const id of this.displayControlCache.keys()) {
        if (replaced || !displays.some(display => display.id === id)) this.displayControlCache.delete(id)
      }
    }
    const current = this.activeDisplay()
    if (current) {
      this.display = current.id
      if (!replaced && (!before || (before.id === current.id && this.displayControlSignature(before) === this.displayControlSignature(current)))) return false
      this.resetActiveDisplayState()
      return true
    }
    if (this.targetedBrightnessOnly) return false
    const next = this.displays.find(display => display.id === this.externalDisplayId) ||
      this.displays.find(display => display.transport !== "internal-panel") || this.displays[0]
    if (next) this.activateDisplay(next, false)
    else if (before) this.resetActiveDisplayState()
    return Boolean(next || before)
  }

  private async saveDisplayCacheFor(displays: MonitorDisplaySummary[]): Promise<void> {
    if (!displays.length) return
    try {
      await writeFile(this.displayCacheFile(), JSON.stringify({ version: 1, displays }, null, 2), { mode: 0o600 })
    } catch { /* Display topology is a startup optimization only. */ }
  }

  private async loadDirectory(directory: string, source: MonitorProfileSource): Promise<Array<{ profile: MonitorProfile; source: MonitorProfileSource }>> {
    try {
      const profiles: Array<{ profile: MonitorProfile; source: MonitorProfileSource }> = []
      for (const name of (await readdir(directory)).filter((item) => item.endsWith(".json")).sort()) {
        try { profiles.push({ profile: validateProfile(JSON.parse(await readFile(path.join(directory, name), "utf8"))), source }) }
        catch { /* An invalid optional profile must not disable built-in profiles. */ }
      }
      return profiles
    } catch { return [] }
  }

  async importProfile(sourcePath: string): Promise<MonitorConnectionInfo> {
    const profile = validateProfile(JSON.parse(await readFile(sourcePath, "utf8")))
    await mkdir(this.userProfiles, { recursive: true, mode: 0o700 })
    await writeFile(path.join(this.userProfiles, `${profile.id}.json`), JSON.stringify(profile, null, 2), { mode: 0o600 })
    await this.initialize()
    return this.connection(true)
  }

  async listDisplays(): Promise<{ activeDisplayId: string; displays: MonitorDisplaySummary[] }> {
    return this.enqueue(async () => {
      if (!this.externalPowerOff && !this.controlsActive()) {
        await this.ensureInputTopology()
        if (!this.targetedBrightnessOnly) await this.refreshInputDetection(true)
      }
      return { activeDisplayId: this.activeDisplayId(), displays: structuredClone(this.displays) }
    })
  }

  async selectDisplay(displayId: string): Promise<MonitorConnectionInfo> {
    if (typeof displayId !== "string" || !displayId || displayId.length > 128) throw new Error("显示器 ID 无效")
    this.displayGeneration++
    this.inputProbeAbort?.abort()
    this.backgroundAbort?.abort()
    this.pendingControls++
    return this.enqueue(async () => {
      const activeChanged = this.reconcileDisplays(await this.enumerateDisplays())
      const selected = this.findDisplay(displayId)
      const switching = selected && this.display !== selected.id
      if (switching) this.activateDisplay(selected, false)
      if (switching || activeChanged || !this.profile) await this.detect(true, this.displays, false)
      await this.refreshInputDetection()
      if (!selected) throw new Error("显示器不存在")
      const detected = this.inputDetection.get(selected.id)
      if (detected?.current) {
        this.lastStatus.input = detected.current
        if (detected.selectOnly) this.selectedInputTarget = { displayId: selected.id, input: detected.current }
      }
      return this.connectionSnapshot()
    }).finally(() => { this.pendingControls--; this.lastControlAt = Date.now() })
  }

  onInputChange(listener: () => void): () => void {
    this.inputChangeListeners.add(listener)
    return () => { this.inputChangeListeners.delete(listener) }
  }

  displaySummaries(): MonitorDisplaySummary[] { return structuredClone(this.displays) }

  // Read the physical source independently of the Touch's selected target.
  // Unknown/failed replies must never be interpreted as a reason to hide a screen.
  readDisplayInput(displayId: string, forLearning = false): Promise<InputSource | null> {
    return this.enqueue(async () => {
      if (this.pendingControls || this.externalPowerOff || forLearning && this.controlsActive()) return null
      const display = this.displays.find(item => item.id === displayId)
      if (!display || display.transport === "internal-panel" || this.inputDetection.get(displayId)?.selectOnly) return null
      const cached = this.displayControlCache.get(displayId)
      const profile = (displayId === this.activeDisplayId() ? this.profile : undefined) ||
        (cached?.signature === this.displayControlSignature(display) ? cached.profile : undefined) ||
        this.profiles.find(candidate => !candidate.fallback && candidate.match?.displayNamePattern &&
          new RegExp(candidate.match.displayNamePattern, "i").test(display.name)) ||
        this.profiles.find(candidate => candidate.fallback)
      const abort = new AbortController()
      this.inputProbeAbort = abort
      try {
        const result = await this.sidecarValue({ operation: "get", transport: "native-ddc", display: display.index,
          ...displayIdentity(display.id), vcp: 0x60 }, abort.signal)
        return profile?.ddc?.inputReadValues[String(result.current)] || null
      } catch { return null }
      finally { if (this.inputProbeAbort === abort) this.inputProbeAbort = undefined }
    })
  }

  private refreshInputDetection(background = false): Promise<void> {
    this.inputDetectionRefresh ??= this.refreshInputDetectionNow(background).finally(() => {
      this.inputDetectionRefresh = undefined
    })
    return this.inputDetectionRefresh
  }

  private async refreshInputDetectionNow(background = false): Promise<void> {
    for (const display of this.displays) {
      if (this.externalPowerOff || background && this.controlsActive()) return
      if (display.transport === "internal-panel") continue
      const signature = this.inputSignature(display)
      const cached = this.inputDetection.get(display.id)
      if (cached?.signature === signature && Date.now() - cached.at < 60000) continue
      const profile = (display.id === this.activeDisplayId() ? this.profile : undefined) ||
        this.profiles.find(candidate => !candidate.fallback && candidate.match?.displayNamePattern &&
        new RegExp(candidate.match.displayNamePattern, "i").test(display.name)) ||
        this.profiles.find(candidate => candidate.fallback)
      let supported: InputSource[] | null = null
      let current: InputSource | undefined
      let selectOnly = false
      const abort = background ? new AbortController() : undefined
      if (abort) this.inputProbeAbort = abort
      try {
        const info = await this.sidecarValue({ operation: "input_info", display: display.index,
          ...displayIdentity(display.id) }, abort?.signal)
        if (info.supported === false) { supported = []; selectOnly = true }
        if (info.supported === true && Array.isArray(info.values) && info.values.length) {
          supported = [...new Set(info.values.flatMap(raw => {
            const input = profile?.ddc?.inputReadValues[String(raw)]
            return input ? [input] : []
          }))]
          // Unknown encodings and vendor-specific writes are not evidence
          // that all the other sockets are absent.
          if (!supported.length || profile?.ddc?.inputWriteFeature === "input-alt") supported = null
        }
        if (info.supported !== false && typeof info.current === "number") {
          current = profile?.ddc?.inputReadValues[String(info.current)]
        }
      } catch {
        if (abort?.signal.aborted) return
        // Older sidecars and monitors may not expose capabilities.
      } finally {
        if (this.inputProbeAbort === abort) this.inputProbeAbort = undefined
      }
      // USB-C video commonly appears as DisplayPort in the OS. Use a kernel
      // Type-C association, or the device's advertised connection label, never
      // a list of monitor brands/models or the host's HDMI socket number.
      const advertisedUsbC = /(?:^|[^a-z0-9])(?:usb|type)[ _-]?c(?:$|[^a-z0-9])/i.test(display.name)
      const connectedInput = display.connectionType ||
        (advertisedUsbC && (!display.connector || /^DP-/i.test(display.connector)) ? "usbc" : undefined)
      if (display.connectionType || !current && connectedInput) { current = connectedInput; selectOnly = true }
      if (this.displays.some(item => item.id === display.id && this.inputSignature(item) === signature)) {
        this.inputDetection.set(display.id, { signature, at: Date.now(), current, supported, selectOnly })
      }
    }
  }

  private resolveInputTarget(input: ControlTarget): MonitorInputTarget {
    const target = (display: MonitorDisplaySummary, action: MonitorInputTarget["action"]): MonitorInputTarget =>
      ({ input, displayId: display.id, displayName: display.name, action })
    const unavailable = (reason: InputUnavailableReason): MonitorInputTarget =>
      ({ input, displayId: null, displayName: null, action: "unavailable", reason })
    if (input === "internal") {
      const panel = this.displays.find(display => display.transport === "internal-panel")
      return panel ? target(panel, "select-display") : unavailable("no-device")
    }
    if (this.externalPowerOff) return unavailable("asleep")
    const external = this.displays.filter(display => display.transport !== "internal-panel")
    // A USB-only monitor can remain controllable after its video path disappears.
    if (!external.length && this.candidates().includes("usb-hid-ddc")) {
      return { input, displayId: this.activeDisplayId(), displayName: this.displayName, action: "switch-input" }
    }
    const connected = external.filter(display => this.inputDetection.get(display.id)?.current === input)
    if (connected.length === 1) return target(connected[0]!, "select-display")
    if (connected.length > 1) {
      const selected = connected.find(display => display.id === this.activeDisplayId())
      return selected ? target(selected, "select-display") : unavailable("ambiguous")
    }
    const switchable = external.filter(display => {
      const info = this.inputDetection.get(display.id)
      return !info?.selectOnly && (info?.supported === null || !info || info.supported.includes(input))
    })
    const selected = switchable.find(display => display.id === this.activeDisplayId()) ||
      switchable.find(display => display.id === this.externalDisplayId)
    if (selected) return target(selected, "switch-input")
    if (switchable.length === 1) return target(switchable[0]!, "switch-input")
    return unavailable(switchable.length ? "ambiguous" : "no-device")
  }

  isDirectDisplayTarget(target: MonitorInputTarget): boolean {
    if (target.action !== "select-display" || !target.displayId) return false
    const info = this.inputDetection.get(target.displayId)
    return info?.selectOnly === true && info.current === target.input
  }

  controlState(): MonitorControlState {
    if (this.pendingControls && this.publishedControlState) return structuredClone(this.publishedControlState)
    const state = { ready: this.hasStatus(), status: this.snapshot(), connection: this.connectionSnapshot(), displays: this.displays,
      targets: [...inputSources, "internal" as const].map(input => this.resolveInputTarget(input)) }
    this.publishedControlState = state
    return structuredClone(state)
  }

  async profileWizard(force = false): Promise<MonitorProfileWizardInfo> {
    if (force || !this.profile) await this.enqueue(() => this.detect(force))
    if (!this.displays.length) this.displays = await this.enumerateDisplays()
    return this.wizardInfo()
  }

  async activateProfile(profileId: string): Promise<MonitorConnectionInfo> {
    if (typeof profileId !== "string" || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(profileId)) throw new Error("配置档 ID 无效")
    const profile = this.profiles.find((candidate) => candidate.id === profileId)
    if (!profile) throw new Error("配置档不存在")
    this.manualProfileId = profile.id
    await this.enqueue(() => this.detect(true))
    return this.connectionSnapshot()
  }

  async resetProfile(): Promise<MonitorConnectionInfo> {
    this.manualProfileId = undefined
    await this.enqueue(() => this.detect(true))
    return this.connectionSnapshot()
  }

  private async command(binary: string, args: string[], timeout = 4000, signal?: AbortSignal): Promise<string> {
    const env: NodeJS.ProcessEnv = { ...process.env }
    if (process.platform !== "win32") {
      env.PATH = [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        process.env.PATH,
      ].filter(Boolean).join(path.delimiter)
    }
    const { stdout } = await run(binary, args, {
      timeout, maxBuffer: 128 * 1024,
      env,
      windowsHide: true,
      signal,
    })
    return stdout.trim()
  }

  private async sidecar(request: Record<string, unknown>, signal = this.backgroundAbort?.signal): Promise<unknown> {
    if (!existsSync(this.sidecarBinary)) throw new Error("显示器控制组件不可用")
    let output = ""
    try {
      output = await this.command(this.sidecarBinary, [JSON.stringify(request)], 4000, signal)
    } catch (error) {
      output = String((error as { stdout?: string }).stdout || "").trim()
      if (!output) throw new Error("显示器控制组件执行失败")
    }
    let response: SidecarResponse
    try { response = JSON.parse(output) as SidecarResponse }
    catch { throw new Error("显示器控制组件响应无效") }
    if (!response.ok) throw new Error(response.error || "DDC/CI 操作失败")
    return response.result
  }

  private displayIndex(): number {
    const matched = this.displays.find((display) => display.id === this.display)
    if (matched) return matched.index
    const value = Number.parseInt(this.display, 10)
    return Number.isSafeInteger(value) && value > 0 ? value : 1
  }

  private vcp(control: ControlName): number {
    if (control === "brightness") return 0x10
    if (control === "volume") return 0x62
    if (control === "mute") return 0x8d
    return 0x60
  }

  private async sidecarValue(request: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const result = await this.sidecar(request, signal)
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("DDC/CI 响应无效")
    return result as Record<string, unknown>
  }

  private async enumerateDisplays(): Promise<MonitorDisplaySummary[]> {
    const result = await this.sidecar({ operation: "enumerate" })
    if (!Array.isArray(result)) return []
    const displays = result.flatMap((item, position) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return []
      const display = item as { display?: unknown; id?: unknown; manufacturer?: unknown; model?: unknown; driver?: unknown; system?: unknown; transport?: unknown; connector?: unknown; connection_type?: unknown }
      const index = Number(display.display)
      if (!Number.isSafeInteger(index) || index < 1 || index !== position + 1) return []
      const stableId = typeof display.id === "string" && display.id.trim() ? display.id.trim() : String(index)
      const manufacturer = typeof display.manufacturer === "string" ? display.manufacturer.trim() : ""
      const model = typeof display.model === "string" ? display.model.trim() : ""
      const driver = typeof display.driver === "string" ? display.driver.trim() : ""
      const system: MonitorSystem | undefined =
        display.system === "windows" || display.system === "linux" ? display.system : undefined
      const transport = display.transport === "internal-panel" ? "internal-panel" as const : undefined
      const name = transport === "internal-panel"
        ? `笔记本内屏${model ? ` ${model}` : ""}`
        : [manufacturer, model].filter(Boolean).join(" ") || `显示器 ${index}`
      return [{
        id: stableId,
        index,
        name,
        ...(manufacturer ? { manufacturer } : {}),
        ...(model ? { model } : {}),
        ...(driver ? { driver } : {}),
        ...(system ? { system } : {}),
        ...(transport ? { transport } : {}),
        ...(typeof display.connector === "string" ? { connector: display.connector } : {}),
        ...(isInput(display.connection_type) ? { connectionType: display.connection_type } : {}),
      }]
    })
    this.topologySignature = await this.readTopologySignature(displays)
    return displays
  }

  // The kernel already caches EDID. Reading it does not probe every I2C bus
  // like Display::enumerate(), and detects a replacement on the same socket.
  private async readTopologySignature(displays = this.displays): Promise<string | undefined> {
    if (process.platform !== "linux") return undefined
    try {
      const entries = (await readdir("/sys/class/drm")).filter(name => /^card\d+-/.test(name)).sort()
      const connected = await Promise.all(entries.map(async name => {
        const directory = path.join("/sys/class/drm", name)
        if ((await readFile(path.join(directory, "status"), "utf8")).trim() !== "connected") return undefined
        const edid = await readFile(path.join(directory, "edid"))
        let id = ""
        try {
          const bus = path.basename(await realpath(path.join(directory, "ddc")))
          id = String((await stat(path.join("/dev", bus))).rdev)
        } catch { /* Backlight-only panels need no I2C device. */ }
        return { connector: name.replace(/^card\d+-/, ""), id, edid: edid.toString("base64") }
      }))
      const outputs = connected.filter(item => item !== undefined)
      if (!displays.length || displays.some(display => display.transport !== "internal-panel" && (!display.connector || !outputs.some(output =>
        output.connector === display.connector && output.id === display.id)))) return undefined
      return JSON.stringify(outputs)
    } catch { return undefined }
  }

  private async ensureInputTopology(): Promise<void> {
    const signature = await this.readTopologySignature()
    if (signature && signature === this.topologySignature && this.displays.length) return
    const changed = signature !== undefined && signature !== this.topologySignature
    const displays = await this.enumerateDisplays()
    if (this.reconcileDisplays(displays, changed)) await this.detect(true, displays, false)
  }

  private inputSignature(display: MonitorDisplaySummary): string {
    return JSON.stringify([display.name, display.connector, display.connectionType])
  }

  private get(transport: "native-ddc" | "lg-hid-ddc" | "internal-panel", vcp: number): Promise<Record<string, unknown>> {
    return this.sidecarValue({ operation: "get", transport, display: this.displayIndex(), ...displayIdentity(this.activeDisplayId()), vcp })
  }

  private set(transport: "native-ddc" | "lg-hid-ddc" | "internal-panel", vcp: number, value: number): Promise<Record<string, unknown>> {
    return this.sidecarValue({ operation: "set", transport, display: this.displayIndex(), ...displayIdentity(this.activeDisplayId()), vcp, value })
  }

  private async detectDisplayName(): Promise<string> {
    try {
      this.reconcileDisplays(await this.enumerateDisplays())
      if (process.platform === "darwin") {
        const payload = JSON.parse(await this.command("system_profiler", ["SPDisplaysDataType", "-json"], 8000))
        const name = collectDisplayNames(payload)[this.displayIndex() - 1]
        if (name) return name
      }
      const current = this.displays.find((display) => display.index === this.displayIndex())
      if (current) return current.name
    } catch { return "外接显示器" }
    return "外接显示器"
  }

  private async probeHidDdc(): Promise<{ vendorId: number; productId: number } | undefined> {
    try {
      const result = await this.sidecarValue({ operation: "probe", transport: "lg-hid-ddc" })
      return { vendorId: Number(result.vendor_id), productId: Number(result.product_id) }
    } catch { return undefined }
  }

  private async probeVideoDdc(): Promise<boolean> {
    try {
      const result = await this.get("native-ddc", 0x10)
      return Number.isFinite(Number(result.current))
    } catch { return false }
  }

  private async probeInternalPanel(): Promise<boolean> {
    try {
      const result = await this.get("internal-panel", 0x10)
      return Number.isFinite(Number(result.current))
    } catch { return false }
  }

  private async detect(force = false, knownDisplays?: MonitorDisplaySummary[], refreshInputs = true): Promise<void> {
    if (!force && this.profile && Date.now() - this.detectedAt < 5000) return
    this.detectedAt = Date.now()
    if (knownDisplays) this.displays = knownDisplays
    const [name, hid] = await Promise.all([
      knownDisplays ? Promise.resolve(this.activeDisplay()?.name || "未检测到显示器") : this.detectDisplayName(),
      this.targetedBrightnessOnly ? Promise.resolve(undefined) : this.probeHidDdc(),
    ])
    const selected = this.activeDisplay()
    const selectedInternalPanel = selected?.transport === "internal-panel"
    if (selected && !selectedInternalPanel) this.externalDisplayId = selected.id
    if (selectedInternalPanel) this.lastStatus.input = "internal"
    const videoDdc = selectedInternalPanel ? false : await this.probeVideoDdc()
    this.displayName = name
    this.detectedUsbHid = hid
    const manualProfile = this.manualProfileId ? this.profiles.find((candidate) => candidate.id === this.manualProfileId) : undefined
    const matchedProfile = manualProfile || this.profiles.find((candidate) =>
      !candidate.fallback && (selectedInternalPanel
        ? candidate.transports.includes("internal-panel") && Boolean(candidate.match?.displayNamePattern) &&
          new RegExp(candidate.match!.displayNamePattern!, "i").test(name)
        : this.profileMatches(candidate, name, hid))) ||
      this.profiles.find((candidate) => candidate.fallback) || this.profiles[0]
    if (!matchedProfile) throw new Error("没有可用的显示器配置档")
    let detectedAvailable = new Set<MonitorTransport>([
      ...(hid && matchedProfile.usbHid?.adapter === "lg-monitor-controls-v1" &&
          matchedProfile.match?.usbHid?.vendorId === hid.vendorId &&
          matchedProfile.match.usbHid.productId === hid.productId ? ["usb-hid-ddc" as const] : []),
      ...(videoDdc ? ["video-ddc" as const] : []),
    ])
    const profile = matchedProfile
    if (this.activeDisplay()?.transport === "internal-panel" && await this.probeInternalPanel()) {
      detectedAvailable = new Set<MonitorTransport>(["internal-panel"])
    }
    // Input switching can make DDC reads disappear briefly. Keep the last
    // working route during that transient window so a switch-back command can
    // still attempt its write.
    const canReusePreviousRoute = detectedAvailable.size === 0 && this.available.size > 0 &&
      Date.now() - this.lastTransportSuccessAt < this.transportGraceMs
    this.profile = canReusePreviousRoute && this.profile ? this.profile : profile
    this.available = canReusePreviousRoute ? new Set(this.available) : detectedAvailable
    if (this.transport === "unavailable" || !this.available.has(this.transport) || !this.profile.transports.includes(this.transport)) {
      this.selectTransport(this.profile.transports.find((item) => this.available.has(item)) || "unavailable")
    }
    if (!this.available.size) this.displayName = "未检测到显示器"
    if (refreshInputs && !this.targetedBrightnessOnly) await this.refreshInputDetection()
  }

  private profileMatches(profile: MonitorProfile, name = this.displayName, hid = this.detectedUsbHid): boolean {
    return Boolean(
      (hid && profile.match?.usbHid?.vendorId === hid.vendorId && profile.match.usbHid.productId === hid.productId) ||
      (profile.match?.displayNamePattern && new RegExp(profile.match.displayNamePattern, "i").test(name)),
    )
  }

  private wizardInfo(): MonitorProfileWizardInfo {
    return {
      activeDisplayId: this.activeDisplayId(),
      displays: this.displays,
      displayName: this.displayName,
      activeTransport: this.transport,
      availableTransports: [...this.available],
      detectedUsbHid: this.detectedUsbHid ? { ...this.detectedUsbHid } : undefined,
      selectedProfileId: this.profile?.id ?? null,
      manualProfileId: this.manualProfileId ?? null,
      profiles: this.profiles.map((profile) => ({
        id: profile.id,
        name: profile.name,
        fallback: profile.fallback === true,
        transports: profile.transports,
        source: this.profileSources.get(profile.id) ?? "built-in",
        matchState: this.profileMatchState(profile),
      })),
    }
  }

  private profileMatchState(profile: MonitorProfile): MonitorProfileMatchState {
    if (this.profile?.id === profile.id) return "selected"
    if (this.profileMatches(profile)) return "match"
    if (profile.fallback) return "fallback"
    return "available"
  }

  private activeDisplay(): MonitorDisplaySummary | undefined {
    return this.findDisplay(this.display)
  }

  private findDisplay(id: string): MonitorDisplaySummary | undefined {
    return this.displays.find(display => display.id === id) ||
      (/^[1-9]\d*$/.test(id) ? this.displays.find(display => display.index === Number(id)) : undefined)
  }

  private activeDisplayId(): string {
    return this.activeDisplay()?.id || this.display
  }

  private activateDisplay(display: MonitorDisplaySummary, incrementGeneration = true): void {
    const current = this.activeDisplay()
    if (current && this.profile && this.available.size && this.transportFailures === 0) {
      this.displayControlCache.set(current.id, {
        signature: this.displayControlSignature(current), at: Date.now(), profile: this.profile,
        manualProfileId: this.manualProfileId, hid: this.detectedUsbHid,
        available: [...this.available], transport: this.transport, status: this.snapshot(),
        statusReady: this.statusReady, lastSuccessAt: this.lastTransportSuccessAt,
        selectedInputTarget: this.selectedInputTarget,
      })
    }
    if (current?.transport !== "internal-panel" && isInput(this.lastStatus.input)) {
      this.lastExternalInput = this.lastStatus.input
    }
    if (display.transport !== "internal-panel") this.externalDisplayId = display.id
    if (incrementGeneration && this.display !== display.id) this.displayGeneration++
    this.display = display.id
    this.resetActiveDisplayState()
    // Shortcuts may revisit a recently verified route. The topology check still
    // validates the connected stable ID; explicit dropdown selection keeps
    // its existing full detection behavior.
    const cached = this.displayControlCache.get(display.id)
    if (!incrementGeneration && cached && Date.now() - cached.at < 30000 &&
        cached.signature === this.displayControlSignature(display) && this.profiles.includes(cached.profile)) {
      this.profile = cached.profile
      this.manualProfileId = cached.manualProfileId
      this.detectedUsbHid = cached.hid
      this.available = new Set(cached.available)
      this.transport = cached.transport
      this.lastKnownTransport = cached.transport
      this.lastTransportSuccessAt = cached.lastSuccessAt
      this.detectedAt = cached.at
      this.displayName = display.name
      this.lastStatus = { ...cached.status }
      this.statusReady = cached.statusReady
      this.selectedInputTarget = cached.selectedInputTarget
    }
    for (const id of this.displayControlCache.keys()) {
      if (!this.displays.some(item => item.id === id)) this.displayControlCache.delete(id)
    }
  }

  private displayControlSignature(display: MonitorDisplaySummary): string {
    return JSON.stringify([display.name, display.connector, display.connectionType, display.transport, display.system])
  }

  private resetActiveDisplayState(): void {
    this.selectedInputTarget = undefined
    this.profile = undefined
    this.manualProfileId = undefined
    this.detectedUsbHid = undefined
    this.displayName = "未检测到显示器"
    this.available.clear()
    this.transport = "unavailable"
    this.detectedAt = 0
    this.lastStatus = {
      ...initialStatus,
      input: this.activeDisplay()?.transport === "internal-panel"
        ? "internal"
        : this.lastExternalInput,
    }
    this.statusReady = false
    this.trustedControls.clear()
    this.transportFailures = 0
    this.lastKnownTransport = undefined
    this.lastTransportSuccessAt = 0
    this.lastPreview = undefined
    this.inputSettleUntil = 0
  }

  private label(transport: MonitorTransport): string {
    if (transport === "usb-hid-ddc") return "USB HID → DDC/CI"
    if (transport === "video-ddc") return "视频链路 → DDC/CI"
    if (transport === "internal-panel") {
      const system = this.activeDisplay()?.system
      if (system === "linux") return "Linux 笔记本内屏"
      if (system === "windows") return "Windows 笔记本内屏"
      return "笔记本内屏"
    }
    return "不可用"
  }

  async connection(force = false): Promise<MonitorConnectionInfo> {
    if (this.externalPowerOff) return this.connectionSnapshot()
    if (force || !this.profile || (!this.controlsActive() && !this.recentlyReachable())) {
      await this.enqueue(() => this.detect(force))
    }
    return {
      displayId: this.activeDisplayId(),
      displayName: this.displayName,
      profileId: this.profile!.id,
      profileName: this.profile!.name,
      summary: this.transport !== "unavailable" ? this.label(this.transport) : "未连接",
      availableTransports: [...this.available],
      transport: this.transport,
    }
  }

  connectionSnapshot(): MonitorConnectionInfo {
    return {
      displayId: this.activeDisplayId(),
      displayName: this.displayName,
      profileId: this.profile?.id || "generic-ddc",
      profileName: this.profile?.name || "通用 DDC/CI 显示器",
      summary: this.transport !== "unavailable" ? this.label(this.transport) : "未连接",
      availableTransports: [...this.available],
      transport: this.transport,
    }
  }

  private candidates(): MonitorTransport[] {
    const ordered = [this.transport, ...(this.profile?.transports || [])]
    return ordered.filter((item, index) => item !== "unavailable" && this.available.has(item) && ordered.indexOf(item) === index)
  }

  private selectTransport(transport: MonitorTransport): void {
    if (transport !== "unavailable") {
      this.lastKnownTransport = transport
      this.lastTransportSuccessAt = Date.now()
    }
    if (transport !== this.transport) this.trustedControls.clear()
    this.transport = transport
    this.transportFailures = 0
  }

  private inputRoutes(): MonitorTransport[] {
    const current = this.candidates()
    if (current.length) return current
    const known = this.lastKnownTransport
    return known && this.profile?.transports.includes(known) ? [known] : []
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationQueue.then(operation, operation)
    this.operationQueue = result.then(() => undefined, () => undefined)
    return result
  }

  private async passive<T>(operation: () => Promise<T>): Promise<T> {
    const abort = new AbortController()
    this.backgroundAbort = abort
    try { return await operation() }
    finally { if (this.backgroundAbort === abort) this.backgroundAbort = undefined }
  }

  private valuesMatch(control: ControlName, left: number | boolean | ControlTarget, right: number | boolean | ControlTarget): boolean {
    if ((control === "brightness" || control === "volume") && typeof left === "number" && typeof right === "number") return Math.abs(left - right) <= 1
    return left === right
  }

  private async read(control: ControlName, transport: MonitorTransport): Promise<number | boolean | InputSource> {
    if (transport === "internal-panel") {
      if (control === "input") throw new Error("内屏不支持切换输入源")
      const result = await this.get("internal-panel", this.vcp(control))
      return control === "mute" ? Number(result.current) === 1 : percentage(Number(result.current))
    }
    if (transport === "video-ddc") {
      const result = await this.get("native-ddc", this.vcp(control))
      const current = Number(result.current)
      if (control === "brightness" || control === "volume") return percentage(current)
      if (control === "mute") return current === 1
      const input = this.profile?.ddc?.inputReadValues[String(current)]
      if (!input) throw new Error("显示器返回了未知输入源")
      return input
    }
    if (transport === "usb-hid-ddc" && this.profile?.usbHid) {
      const result = await this.get("lg-hid-ddc", this.profile.usbHid.vcp[control])
      const current = Number(result.current)
      if (control === "brightness" || control === "volume") return percentage(current)
      if (control === "mute") return current === 1
      const input = this.profile.usbHid.inputReadValues[String(current)]
      if (!input) throw new Error("显示器返回了未知输入源")
      return input
    }
    throw new Error("显示器承载路径不可用")
  }

  private async readWithFallback(control: ControlName): Promise<number | boolean | InputSource> {
    let lastError: unknown
    const current = this.transport
    if (current !== "unavailable" && this.available.has(current)) {
      try {
        const value = await this.read(control, current)
        this.transportFailures = 0
        this.lastTransportSuccessAt = Date.now()
        return value
      } catch (error) {
        lastError = error
        this.transportFailures++
        if (this.transportFailures < 3) throw error
      }
    }
    for (const transport of this.candidates().filter((item) => item !== current)) {
      try {
        const value = await this.read(control, transport)
        this.selectTransport(transport)
        return value
      } catch (error) { lastError = error }
    }
    throw lastError instanceof Error ? lastError : new Error(`${control} 没有可用的 DDC/CI 路径`)
  }

  private async readStable(control: ControlName): Promise<number | boolean | ControlTarget> {
    const first = await this.readWithFallback(control)
    const previous = this.lastStatus[control]
    if (this.trustedControls.has(control) && this.valuesMatch(control, first, previous)) return first
    if (this.pendingControls) return previous
    await new Promise((resolve) => setTimeout(resolve, 80))
    if (this.pendingControls) return previous
    const second = await this.readWithFallback(control)
    if (!this.valuesMatch(control, first, second)) throw new Error(`${control} 状态读取不稳定`)
    this.trustedControls.add(control)
    return second
  }

  private recordInputReadback(value: InputSource): void {
    this.lastStatus.input = value
    this.lastExternalInput = value
    this.inputSettleUntil = 0
    const detected = this.inputDetection.get(this.activeDisplayId())
    if (detected && !detected.selectOnly) detected.current = value
  }

  private async readStatus(duringControl = false): Promise<MonitorStatus> {
    if (this.externalPowerOff && !duringControl) return this.snapshot()
    if (!duringControl && Date.now() < this.inputSettleUntil) return this.snapshot()
    if (!this.candidates().length) await this.detect()
    let success = 0
    for (const control of controls) {
      if (this.externalPowerOff && !duringControl) return this.snapshot()
      if (this.activeDisplay()?.transport === "internal-panel" && control === "input") continue
      if (control === "input" && this.selectedInputTarget?.displayId === this.activeDisplayId()) continue
      const activeInput = this.inputDetection.get(this.activeDisplayId())
      if (control === "input" && activeInput?.selectOnly) {
        if (activeInput.current) this.lastStatus.input = activeInput.current
        continue
      }
      if (this.pendingControls && !duringControl) return this.snapshot()
      try {
        const value = duringControl ? await this.readWithFallback(control) : await this.readStable(control)
        if (control === "brightness" && typeof value === "number") this.lastStatus.brightness = value
        else if (control === "volume" && typeof value === "number") this.lastStatus.volume = value
        else if (control === "mute" && typeof value === "boolean") this.lastStatus.mute = value
        else if (control === "input" && isInput(value) && (duringControl || !this.pendingControls)) this.recordInputReadback(value)
        success++
      } catch { /* A display can expose only a subset of DDC/CI VCP features. */ }
    }
    if (!success) {
      this.statusReady = false
      await this.detect(true)
      throw new Error("未检测到可用的显示器控制通道")
    }
    this.statusReady = true
    return { ...this.lastStatus }
  }

  status(): Promise<MonitorStatus> {
    return this.enqueue(() => this.passive(() => this.readStatus()))
  }

  snapshot(): MonitorStatus {
    return { ...this.lastStatus }
  }

  statusSnapshot(): MonitorStatus {
    return this.snapshot()
  }

  scheduleDisplayRefresh(): void {
    clearTimeout(this.topologyTimer)
    if (this.externalPowerOff) return
    this.topologyTimer = setTimeout(() => {
      if (this.externalPowerOff) return
      if (this.controlsActive()) return this.scheduleDisplayRefresh()
      void this.enqueue(() => this.passive(async () => {
        if (this.externalPowerOff || this.controlsActive()) return
        await this.refreshDisplayTopology()
        if (!this.statusReady && this.candidates().length) await this.readStatus()
      })).catch(() => undefined)
    }, 450)
    this.topologyTimer.unref()
  }

  stopBackgroundStatus(): void {
    clearInterval(this.backgroundTimer)
    clearTimeout(this.topologyTimer)
    this.backgroundTimer = undefined
  }

  startBackgroundStatus(intervalMs = 5000, fullIntervalMs = 30000): void {
    if (this.backgroundTimer) return
    void this.enqueue(() => this.passive(() => this.readStatus())).catch(() => undefined)
    let elapsed = 0
    this.backgroundTimer = setInterval(() => {
      elapsed += intervalMs
      if (this.externalPowerOff || this.backgroundPending || this.controlsActive()) return
      const readFull = elapsed >= fullIntervalMs
      if (readFull) elapsed = 0
      this.backgroundPending = true
      void this.enqueue(() => this.passive(async () => {
        if (this.controlsActive()) return this.snapshot()
        if (readFull) {
          await this.ensureInputTopology()
          await this.refreshInputDetection(true)
        }
        return readFull ? this.readStatus() : this.readFastStatus()
      }))
        .catch(() => undefined)
        .finally(() => { this.backgroundPending = false })
    }, intervalMs)
  }

  private async readFastStatus(): Promise<MonitorStatus> {
    if (this.externalPowerOff || Date.now() < this.inputSettleUntil) return this.snapshot()
    // Reconcile the first idle poll after an input write instead of leaving
    // the requested source on screen until the next full 30-second sweep.
    if (this.inputSettleUntil && !this.pendingControls) {
      this.inputSettleUntil = 0
      try {
        const input = await this.readStable("input")
        if (!this.pendingControls && isInput(input)) this.recordInputReadback(input)
      } catch { /* Switching away can temporarily take the DDC path offline. */ }
      if (this.pendingControls || this.externalPowerOff) return this.snapshot()
    }
    const value = await this.readStable("brightness")
    if (typeof value === "number") this.lastStatus.brightness = value
    this.statusReady = true
    return { ...this.lastStatus }
  }

  hasStatus(): boolean {
    return this.statusReady
  }

  private controlsActive(): boolean {
    return this.pendingControls > 0 || Date.now() - this.lastControlAt < 2000 || Date.now() < this.inputSettleUntil
  }

  private recentlyReachable(): boolean {
    return this.transport !== "unavailable" && this.transportFailures === 0 &&
      Date.now() - this.lastTransportSuccessAt < 5000
  }

  private async checkReachable(): Promise<boolean> {
    if (this.externalPowerOff) return true
    if (this.recentlyReachable()) return true
    // Reuse the working route; forced discovery used to add a probe before
    // another two reads on every heartbeat reachability check.
    if (this.candidates().length) {
      try {
        const value = await this.readWithFallback("brightness")
        if (typeof value === "number") this.lastStatus.brightness = value
        return true
      } catch {
        if (this.controlsActive()) return false
        // A reconnect may change the available adapter or profile.
      }
    }
    await this.detect(true)
    for (const transport of this.candidates()) {
      try {
        const first = await this.read("brightness", transport)
        await new Promise((resolve) => setTimeout(resolve, 80))
        const second = await this.read("brightness", transport)
        if (!this.valuesMatch("brightness", first, second)) continue
        this.selectTransport(transport)
        return true
      } catch { /* Only the Desktop on the active display input is eligible. */ }
    }
    return false
  }

  reachable(): Promise<boolean> {
    if (this.externalPowerOff) return Promise.resolve(true)
    if (this.recentlyReachable()) return Promise.resolve(true)
    return this.enqueue(() => this.checkReachable())
  }

  private async write(control: ControlName, value: ControlRequest["value"], transport: MonitorTransport): Promise<void> {
    if (transport === "internal-panel") {
      if (control === "input") throw new Error("内屏不支持切换输入源")
      await this.set("internal-panel", this.vcp(control), control === "mute" ? (value ? 1 : 2) : value as number)
      return
    }
    if (transport === "video-ddc" && this.profile?.ddc) {
      if ((control === "brightness" || control === "volume") && typeof value === "number") await this.set("native-ddc", this.vcp(control), value)
      else if (control === "mute" && typeof value === "boolean") await this.set("native-ddc", this.vcp(control), value ? 1 : 2)
      else if (control === "input" && isInput(value)) await this.set("native-ddc", this.vcp(control), Number(this.profile.ddc.inputWriteValues[value]))
      else throw new Error("DDC/CI 控制值无效")
      return
    }
    if (transport === "usb-hid-ddc" && this.profile?.usbHid) {
      if (control === "input" && isInput(value) && this.profile.usbHid.inputWriteMode === "vendor-private") {
        await this.sidecar({ operation: "input", transport: "lg-hid-ddc", source: value })
      }
      else if (control === "input" && isInput(value) && this.profile.usbHid.inputWriteValues) {
        await this.set("lg-hid-ddc", this.profile.usbHid.vcp.input, this.profile.usbHid.inputWriteValues[value])
      }
      else if (control === "mute" && typeof value === "boolean") await this.set("lg-hid-ddc", this.profile.usbHid.vcp.mute, value ? 1 : 2)
      else if ((control === "brightness" || control === "volume") && typeof value === "number") await this.set("lg-hid-ddc", this.profile.usbHid.vcp[control], value)
      else throw new Error("DDC/CI 控制值无效")
      return
    }
    throw new Error("DDC/CI 承载路径不可用")
  }

  private async applyControl(request: ControlRequest, source: ControlSource, sequence?: number): Promise<MonitorStatus> {
    const { control, value } = request
    if ((control === "brightness" || control === "volume") && (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100)) throw new Error("数值控制必须是 0–100 的整数")
    if (control === "mute" && typeof value !== "boolean") throw new Error("静音值无效")
    if (control === "input" && !isControlTarget(value)) throw new Error("控制源无效")
    const operation = ++this.controlSequence
    const startedAt = Date.now()
    this.logger?.info("control.request", {
      operation, source, control, requested: String(value), final: request.final !== false,
      profile: this.profile?.id,
    })
    if (control === "input" && isControlTarget(value)) {
      if (this.externalPowerOff && value !== "internal") throw inputFailure("asleep")
      await this.ensureInputTopology()
      if (value !== "internal" && this.displays.some(display => display.transport !== "internal-panel" && !this.inputDetection.has(display.id))) {
        await this.refreshInputDetection()
      }
      if (sequence !== undefined && this.latestControl.get("input") !== sequence) return this.snapshot()
      const target = this.resolveInputTarget(value)
      const selected = this.displays.find(display => display.id === target.displayId)
      if (target.action === "unavailable") throw inputFailure(target.reason ?? "no-device")
      if (target.displayId === this.activeDisplayId() && value === this.lastStatus.input &&
          Date.now() < this.inputSettleUntil) return this.snapshot()
      if (selected && this.activeDisplayId() !== selected.id) {
        // Commands queued after a shortcut follow its destination. Explicit
        // dropdown changes still invalidate commands for the previous screen.
        this.activateDisplay(selected, false)
        if (!this.candidates().length) await this.detect(true, this.displays, false)
      } else if (!this.profile || !(target.action === "select-display" ? this.candidates() : this.inputRoutes()).length) {
        await this.detect(true, this.displays, false)
      }
      if (target.action === "select-display" && selected) {
        if (!this.candidates().length) throw new Error(value === "internal" ? "笔记本内屏控制不可用" : "目标显示器控制不可用，请检查连接")
        if (value !== "internal" && this.inputDetection.get(selected.id)?.selectOnly) this.selectedInputTarget = { displayId: selected.id, input: value }
        if (!this.statusReady) await this.readStatus(true)
        this.lastStatus.input = value
        this.logger?.info("control.target_selected", { source, input: value, display: selected.id, displayName: selected.name })
        return this.snapshot()
      }
      this.selectedInputTarget = undefined
      if (!this.inputRoutes().length) throw new Error("外接显示器控制不可用")
    }
    const knownInputRoute = control === "input" ? this.inputRoutes() : this.candidates()
    if (knownInputRoute.length) {
      this.logger?.info("control.route_reused", {
        operation, control, transport: knownInputRoute[0], display: this.display, profile: this.profile?.id,
      })
    } else {
      try {
        await this.detect()
      } catch (error) {
        const failure = error instanceof Error ? error : new Error("显示器检测失败")
        this.logger?.error("control.failed", {
          operation, source, control, requested: String(value), stage: "detection",
          durationMs: Date.now() - startedAt, error: failure.message,
        })
        throw failure
      }
    }
    let lastError: unknown
    const routes = control === "input" ? this.inputRoutes() : this.candidates()
    for (const transport of routes) {
      const routeStartedAt = Date.now()
      this.logger?.info("control.route_attempt", {
        operation, control, transport, display: this.display, profile: this.profile?.id,
      })
      try {
        const preview = this.lastPreview
        const reusePreview = request.final !== false && (control === "brightness" || control === "volume") &&
          preview?.control === control && preview.value === value && preview.source === source &&
          preview.transport === transport && Date.now() - preview.at < 2000 && this.lastStatus[control] === value
        this.lastPreview = undefined
        if (control === "input" && sequence !== undefined && this.latestControl.get("input") !== sequence) return this.snapshot()
        if (!reusePreview) await this.write(control, value, transport)
        if (control === "input") this.inputSettleUntil = Date.now() + 2000
        this.selectTransport(transport)
        let confirmed = value
        let verification: "skipped" | "matched" | "unavailable" | "mismatch" =
          request.final === false || control === "input" ? "skipped" : "unavailable"
        if (request.final !== false && control !== "input") {
          try {
            const first = await this.read(control, transport)
            if (this.valuesMatch(control, first, value)) {
              confirmed = first
              verification = "matched"
            }
            else {
              await new Promise((resolve) => setTimeout(resolve, 80))
              const second = await this.read(control, transport)
              if (this.valuesMatch(control, first, second) && this.valuesMatch(control, second, value)) {
                confirmed = second
                verification = "matched"
              } else {
                verification = "mismatch"
                this.logger?.warn("control.readback_mismatch", {
                  operation, control, transport, requested: String(value), first: String(first), second: String(second),
                })
                throw new Error("显示器回读值与写入值不一致")
              }
            }
          }
          catch (error) {
            if (verification === "mismatch") throw error
            this.logger?.warn("control.readback_failed", {
              operation, control, transport, error: error instanceof Error ? error.message : "unknown",
            })
          }
        }
        if (control === "brightness" && typeof confirmed === "number") this.lastStatus.brightness = confirmed
        else if (control === "volume" && typeof confirmed === "number") this.lastStatus.volume = confirmed
        else if (control === "mute" && typeof confirmed === "boolean") this.lastStatus.mute = confirmed
        else if (control === "input" && isInput(confirmed)) {
          this.lastStatus.input = confirmed
          this.lastExternalInput = confirmed
          const detected = this.inputDetection.get(this.activeDisplayId())
          // The write acknowledgement is not a physical connection report.
          // The next VCP read will confirm the input or restore the old one.
          if (detected) detected.current = undefined
        }
        this.trustedControls.add(control)
        this.transportFailures = 0
        if (request.final === false && (control === "brightness" || control === "volume")) {
          this.lastPreview = { control, value, source, transport, at: Date.now() }
        }
        this.logger?.info("control.success", {
          operation, source, control, requested: String(value), confirmed: String(confirmed), transport,
          display: this.display, profile: this.profile?.id, verification, reusedPreview: reusePreview,
          routeDurationMs: Date.now() - routeStartedAt, durationMs: Date.now() - startedAt,
        })
        return { ...this.lastStatus }
      } catch (error) {
        this.lastPreview = undefined
        this.transportFailures++
        lastError = error
        this.logger?.warn("control.route_failed", {
          operation, control, transport, durationMs: Date.now() - routeStartedAt,
          error: error instanceof Error ? error.message : "unknown",
        })
      }
    }
    const failure = lastError instanceof Error ? lastError : new Error("没有可用的 DDC/CI 承载路径")
    this.logger?.error("control.failed", {
      operation, source, control, requested: String(value), durationMs: Date.now() - startedAt, error: failure.message,
    })
    throw failure
  }

  control(request: ControlRequest, source: ControlSource = "internal"): Promise<MonitorStatus> {
    if (request.control === "brightness") {
      // A direct write makes any targeted controller's old preview stale.
      void this.brightnessControllers.get(this.activeDisplayId())?.ready.then(controller => { controller.lastPreview = undefined }).catch(() => undefined)
    }
    const sequence = ++this.requestSequence
    const displayGeneration = this.displayGeneration
    const queuedAt = Date.now()
    this.latestControl.set(request.control, sequence)
    this.inputProbeAbort?.abort()
    this.backgroundAbort?.abort()
    this.pendingControls++
    this.lastControlAt = queuedAt
    return this.enqueue(async () => {
      if (displayGeneration !== this.displayGeneration) return this.snapshot()
      // Keep slider releases, but collapse unstarted input choices and slider
      // previews. An already-started hardware write always completes first.
      if ((request.final === false || request.control === "input") && this.latestControl.get(request.control) !== sequence) {
        return this.snapshot()
      }
      this.logger?.info("control.dequeued", { source, control: request.control, queueMs: Date.now() - queuedAt })
      return this.applyControl(request, source, sequence)
    }).finally(() => {
      this.pendingControls--
      this.lastControlAt = Date.now()
      if (request.control === "input") for (const listener of this.inputChangeListeners) listener()
    })
  }

}
