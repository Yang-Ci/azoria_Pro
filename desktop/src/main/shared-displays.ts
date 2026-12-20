import { readFile } from "node:fs/promises"
import path from "node:path"
import type { InputSource, SharedDisplaySettings, SharedDisplaySnapshot } from "../shared/contracts"
import type { MonitorController } from "./monitor"
import type { LocalLogger } from "./logger"
import { GnomeDisplayPowerBackend, type DisplayLayout, type DisplayPowerBackend } from "./external-displays"
import { writeAtomicJson } from "./atomic-json"

type Recovery = { displayId: string; connector: string; original: DisplayLayout; suspended: DisplayLayout }
const inputs = ["dp1", "hdmi1", "hdmi2", "usbc"]
const hostIcons: Partial<Record<NodeJS.Platform, string>> = { linux: "l", win32: "w", darwin: "m" }
type LearnedInput = { displayId: string; input: InputSource; signature: string }

function settings(value: SharedDisplaySettings): SharedDisplaySettings {
  if (!value || typeof value.enabled !== "boolean" || !Array.isArray(value.displays) || value.displays.length > 16 ||
      value.displays.some(item => !item || typeof item.displayId !== "string" || !item.displayId || item.displayId.length > 128 || ![...inputs, "auto"].includes(item.input)) ||
      new Set(value.displays.map(item => item.displayId)).size !== value.displays.length || value.enabled && !value.displays.length) {
    throw new Error("请选择共享显示器及本机连接的输入口")
  }
  return { enabled: value.enabled, displays: value.displays.map(item => ({ displayId: item.displayId, input: item.input })) }
}

function normalize(layout: DisplayLayout): DisplayLayout {
  if (!layout.groups.length) throw new Error("至少需要保留一块可用屏幕，无法停用最后一块屏幕")
  if (!layout.groups.some(group => group.primary)) layout.groups[0]!.primary = true
  const x = Math.min(...layout.groups.map(group => group.x)), y = Math.min(...layout.groups.map(group => group.y))
  for (const group of layout.groups) { group.x -= x; group.y -= y }
  return layout
}

export function suspendDisplay(layout: DisplayLayout, connector: string): DisplayLayout {
  const next = structuredClone(layout)
  next.groups = next.groups.flatMap(group => {
    group.monitors = group.monitors.filter(monitor => monitor.connector !== connector)
    return group.monitors.length ? [group] : []
  })
  return compactDisconnected(normalize(next))
}

function bounds(layout: DisplayLayout, group: DisplayLayout["groups"][number]) {
  const screen = group.monitors[0]!
  const mode = layout.monitors.find(monitor => monitor.connector === screen.connector)?.modes.find(mode => mode.id === screen.mode)
  const rotated = group.transform % 2 === 1, scale = layout.layoutMode === 2 ? 1 : group.scale
  return { x: group.x, y: group.y, width: Math.round(((rotated ? mode?.height : mode?.width) || 1920) / scale),
    height: Math.round(((rotated ? mode?.width : mode?.height) || 1080) / scale) }
}

function compactDisconnected(layout: DisplayLayout): DisplayLayout {
  const remaining = new Set(layout.groups)
  const components: DisplayLayout["groups"][] = []
  while (remaining.size) {
    const component = [remaining.values().next().value!]
    remaining.delete(component[0]!)
    for (let index = 0; index < component.length; index++) {
      const a = bounds(layout, component[index]!)
      for (const candidate of remaining) {
        const b = bounds(layout, candidate)
        const adjacent = (a.x + a.width === b.x || b.x + b.width === a.x) && Math.max(a.y, b.y) < Math.min(a.y + a.height, b.y + b.height) ||
          (a.y + a.height === b.y || b.y + b.height === a.y) && Math.max(a.x, b.x) < Math.min(a.x + a.width, b.x + b.width)
        if (adjacent) { component.push(candidate); remaining.delete(candidate) }
      }
    }
    components.push(component)
  }
  if (components.length < 2) return layout
  // Removing a bridge screen can leave disconnected desktop regions, which
  // Mutter rejects. Keep each remaining region's internal arrangement intact.
  let edge = 0
  for (const component of components) {
    const x = Math.min(...component.map(group => group.x)), y = Math.min(...component.map(group => group.y))
    for (const group of component) { group.x += edge - x; group.y -= y }
    edge = Math.max(...component.map(group => { const rect = bounds(layout, group); return rect.x + rect.width }))
  }
  return layout
}

