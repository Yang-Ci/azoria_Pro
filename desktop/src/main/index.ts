import { createHmac } from "node:crypto"
import path from "node:path"
import { execFile } from "node:child_process"
import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, Notification, powerMonitor, safeStorage, screen, Tray, type OpenDialogOptions } from "electron"
import { gallerySong, type ControlRequest, type MusicSnapshot } from "../shared/contracts"
import type { ApiProviderInput } from "../shared/usage"
import { loadConfig, saveDisplayPreference } from "./config"
import { DiagnosticsController } from "./diagnostics"
import { TouchManager } from "./touch"
import { LanController } from "./lan"
import { LocalLogger } from "./logger"
import { MonitorController } from "./monitor"
import { WallpaperManager } from "./wallpaper"
import { MiniPlayerWindow } from "./mini-player"
import { MusicHistory } from "./music-history"
import { EdgeGallery } from "./edge-gallery"
import { upcomingTracks } from "./music-queue"
import { MusicManager } from "./music"
import { MusicCoverCache } from "./music-cover-cache"
import { TouchSleepManager } from "./touch-sleep"
import { DisplayPowerManager } from "./display-power"
import { SharedDisplayManager } from "./shared-displays"
import { systemIdleSeconds } from "./system-idle"
import { PowerDataService } from "./power-data"
import { TouchRotationManager } from "./touch-rotation"
import { CodexQuotaService } from "./codex-quota"
import { UsageProviderStore } from "./usage-provider-store"
import { ApiUsageService } from "./api-usage"
import { TouchUsageService } from "./touch-usage"
import { BrightnessLinkManager } from "./brightness-link"
import { ComputerStatsService } from "./computer"
import { DesktopPreferencesManager } from "./desktop-preferences"
import { DesktopLifecycle } from "./desktop-lifecycle"
import { TouchMemories } from "./touch-memories"
import { IslandWindow } from "./island"

const isDevelopment = !app.isPackaged
const useFramelessWindow = process.platform !== "darwin"
let tray: Tray | undefined
let preferences: DesktopPreferencesManager | undefined
let windowReady = false
let mainWindow: BrowserWindow | undefined
const lifecycle = new DesktopLifecycle(message => {
  showWindow()
  mainWindow?.webContents.send("desktop:message", message)
})

function appIconPath(): string {
  return isDevelopment
    ? path.join(app.getAppPath(), "desktop/assets/icon.png")
    : path.join(process.resourcesPath, "assets/icon.png")
}