function rightEdge(layout: DisplayLayout): number {
  return Math.max(0, ...layout.groups.map(group => { const rect = bounds(layout, group); return rect.x + rect.width }))
}

function osConnector(layout: DisplayLayout, connector: string | undefined): string | undefined {
  // Kernel DRM uses HDMI-A-1 where GNOME's X11 backend uses HDMI-1.
  const canonical = (name: string) => name.replace(/^HDMI-[AB]-/, "HDMI-")
  const matches = layout.monitors.filter(monitor => connector && canonical(monitor.connector) === canonical(connector))
  return matches.length === 1 ? matches[0]!.connector : undefined
}

function layoutWithoutPositions(layout: DisplayLayout): string {
  return JSON.stringify(layout.groups.map(group => ({
    scale: group.scale, transform: group.transform, primary: group.primary,
    monitors: [...group.monitors].sort((a, b) => a.connector.localeCompare(b.connector)),
  })).sort((a, b) => a.monitors[0]!.connector.localeCompare(b.monitors[0]!.connector)))
}

export function restoreDisplay(current: DisplayLayout, recovery: Recovery): DisplayLayout {
  // Preserve added/removed screens and changed modes. GNOME can reposition the
  // remaining screens as the shared input reconnects, before we restore it.
  // Those transient positions must not replace the saved desktop arrangement.
  if (current.groups.some(group => group.monitors.some(monitor => monitor.connector === recovery.connector))) {
    if (current.layoutMode === recovery.original.layoutMode && layoutWithoutPositions(current) === layoutWithoutPositions(recovery.original)) {
      return { ...structuredClone(current), groups: structuredClone(recovery.original.groups) }
    }
    return current
  }
  const group = recovery.original.groups.find(group => group.monitors.some(monitor => monitor.connector === recovery.connector))
  if (!group || !current.monitors.some(monitor => monitor.connector === recovery.connector)) throw new Error("共享显示器尚未重新连接，请稍后恢复")
  const next = structuredClone(current)
  if (current.layoutMode === recovery.suspended.layoutMode && layoutWithoutPositions(current) === layoutWithoutPositions(recovery.suspended)) {
    next.groups = structuredClone(recovery.original.groups)
  } else {
    const mirrored = next.groups.find(candidate => candidate.monitors.some(monitor => group.monitors.some(saved => saved.connector === monitor.connector)))
    const monitor = structuredClone(group.monitors.find(monitor => monitor.connector === recovery.connector)!)
    if (mirrored) mirrored.monitors.push(monitor)
    else next.groups.push({ ...group, x: rightEdge(current), y: 0, primary: false, monitors: [monitor] })
  }
  return compactDisconnected(normalize(next))
}

function validLayout(value: DisplayLayout): boolean {
  return !!value && Array.isArray(value.monitors) && value.monitors.length <= 64 &&
    value.monitors.every(monitor => typeof monitor.connector === "string" && Array.isArray(monitor.modes)) &&
    Array.isArray(value.groups) && value.groups.length > 0 && value.groups.length <= 64 &&
    value.groups.every(group => Number.isFinite(group.x) && Number.isFinite(group.y) && Number.isFinite(group.scale) && group.scale > 0 &&
      Number.isInteger(group.transform) && typeof group.primary === "boolean" && Array.isArray(group.monitors) &&
      group.monitors.length > 0 && group.monitors.every(monitor => typeof monitor.connector === "string" && typeof monitor.mode === "string"))
}