function showWindow(): void {
  if (!windowReady) return
  const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow()
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

app.setName("YangCi")
if (process.platform === "linux") app.setDesktopName("azoria-desktop.desktop")
const hasInstanceLock = app.requestSingleInstanceLock()
if (!hasInstanceLock) app.quit()
app.on("second-instance", () => {
  showWindow()
})
app.on("before-quit", event => lifecycle.beforeQuit(event))
lifecycle.onQuit(() => { preferences?.dispose(); tray?.destroy(); tray = undefined })
for (const option of [
  "disable-component-update",
  "disable-client-side-phishing-detection",
  "disable-sync",
  "metrics-recording-only",
  "no-first-run",
]) app.commandLine.appendSwitch(option)

function createWindow(): BrowserWindow {
  let bluetoothCallback: ((deviceId: string) => void) | undefined
  let bluetoothTimeout: ReturnType<typeof setTimeout> | undefined

  const finishBluetoothSelection = (deviceId: string) => {
    if (bluetoothTimeout) clearTimeout(bluetoothTimeout)
    bluetoothTimeout = undefined
    const callback = bluetoothCallback
    bluetoothCallback = undefined
    callback?.(deviceId)
  }

  const window = new BrowserWindow({
    show: !(process.argv.includes("--hidden") && tray),
    icon: appIconPath(),
    width: 1180,
    height: 780,
    minWidth: 880,
    minHeight: 640,
    backgroundColor: "#000000",
    ...(useFramelessWindow
      ? { frame: false }
      : { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 18, y: 18 } }),
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Touch BLE requests are polled by the renderer even while in the tray.
      backgroundThrottling: false,
    },
  })
  mainWindow = window
  if (useFramelessWindow) {
    window.removeMenu()
    const reportState = () => window.webContents.send("desktop:maximized", window.isMaximized())
    window.on("maximize", reportState)
    window.on("unmaximize", reportState)
    window.webContents.on("did-finish-load", reportState)
  }
  window.on("close", (event) => {
    if (lifecycle.blockClose(event)) return
    if (!lifecycle.quitting && tray && preferences?.snapshot().closeToTray) { event.preventDefault(); window.hide() }
  })
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
  if (isDevelopment) {
    window.webContents.on("console-message", (details) => {
      if (details.message.startsWith("AZORIA_BLE_")) console.log(`[renderer:${details.level}] ${details.message}`)
    })
  }
  window.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith("file:") && !url.startsWith("http://localhost:")) event.preventDefault()
  })
  window.webContents.on("select-bluetooth-device", (event, devices, callback) => {
    event.preventDefault()
    bluetoothCallback = callback
    if (isDevelopment) {
      const names = devices.map((candidate) => candidate.deviceName || "(unnamed)").join(",")
      console.log(`[bluetooth] candidates=${names || "none"}`)
    }
    const device = devices.find((candidate) => candidate.deviceName.toLowerCase().includes("azoria"))
    if (device) {
      finishBluetoothSelection(device.deviceId)
      return
    }
    bluetoothTimeout ??= setTimeout(() => finishBluetoothSelection(""), 12_000)
  })
  window.on("closed", () => {
    if (bluetoothTimeout) clearTimeout(bluetoothTimeout)
    bluetoothTimeout = undefined
    bluetoothCallback = undefined
    if (mainWindow === window) mainWindow = undefined
    if (!lifecycle.quitting && process.platform !== "darwin") app.quit()
  })
  if (isDevelopment && process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void window.loadFile(path.join(__dirname, "../renderer/index.html"))
  }
  return window
}

if (hasInstanceLock) void app.whenReady().then(async () => {
  let config
  try { config = await loadConfig(app.getPath("userData")) }
  catch (error) {
    dialog.showErrorBox("YangCi 无法加载本机配置", error instanceof Error ? error.message : String(error))
    app.quit()
    return
  }
  app.setAppLogsPath()
  const logger = new LocalLogger(app.getPath("logs"))
  await logger.initialize().catch(() => undefined)
  const startupStartedAt = Date.now()
  const measureStartup = async <T>(stage: string, operation: () => Promise<T>): Promise<T> => {
    const startedAt = Date.now()
    try {
      const result = await operation()
      logger.info("desktop.startup_stage", { stage, durationMs: Date.now() - startedAt })
      return result
    } catch (error) {
      logger.error("desktop.startup_stage_failed", {
        stage,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }
  const monitor = new MonitorController(
    config.display,
    path.resolve(app.getAppPath(), "desktop/profiles"),
    path.join(app.getPath("userData"), "monitor-profiles"),
    isDevelopment
      ? path.resolve(app.getAppPath(), "sidecar/target/release", process.platform === "win32" ? "azoria-ddc-sidecar.exe" : "azoria-ddc-sidecar")
      : path.join(process.resourcesPath, "sidecar", process.platform === "win32" ? "azoria-ddc-sidecar.exe" : "azoria-ddc-sidecar"),
    logger,
  )
  await measureStartup("monitor", () => monitor.initialize())
  const initialConnection = monitor.connectionSnapshot()
  if (initialConnection.displayId !== config.display) {
    await saveDisplayPreference(app.getPath("userData"), initialConnection.displayId)
  }
  monitor.startBackgroundStatus()
  const refreshDisplays = () => monitor.scheduleDisplayRefresh()
  screen.on("display-added", refreshDisplays)
  screen.on("display-removed", refreshDisplays)
  lifecycle.onQuit(() => {
    screen.off("display-added", refreshDisplays)
    screen.off("display-removed", refreshDisplays)
    monitor.stopBackgroundStatus()
  })
  const sidecarBinary = isDevelopment
    ? path.resolve(app.getAppPath(), "sidecar/target/release", process.platform === "win32" ? "azoria-ddc-sidecar.exe" : "azoria-ddc-sidecar")
    : path.join(process.resourcesPath, "sidecar", process.platform === "win32" ? "azoria-ddc-sidecar.exe" : "azoria-ddc-sidecar")
  const brightnessLink = new BrightnessLinkManager(app.getPath("userData"), monitor)
  await measureStartup("brightness-link", () => brightnessLink.initialize())
  const computer = new ComputerStatsService(sidecarBinary)
  computer.start()
  lifecycle.onQuit(() => computer.stop())
  const wallpaper = new WallpaperManager(app.getPath("userData"))
  await measureStartup("wallpaper", () => wallpaper.initialize())
  wallpaper.start()
  lifecycle.onQuit(() => wallpaper.stop())
  const touchSleep = new TouchSleepManager(app.getPath("userData"))
  await measureStartup("touch-sleep", () => touchSleep.initialize())
  const displayPower = new DisplayPowerManager(app.getPath("userData"), touchSleep, monitor, undefined, () => systemIdleSeconds(() => powerMonitor.getSystemIdleTime()), logger)
  await measureStartup("display-power", () => displayPower.initialize())
  displayPower.start()
  lifecycle.onQuit(() => displayPower.stop())
  const sharedDisplays = new SharedDisplayManager(app.getPath("userData"), monitor, undefined, () => displayPower.snapshot().off, logger)
  await measureStartup("shared-displays", () => sharedDisplays.initialize())
  sharedDisplays.start()
  lifecycle.onQuit(() => sharedDisplays.stop())
  const powerData = new PowerDataService()
  const touchRotation = new TouchRotationManager(app.getPath("userData"))
  await measureStartup("touch-rotation", () => touchRotation.initialize())
  const covers = new MusicCoverCache(path.join(app.getPath("userData"), "music-covers-v1"))
  const edgeGallery = new EdgeGallery(isDevelopment ? path.join(app.getAppPath(), "desktop/tools/netease_queue.py")
    : path.join(process.resourcesPath, "tools/netease_queue.py"), covers)
  const music = new MusicManager(
    isDevelopment
      ? path.resolve(app.getAppPath(), "sidecar/target/release", process.platform === "win32" ? "azoria-ddc-sidecar.exe" : "azoria-ddc-sidecar")
      : path.join(process.resourcesPath, "sidecar", process.platform === "win32" ? "azoria-ddc-sidecar.exe" : "azoria-ddc-sidecar"),
    undefined,
    covers,
  )
  const mini = new MiniPlayerWindow(isDevelopment, () => {
    showWindow()
    const contents = mainWindow?.webContents
    if (!contents) return
    const openMusic = () => contents.send("music:open-page")
    if (contents.isLoadingMainFrame()) contents.once("did-finish-load", openMusic)
    else openMusic()
  })
  const musicListeners = new Set<Electron.WebContents>()
  ipcMain.on("music:listen", ({ sender }, enabled) => {
    if (sender !== mainWindow?.webContents && !mini.owns(sender)) return
    if (enabled) musicListeners.add(sender)
    else musicListeners.delete(sender)
  })
  let updateIslandMusic: ((snapshot: MusicSnapshot) => void) | undefined
  const thumbnail = (url: string) => {
    try {
      if (!url.startsWith("data:image/") || url.length > 12 * 1024 * 1024) return ""
      const image = nativeImage.createFromDataURL(url)
      if (image.isEmpty()) return ""
      const { width, height } = image.getSize()
      const extent = Math.max(width, height)
      if (extent <= 1200 && url.startsWith("data:image/jpeg;") && url.length < 2_000_000) return url
      const small = extent <= 1200 ? image : image.resize(width >= height ? { width: 1200 } : { height: 1200 })
      return "data:image/jpeg;base64," + small.toJPEG(94).toString("base64")
    } catch { return "" }
  }
  const history = new MusicHistory(path.join(app.getPath("userData"), "music-history-v1.json"), thumbnail)
  await history.load()
  let currentTrack: MusicSnapshot["track"] = null
  music.startPolling(snapshot => {
    currentTrack = snapshot.track
    history.observe(currentTrack)
    updateIslandMusic?.(snapshot)
    for (const sender of musicListeners) {
      if (sender.isDestroyed()) musicListeners.delete(sender)
      else sender.send("music:update", snapshot)
    }
  })
  ipcMain.handle("music:mini", ({ sender }, action) => {
    if (action === "open" && sender === mainWindow?.webContents) return mini.open()
    return mini.action(sender, action)
  })
  const codexQuota = new CodexQuotaService(app.getPath("userData"))
  const usageProviders = new UsageProviderStore(app.getPath("userData"), {
    available: () => safeStorage.isEncryptionAvailable()
      && (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text"),
    encrypt: (value) => safeStorage.encryptString(value),
    decrypt: (value) => safeStorage.decryptString(value),
  })
  const apiUsage = new ApiUsageService(usageProviders)
  const touchUsage = new TouchUsageService(codexQuota, usageProviders, apiUsage)
  touchUsage.start()
  lifecycle.onQuit(() => touchUsage.stop())
  const memories = new TouchMemories(app.getPath("userData"), config.token)
  await memories.initialize()
  const saveMemory = async (title: string, detail: string) => {
    if (typeof title !== "string" || typeof detail !== "string" || !title.trim()) throw new Error("收藏内容无效")
    const current = wallpaper.info()
    let cover = Buffer.alloc(0)
    if (current) {
      const bitmap = nativeImage.createFromDataURL(await wallpaper.preview(current.sha256)).resize({ width: 80, height: 80 }).toBitmap()
      cover = Buffer.alloc(80 * 80 * 2)
      for (let i = 0; i < 80 * 80; ++i) {
        const offset = i * 4
        cover.writeUInt16LE(((bitmap[offset + 2]! >> 3) << 11) | ((bitmap[offset + 1]! >> 2) << 5) | (bitmap[offset]! >> 3), i * 2)
      }
    }
    await memories.save(title, detail, cover)
  }
  const lan = new LanController(config.desktopId, monitor, wallpaper, music, touchSleep, touchUsage, computer, brightnessLink, touchRotation, displayPower, powerData, sharedDisplays, memories)
  const devices = new TouchManager(config.token,
    path.join(isDevelopment ? path.join(app.getAppPath(), "desktop") : process.resourcesPath, "tools", "touch_update.py"),
    path.join(app.getPath("userData"), "touch-backups"))
  const diagnostics = new DiagnosticsController(logger, monitor, lan)

  const reportAction = async (operation: () => Promise<unknown>, success: string) => {
    let message = success
    try {
      await operation()
      const failures = brightnessLink.snapshot().results.filter(item => item.error)
      if (failures.length) message = `${success}；${failures.length} 块屏幕调整失败，请查看联动面板`
      refreshTray()
    } catch (error) {
      message = error instanceof Error ? error.message : "操作失败"
      logger.error("desktop.action_failed", { error: message })
    }
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send("desktop:message", message)
  }
  const startupAvailable = app.isPackaged && ["win32", "darwin"].includes(process.platform)
  const startupOptions = { path: process.execPath, args: ["--hidden"] }
  const preferencesManager = new DesktopPreferencesManager(app.getPath("userData"), {
    startupAvailable,
    getStartup: () => startupAvailable && app.getLoginItemSettings(startupOptions).openAtLogin,
    setStartup: (enabled) => app.setLoginItemSettings({ ...startupOptions, openAtLogin: enabled }),
    register: (key, action) => globalShortcut.register(key, () => {
      void reportAction(() => action === "nextScene" ? brightnessLink.nextScene() : brightnessLink.adjust(action === "brightnessUp" ? 5 : -5), action === "nextScene" ? "已切换亮度场景" : "亮度已调整")
    }),
    unregister: (key) => globalShortcut.unregister(key),
  })
  preferences = preferencesManager
  await measureStartup("preferences", () => preferencesManager.initialize())
  const touchFollowMode = preferencesManager.snapshot().touchFollowMode
  if (!touchFollowMode) await measureStartup("lan", () => lan.start())
  const requireTouchControl = () => { if (touchFollowMode) throw new Error("跟随模式下无法连接或配置 Touch，请先关闭跟随模式") }
  const islandLevels = () => {
    const connection = monitor.connectionSnapshot()
    return { monitor: monitor.statusSnapshot(), brightnessPending: brightnessLink.adjustingBrightness, monitorName: connection.displayName, monitorAvailable: connection.transport !== "unavailable" && monitor.hasStatus() && !(displayPower.snapshot().off && connection.transport !== "internal-panel") }
  }
  const islandSnapshot = async () => {
    const [musicSnapshot, usage] = await Promise.all([music.snapshot(), touchUsage.snapshot()])
    return { music: musicSnapshot, usage, ...islandLevels(), startAtLogin: preferencesManager.snapshot().startAtLogin }
  }
  const islandMonitor = (control: "brightness" | "volume", value: number) => {
    if (displayPower.snapshot().off && monitor.connectionSnapshot().transport !== "internal-panel") throw new Error("外接屏已熄灭，请先恢复外接屏")
    return brightnessLink.control({ control, value, final: true }, "desktop-ui")
  }
  const island = new IslandWindow(app.getPath("userData"), isDevelopment, { snapshot: islandSnapshot, levels: islandLevels, saveMemory, monitor: islandMonitor, music: request => music.control(request),
    notify: (title, body, sound) => {
      if (tray) tray.displayBalloon({ title, content: body, iconType: "info", noSound: !sound })
      else if (Notification.isSupported()) new Notification({ title, body, silent: !sound }).show()
    },
    setAutostart: enabled => preferencesManager.update({ ...preferencesManager.snapshot(), startAtLogin: enabled }),
    stopped: () => {
      if (!lifecycle.quitting) logger.warn("island.native_stopped", { message: "岛仔进程已退出，已保留信息岛偏好并安排重试" })
    },
  })
  updateIslandMusic = snapshot => island.musicChanged(snapshot)
  function refreshTray(): void {
    if (!tray) return
    const state = brightnessLink.snapshot()
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "打开 YangCi", click: showWindow },
      { label: "迷你播放器", click: () => mini.open() },
      { label: "隐藏到托盘", click: () => mainWindow?.hide() },
      ...(island.supported ? [{ label: "顶部信息岛", type: "checkbox" as const, checked: island.snapshot().enabled, click: () => { void island.update({ ...island.snapshot(), enabled: !island.snapshot().enabled }).then(refreshTray).catch(error => logger.error("island.update_failed", { error: String(error) })) } }] : []),
      ...(island.supported && island.snapshot().enabled && island.snapshot().style === "daozai" ? [{ label: "信息岛设置", click: () => island.openNativeSettings() }] : []),
      { type: "separator" },
      { label: "亮度提高 5 点", click: () => { void reportAction(() => brightnessLink.adjust(5), "亮度已提高") } },
      { label: "亮度降低 5 点", click: () => { void reportAction(() => brightnessLink.adjust(-5), "亮度已降低") } },
      { label: "亮度场景", enabled: state.scenes.length > 0, submenu: state.scenes.map(scene => ({ label: scene.name, type: "radio" as const, checked: state.activeSceneId === scene.id, click: () => { void reportAction(() => brightnessLink.applyScene(scene.id), `已切换到 ${scene.name}`) } })) },
      { type: "separator" }, { label: "退出 YangCi", click: () => app.quit() },
    ]))
  }
  try {
   const image = nativeImage.createFromPath(appIconPath())
    if (image.isEmpty()) throw new Error("托盘图标读取失败")
    tray = new Tray(image.resize({ width: process.platform === "win32" ? 32 : 18, height: process.platform === "win32" ? 32 : 18 }))
    tray.setToolTip("YangCi · 显示器与 Touch 控制")
    tray.on("click", showWindow)
    refreshTray()
    preferences.setTrayAvailable(true)
    logger.info("desktop.tray_ready", { electron: process.versions.electron })
  } catch (error) {
    tray?.destroy(); tray = undefined
    preferences.setTrayAvailable(false)
    logger.error("desktop.tray_failed", { error: error instanceof Error ? error.message : "托盘创建失败" })
  }
  const changedLink = async (operation: () => Promise<unknown>) => { const value = await operation(); refreshTray(); return value }
  ipcMain.handle("island:settings", () => island.snapshot())
  ipcMain.handle("island:update", async (_event, input) => { const value = await island.update(input); refreshTray(); return value })
  const assertIsland = (event: Electron.IpcMainInvokeEvent) => { if (!island.owns(event.sender)) throw new Error("无权访问信息岛接口") }
  ipcMain.handle("island:snapshot", async event => {
    assertIsland(event)
    return islandSnapshot()
  })
  ipcMain.handle("island:save-memory", async (event, title, detail) => { assertIsland(event); await saveMemory(title, detail) })
  ipcMain.handle("island:expand", (event, expanded) => { assertIsland(event); if (typeof expanded !== "boolean") throw new Error("无效状态"); island.setExpanded(expanded) })
  ipcMain.handle("island:music", async (event, action) => { assertIsland(event); if (!["play", "pause", "previous", "next"].includes(action)) throw new Error("无效操作"); await music.control({ action }) })
  ipcMain.handle("island:monitor", async (event, control, value) => { assertIsland(event); if (!["brightness", "volume"].includes(control) || !Number.isInteger(value) || value < 0 || value > 100) throw new Error("无效显示器控制"); await islandMonitor(control, value) })
  ipcMain.handle("island:open-main", event => { assertIsland(event); showWindow() })
  ipcMain.handle("computer:snapshot", () => computer.snapshot())
  ipcMain.on("desktop:window-action", ({ sender }, action) => {
    const win = mainWindow
    if (!useFramelessWindow || !win || win.webContents !== sender) return
    if (action === "minimize") win.minimize()
    if (action === "maximize") win.isMaximized() ? win.unmaximize() : win.maximize()
    if (action === "close") win.close()
    if (action === "state") sender.send("desktop:maximized", win.isMaximized())
  })
  ipcMain.handle("desktop:preferences", () => preferences!.snapshot())
  ipcMain.handle("desktop:update-preferences", (_event, input) => preferences!.update({ ...input, touchFollowMode }))
  ipcMain.handle("desktop:set-touch-follow-mode", async (_event, enabled) => {
    if (typeof enabled !== "boolean") throw new Error("Touch 跟随模式无效")
    if (enabled === touchFollowMode) return
    await lifecycle.scheduleRestart(async () => {
      await preferencesManager.update({ ...preferencesManager.snapshot(), touchFollowMode: enabled })
      app.relaunch()
      setTimeout(() => app.quit(), 100)
    })
  })
  ipcMain.handle("brightness-link:snapshot", () => brightnessLink.snapshot())
  ipcMain.handle("brightness-link:set-enabled", (_event, enabled) => changedLink(() => brightnessLink.setEnabled(enabled)))
  ipcMain.handle("brightness-link:save", (_event, input) => changedLink(() => brightnessLink.save(input)))
  ipcMain.handle("brightness-link:capture", (_event, ids) => brightnessLink.capture(ids))
  ipcMain.handle("brightness-link:set-offset", (_event, offset) => changedLink(() => brightnessLink.setOffset(offset)))
  ipcMain.handle("brightness-link:save-scene", (_event, name) => changedLink(() => brightnessLink.saveScene(name)))
  ipcMain.handle("brightness-link:apply-scene", (_event, id) => changedLink(() => brightnessLink.applyScene(id)))
  ipcMain.handle("brightness-link:delete-scene", (_event, id) => changedLink(() => brightnessLink.deleteScene(id)))

  ipcMain.handle("usage:touch", (_event, index?: number) => touchUsage.snapshot(Number.isInteger(index) ? index : 0))
  ipcMain.handle("usage:token-activity", () => codexQuota.tokenActivity())
  ipcMain.handle("usage:codex", () => codexQuota.collect())
  ipcMain.handle("usage:providers", () => usageProviders.list())
  ipcMain.handle("usage:save-provider", (_event, input: ApiProviderInput) => usageProviders.save(input))
  ipcMain.handle("usage:delete-provider", (_event, id: string) => usageProviders.delete(id))
  ipcMain.handle("usage:refresh-provider", (_event, id: string) => apiUsage.refresh(id))
  ipcMain.handle("usage:test-provider", (_event, input: ApiProviderInput) => apiUsage.test(input))

  ipcMain.handle("monitor:status", () => monitor.status())
  ipcMain.handle("monitor:status-snapshot", () => monitor.statusSnapshot())
  ipcMain.handle("monitor:control-state", () => monitor.controlState())
  ipcMain.handle("shared-displays:snapshot", () => sharedDisplays.snapshot())
  ipcMain.handle("shared-displays:save", (_event, input) => sharedDisplays.save(input))
  ipcMain.handle("shared-displays:restore", () => sharedDisplays.restore())
  ipcMain.handle("shared-displays:observe", event => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window?.isFocused()) return
    const point = screen.getCursorScreenPoint(), bounds = window.getBounds()
    if (point.x < bounds.x || point.x >= bounds.x + bounds.width || point.y < bounds.y || point.y >= bounds.y + bounds.height) return
    return sharedDisplays.observeInteraction({ ...point, displayName: screen.getDisplayNearestPoint(point).label })
  })
  ipcMain.handle("monitor:relay-status", () => { requireTouchControl(); return lan.relayStatus() })
  ipcMain.handle("monitor:control", (_event, request: ControlRequest) => {
    if (displayPower.snapshot().off && monitor.connectionSnapshot().transport !== "internal-panel" &&
        !(request.control === "input" && request.value === "internal")) throw new Error("外接屏已熄灭，请先在电源面板恢复外接屏")
    return brightnessLink.control(request, "desktop-ui")
  })
  ipcMain.handle("monitor:relay-control", (_event, request: ControlRequest, sourceNonce: string, sourceCommandId: string) =>
    (requireTouchControl(), lan.relayControl(request, sourceNonce, sourceCommandId)))
  ipcMain.handle("monitor:connection", () => monitor.connection())
  ipcMain.handle("monitor:list-displays", () => monitor.listDisplays())
  ipcMain.handle("monitor:select-display", async (_event, displayId: string) => {
    const connection = await monitor.selectDisplay(displayId)
    await saveDisplayPreference(app.getPath("userData"), connection.displayId)
    return connection
  })
  ipcMain.handle("monitor:profile-wizard", (_event, force: boolean | undefined) => monitor.profileWizard(force === true))
  ipcMain.handle("monitor:activate-profile", (_event, profileId: string) => monitor.activateProfile(profileId))
  ipcMain.handle("monitor:reset-profile", () => monitor.resetProfile())
  ipcMain.handle("monitor:import-profile", async (event) => {
    const options: OpenDialogOptions = {
      title: "加载显示器配置表",
      properties: ["openFile"],
      filters: [{ name: "显示器配置表", extensions: ["json"] }],
    }
    const parent = BrowserWindow.fromWebContents(event.sender)
    const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths[0]) return null
    return monitor.importProfile(result.filePaths[0])
  })
  ipcMain.handle("device:list-usb", () => touchFollowMode ? [] : devices.listUsb())
  ipcMain.handle("device:discover-lan", () => touchFollowMode ? [] : lan.discover())
  ipcMain.handle("device:list-lan", () => touchFollowMode ? [] : lan.devices())
  ipcMain.handle("device:verify-usb", (_event, devicePath: string) => { requireTouchControl(); return devices.verifyUsb(devicePath) })
  ipcMain.handle("device:scan-wifi", (_event, devicePath: string, serialNumber?: string) => { requireTouchControl(); return devices.scanWifi(devicePath, serialNumber) })
  ipcMain.handle("device:configure-wifi", (_event, input: { path: string; ssid: string; password: string; serialNumber?: string }) => {
    requireTouchControl()
    return devices.configureWifi(input.path, input.ssid, input.password, input.serialNumber)
  })
  ipcMain.handle("device:prepare-ble", (_event, devicePath: string) => { requireTouchControl(); return devices.prepareBle(devicePath) })
  ipcMain.handle("device:select-firmware", async (event) => {
    const options: OpenDialogOptions = {
      title: "选择 AZORIA Touch 固件",
      properties: ["openFile"],
      filters: [{ name: "AZORIA Touch 固件", extensions: ["bin"] }],
    }
    const parent = BrowserWindow.fromWebContents(event.sender)
    const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths[0]) return null
    return devices.inspectFirmware(result.filePaths[0])
  })
  ipcMain.handle("device:flash", (_event, input: { path: string; firmwarePath: string; expectedSha256: string; serialNumber?: string }) =>
    lifecycle.updateFirmware(() => {
      requireTouchControl()
      return devices.flash(input.path, input.firmwarePath, input.expectedSha256, input.serialNumber)
    }))
  ipcMain.handle("wallpaper:info", () => wallpaper.info())
  ipcMain.handle("wallpaper:settings", () => wallpaper.settings())
  ipcMain.handle("wallpaper:library", () => wallpaper.library())
  ipcMain.handle("wallpaper:preview", (_event, id: string) => wallpaper.preview(id))
  ipcMain.handle("wallpaper:activate", (_event, id: string) => wallpaper.activate(id))
  ipcMain.handle("wallpaper:delete-item", (_event, id: string) => wallpaper.deleteItem(id))
  ipcMain.handle("wallpaper:set-playback", (_event, input) => wallpaper.setPlayback(input))
  ipcMain.handle("wallpaper:next", () => wallpaper.next())
  ipcMain.handle("wallpaper:set-idle-minutes", (_event, minutes: number) => wallpaper.setIdleMinutes(minutes))
  ipcMain.handle("wallpaper:upload", (_event, input) => wallpaper.upload(input))
  ipcMain.handle("wallpaper:remove", () => wallpaper.remove())
  ipcMain.handle("touch-sleep:backlight", (_event, receipt) => { requireTouchControl(); displayPower.reportBacklight(receipt, "ble") })
  ipcMain.handle("touch-sleep:settings", () => ({ ...touchSleep.settings(), externalFollow: displayPower.snapshot().touchBacklight }))
  ipcMain.handle("touch-sleep:update", async (_event, input) => {
    const settings = await touchSleep.update(input)
    if (displayPower.snapshot().linked) await displayPower.sync()
    return { ...settings, externalFollow: displayPower.snapshot().touchBacklight }
  })
  ipcMain.handle("power:data", () => powerData.collect())
  ipcMain.handle("power:external-state", () => displayPower.snapshot())
  ipcMain.handle("power:external-control", (_event, action, holdMinutes) => displayPower.control(action, new Date(), holdMinutes))
  ipcMain.handle("power:update-schedule", (_event, input) => displayPower.updateSchedule(input))
  ipcMain.handle("touch-rotation:settings", () => touchRotation.settings())
  ipcMain.handle("touch-rotation:rotate-clockwise", () => touchRotation.rotateClockwise())
  ipcMain.handle("security:sign", (_event, message: string) => {
    if (typeof message !== "string" || message.length > 512) throw new Error("签名消息无效")
    return createHmac("sha256", config.token).update(message).digest("hex").slice(0, 16)
  })
  ipcMain.handle("diagnostics:report", (event) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    return window?.isVisible() && !window.isMinimized() ? diagnostics.report() : null
  })
  ipcMain.handle("music:snapshot", () => music.snapshot())
  ipcMain.handle("music:history", ({ sender }, song) =>
    sender === mainWindow?.webContents && song === gallerySong(currentTrack) ? history.previous(currentTrack) : [])
  ipcMain.handle("music:upcoming", async ({ sender }, song) => {
    if (sender !== mainWindow?.webContents || !currentTrack || song !== gallerySong(currentTrack)) return []
    const items = await upcomingTracks(currentTrack, thumbnail)
    return song === gallerySong(currentTrack) ? items : []
  })
  ipcMain.handle("music:edge-gallery", async ({ sender }, song, revision) => {
    if (sender !== mainWindow?.webContents || !currentTrack || song !== gallerySong(currentTrack)) return null
    const result = await edgeGallery.read(currentTrack, history.previous(currentTrack), revision)
    return song === gallerySong(currentTrack) ? result : null
  })
  ipcMain.handle("music:calibrate", (_event, positionMs: number) => music.calibrate(positionMs))
  ipcMain.handle("music:control", (_event, request) => music.control(request))

  ipcMain.handle("power:mode", () => {
    return new Promise<string>((resolve) => {
      execFile("powerprofilesctl", ["get"], (error, stdout) => {
        if (error) {
          resolve("unknown")
          return
        }
        const mode = stdout.trim()
        if (mode === "performance" || mode === "balanced" || mode === "power-saver") {
          resolve(mode)
        } else {
          resolve("unknown")
        }
      })
    })
  })

  logger.info("desktop.startup_complete", { durationMs: Date.now() - startupStartedAt })
  windowReady = true
  createWindow()
  if (process.argv.includes("--mini-player")) mini.open()
  await island.initialize()
  refreshTray()
  lifecycle.onQuit(() => island.dispose())
  app.on("activate", showWindow)
})

lifecycle.onQuit(() => LanController.stopAll())
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit() })