export class SharedDisplayManager {
  private state: SharedDisplaySettings = { enabled: false, displays: [] }
  private recoveries: Recovery[] = []
  private learned: LearnedInput[] = []
  private supported = false
  private error: string | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private syncing?: Promise<void>
  private timer?: NodeJS.Timeout
  private stopInputListener?: () => void
  private readonly observedInputs = new Map<string, LearnedInput>()
  private observationPending = false
  private lastObservationAt = 0
  private readonly filename: string

  constructor(directory: string, private readonly monitor: MonitorController,
    private readonly backend: DisplayPowerBackend = new GnomeDisplayPowerBackend(),
    private readonly powerOff: () => boolean = () => false, private readonly logger?: LocalLogger) {
    this.filename = path.join(directory, "shared-displays.json")
  }

  async initialize(): Promise<void> {
    try {
      const value = JSON.parse(await readFile(this.filename, "utf8"))
      const loaded = settings(value)
      if (!Array.isArray(value.recoveries) || value.recoveries.length > 16 || value.recoveries.some((item: Recovery) =>
        !item || typeof item.displayId !== "string" || typeof item.connector !== "string" ||
        !validLayout(item.original) || !validLayout(item.suspended))) throw new Error("共享显示器恢复配置无效")
      this.state = loaded
      this.recoveries = value.recoveries
      this.learned = Array.isArray(value.learned) ? value.learned.filter((item: LearnedInput) => item &&
        typeof item.displayId === "string" && inputs.includes(item.input) && typeof item.signature === "string").slice(0, 16) : []
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.error = "共享屏幕配置读取失败，原文件已保留"
    }
    try { await this.backend.capture(); this.supported = true } catch { /* The settings UI reports unsupported desktops. */ }
  }

  snapshot(): SharedDisplaySnapshot {
    return structuredClone({ ...this.state, supported: this.supported, suspendedDisplayIds: this.recoveries.map(item => item.displayId),
      learnedInputs: this.learned.filter(item => item.signature === this.signature(item.displayId)).map(({ displayId, input }) => ({ displayId, input })), error: this.error })
  }

  // Unknown ports are omitted from the Touch's accumulated map ('-' on the wire).
  touchInputIcons(targets = this.monitor.controlState().targets): string {
    const icons = ["-", "-", "-", "-"]
    const os = hostIcons[process.platform]
    const shared = this.snapshot()
    for (const target of targets) {
      const index = inputs.indexOf(target.input)
      if (index < 0 || !target.displayId) continue
      const mapping = shared.enabled && shared.displays.find(item => item.displayId === target.displayId)
      const mappedInput = mapping && (mapping.input === "auto"
        ? shared.learnedInputs.find(item => item.displayId === target.displayId)?.input : mapping.input)
      const observed = this.observedInputs.get(target.displayId)
      const observedInput = observed && observed.signature === this.signature(target.displayId) ? observed.input : undefined
      if (os && (mappedInput || observedInput) === target.input) icons[index] = os
      else if (!mapping && this.monitor.isDirectDisplayTarget(target)) icons[index] = "d"
    }
    return icons.join("")
  }

  start(): void {
    if (this.timer) return
    this.stopInputListener = this.monitor.onInputChange(() => { void this.sync() })
    this.timer = setInterval(() => { void this.sync() }, 1000)
    void this.sync()
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; this.stopInputListener?.(); this.stopInputListener = undefined }
  private serial<T>(work: () => Promise<T>): Promise<T> { const result = this.queue.then(work); this.queue = result.catch(() => undefined); return result }
  private persist(): Promise<void> { return writeAtomicJson(this.filename, { ...this.state, recoveries: this.recoveries, learned: this.learned }) }

  private signature(displayId: string): string {
    const display = this.monitor.displaySummaries().find(item => item.id === displayId)
    return display ? JSON.stringify([display.name, display.connector, display.connectionType]) : ""
  }

  // A real local click on this screen is evidence that the user can see this
  // host's video. Merely retaining EDID or reading VCP 0x60 is not such evidence.
  observeInteraction(point: { x: number; y: number; displayName?: string }): Promise<void> {
    if (this.observationPending || Date.now() - this.lastObservationAt < 1000) return Promise.resolve()
    this.observationPending = true
    this.lastObservationAt = Date.now()
    return this.serial(async () => {
      if (this.powerOff()) return
      const displays = this.monitor.displaySummaries()
      const matching = point.displayName === undefined ? [] : displays.filter(display =>
        [display.model?.trim(), display.name.trim()].some(name => name && name.toLowerCase() === point.displayName!.trim().toLowerCase()))
      // Electron and Mutter use different coordinate units under X11 scaling.
      // Prefer the actual screen's model label; ambiguous labels are not proof.
      if (point.displayName !== undefined && matching.length !== 1) return
      const candidates = this.state.displays.filter(mapping => mapping.input === "auto" &&
        (point.displayName === undefined || matching[0]!.id === mapping.displayId))
      // Icon learning also works without GNOME display handoff. Only a click
      // on a uniquely identified external display can confirm this host's port.
      if (!this.supported || !this.state.enabled || !candidates.length) {
        const display = matching[0]
        if (matching.length === 1 && display && display.transport !== "internal-panel") {
          const input = await this.monitor.readDisplayInput(display.id, true)
          if (input) this.observedInputs.set(display.id, { displayId: display.id, input, signature: this.signature(display.id) })
        }
        return
      }
      const layout = await this.backend.capture()
      for (const mapping of candidates) {
        const connector = osConnector(layout, displays.find(item => item.id === mapping.displayId)?.connector)
        const group = layout.groups.find(group => group.monitors.some(monitor => monitor.connector === connector))
        const modeId = group?.monitors.find(monitor => monitor.connector === connector)?.mode
        const mode = layout.monitors.find(monitor => monitor.connector === connector)?.modes.find(mode => mode.id === modeId)
        if (!group || group.monitors.length !== 1 || !mode?.width || !mode.height) continue
        const rotated = group.transform % 2 === 1
        const width = (rotated ? mode.height : mode.width) / (layout.layoutMode === 2 ? 1 : group.scale)
        const height = (rotated ? mode.width : mode.height) / (layout.layoutMode === 2 ? 1 : group.scale)
        if (point.displayName === undefined && (point.x < group.x || point.x >= group.x + width || point.y < group.y || point.y >= group.y + height)) continue
        const input = await this.monitor.readDisplayInput(mapping.displayId, true)
        if (!input) continue
        if (this.learned.some(item => item.displayId === mapping.displayId && item.input === input && item.signature === this.signature(mapping.displayId))) continue
        const previous = this.learned
        this.learned = [...previous.filter(item => item.displayId !== mapping.displayId),
          { displayId: mapping.displayId, input, signature: this.signature(mapping.displayId) }]
        try { await this.persist() } catch (error) { this.learned = previous; throw error }
        this.logger?.info("shared_display.learned", { display: mapping.displayId, connector, input })
      }
    }).catch(error => { this.error = error instanceof Error ? error.message : "输入口自动识别失败" }).finally(() => { this.observationPending = false })
  }

  save(value: SharedDisplaySettings): Promise<SharedDisplaySnapshot> {
    const next = settings(value)
    return this.serial(async () => {
      if (next.enabled && !this.supported) throw new Error("共享屏幕自动交接目前需要 Ubuntu / GNOME 桌面")
      const displays = this.monitor.displaySummaries()
      for (const item of next.displays) {
        const display = displays.find(display => display.id === item.displayId)
        if (next.enabled && (!display?.connector || display.transport === "internal-panel")) throw new Error("请选择已连接、支持输入源切换的外接显示器")
      }
      // Reconfiguration restores previous suspensions first, while the old
      // mapping and its recovery data are still intact.
      await this.restoreNow()
      const previous = this.state
      this.state = next
      try { await this.persist() } catch (error) { this.state = previous; throw error }
      this.error = null
      return this.snapshot()
    })
  }

  restore(): Promise<SharedDisplaySnapshot> {
    return this.serial(async () => {
      await this.restoreNow()
      const previous = this.state
      this.state = { ...this.state, enabled: false }
      try { await this.persist() } catch (error) { this.state = previous; throw error }
      this.error = null
      return this.snapshot()
    })
  }

  private async restoreOne(recovery: Recovery): Promise<void> {
    await this.monitor.coordinateBrightness(async () => {
      if (this.powerOff()) throw new Error("请先恢复外接屏电源，再恢复共享显示器")
      const current = await this.backend.capture()
      await this.backend.restore(restoreDisplay(current, recovery))
      const previous = this.recoveries
      this.recoveries = previous.filter(item => item !== recovery)
      try { await this.persist() } catch (error) { this.recoveries = previous; throw error }
      this.logger?.info("shared_display.restored", { display: recovery.displayId, connector: recovery.connector })
    })
  }

  private async restoreNow(): Promise<void> {
    for (const recovery of [...this.recoveries].reverse()) await this.restoreOne(recovery)
  }

  sync(): Promise<void> {
    this.syncing ??= this.serial(async () => {
      if (!this.supported || this.powerOff()) return
      if (!this.state.enabled) { if (this.recoveries.length) await this.restoreNow(); return }
      for (const mapping of this.state.displays) {
        const localInput = mapping.input === "auto" ? this.learned.find(item => item.displayId === mapping.displayId &&
          item.signature === this.signature(mapping.displayId))?.input : mapping.input
        if (!localInput) continue
        const input = await this.monitor.readDisplayInput(mapping.displayId)
        if (!input || this.powerOff()) continue
        const recovery = this.recoveries.find(item => item.displayId === mapping.displayId)
        if (input === localInput) { if (recovery) await this.restoreOne(recovery); continue }
        if (recovery) {
          const observed = await this.backend.capture()
          if (!observed.groups.some(group => group.monitors.some(monitor => monitor.connector === recovery.connector))) continue
        }
        await this.monitor.coordinateBrightness(async () => {
          if (this.powerOff()) return
          const current = await this.backend.capture()
          const connector = recovery?.connector || osConnector(current, this.monitor.displaySummaries().find(item => item.id === mapping.displayId)?.connector)
          if (!connector || !current.groups.some(group => group.monitors.some(monitor => monitor.connector === connector))) return
          const suspended = suspendDisplay(current, connector)
          if (!recovery) {
            this.recoveries.push({ displayId: mapping.displayId, connector, original: current, suspended })
            // Save before changing the OS, including when the app is interrupted.
            try { await this.persist() } catch (error) { this.recoveries.pop(); throw error }
          }
          await this.backend.restore(suspended)
          // The compositor can normalize positions and scaling while applying
          // this layout. Compare against what it actually kept when restoring,
          // rather than mistaking that normalization for a user rearrangement.
          const applied = await this.backend.capture()
          const saved = this.recoveries.find(item => item.displayId === mapping.displayId)
          if (saved && !applied.groups.some(group => group.monitors.some(monitor => monitor.connector === connector))) {
            saved.suspended = applied
            await this.persist()
          }
          this.logger?.info("shared_display.suspended", { display: mapping.displayId, connector, input, localInput })
        })
      }
      this.error = null
    }).catch(error => {
      this.error = error instanceof Error ? error.message : "共享屏幕交接失败"
      this.logger?.warn("shared_display.failed", { error: this.error })
    }).finally(() => { this.syncing = undefined })
    return this.syncing
  }
}
