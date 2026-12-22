import { contextBridge, ipcRenderer } from "electron"
import type { ControlRequest, DesktopApi, MusicControlRequest, MusicSnapshot } from "../shared/contracts"
import type { ApiProviderInput } from "../shared/usage"

const api: DesktopApi = {
  sharedDisplays: {
    snapshot: () => ipcRenderer.invoke("shared-displays:snapshot"),
    save: settings => ipcRenderer.invoke("shared-displays:save", settings),
    restore: () => ipcRenderer.invoke("shared-displays:restore"),
    observeInteraction: () => ipcRenderer.invoke("shared-displays:observe"),
  },
  island: {
    settings: () => ipcRenderer.invoke("island:settings"),
    update: (settings) => ipcRenderer.invoke("island:update", settings),
  },
  computer: { snapshot: () => ipcRenderer.invoke("computer:snapshot") },
  desktop: {
    frameless: process.platform !== "darwin",
    windowAction: action => ipcRenderer.send("desktop:window-action", action),
    onMaximized: callback => {
      const listener = (_event: Electron.IpcRendererEvent, value: boolean) => callback(value)
      ipcRenderer.on("desktop:maximized", listener)
      ipcRenderer.send("desktop:window-action", "state")
      return () => ipcRenderer.removeListener("desktop:maximized", listener)
    },
    preferences: () => ipcRenderer.invoke("desktop:preferences"),
    updatePreferences: (input) => ipcRenderer.invoke("desktop:update-preferences", input),
    setTouchFollowMode: (enabled) => ipcRenderer.invoke("desktop:set-touch-follow-mode", enabled),
    onMessage: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, message: string) => { if (typeof message === "string") callback(message) }
      ipcRenderer.on("desktop:message", listener)
      return () => ipcRenderer.removeListener("desktop:message", listener)
    },
  },
  brightnessLink: {
    snapshot: () => ipcRenderer.invoke("brightness-link:snapshot"),
    setEnabled: (enabled) => ipcRenderer.invoke("brightness-link:set-enabled", enabled),
    save: (input) => ipcRenderer.invoke("brightness-link:save", input),
    capture: (ids) => ipcRenderer.invoke("brightness-link:capture", ids),
    setOffset: (offset) => ipcRenderer.invoke("brightness-link:set-offset", offset),
    saveScene: (name) => ipcRenderer.invoke("brightness-link:save-scene", name),
    applyScene: (id) => ipcRenderer.invoke("brightness-link:apply-scene", id),
    deleteScene: (id) => ipcRenderer.invoke("brightness-link:delete-scene", id),
  },
  usage: {
    touch: (index?: number) => ipcRenderer.invoke("usage:touch", index),
    tokenActivity: () => ipcRenderer.invoke("usage:token-activity"),
    codex: () => ipcRenderer.invoke("usage:codex"),
    providers: () => ipcRenderer.invoke("usage:providers"),
    saveProvider: (input: ApiProviderInput) => ipcRenderer.invoke("usage:save-provider", input),
    deleteProvider: (id: string) => ipcRenderer.invoke("usage:delete-provider", id),
    refreshProvider: (id: string) => ipcRenderer.invoke("usage:refresh-provider", id),
    testProvider: (input: ApiProviderInput) => ipcRenderer.invoke("usage:test-provider", input),
  },
  music: {
    openMini: () => ipcRenderer.invoke("music:mini", "open"),
    miniAction: action => ipcRenderer.invoke("music:mini", action),
    onOpenPage: callback => {
      const listener = () => callback()
      ipcRenderer.on("music:open-page", listener)
      return () => ipcRenderer.removeListener("music:open-page", listener)
    },
    onUpdate: callback => {
      const listener = (_event: Electron.IpcRendererEvent, value: MusicSnapshot) => callback(value)
      ipcRenderer.on("music:update", listener)
      ipcRenderer.send("music:listen", true)
      return () => {
        ipcRenderer.removeListener("music:update", listener)
        ipcRenderer.send("music:listen", false)
      }
    },
    snapshot: () => ipcRenderer.invoke("music:snapshot"),
    history: song => ipcRenderer.invoke("music:history", song),
    upcoming: song => ipcRenderer.invoke("music:upcoming", song),
    edgeGallery: (song, revision) => ipcRenderer.invoke("music:edge-gallery", song, revision),
    calibrate: (positionMs: number) => ipcRenderer.invoke("music:calibrate", positionMs),
    control: (request: MusicControlRequest) => ipcRenderer.invoke("music:control", request),
  },
  monitor: {
    status: () => ipcRenderer.invoke("monitor:status"),
    statusSnapshot: () => ipcRenderer.invoke("monitor:status-snapshot"),
    controlState: () => ipcRenderer.invoke("monitor:control-state"),
    relayStatus: () => ipcRenderer.invoke("monitor:relay-status"),
    control: (request: ControlRequest) => ipcRenderer.invoke("monitor:control", request),
    relayControl: (request: ControlRequest, sourceNonce: string, sourceCommandId: string) =>
      ipcRenderer.invoke("monitor:relay-control", request, sourceNonce, sourceCommandId),
    connection: () => ipcRenderer.invoke("monitor:connection"),
    importProfile: () => ipcRenderer.invoke("monitor:import-profile"),
    listDisplays: () => ipcRenderer.invoke("monitor:list-displays"),
    selectDisplay: (displayId: string) => ipcRenderer.invoke("monitor:select-display", displayId),
    profileWizard: (force?: boolean) => ipcRenderer.invoke("monitor:profile-wizard", force),
    activateProfile: (profileId: string) => ipcRenderer.invoke("monitor:activate-profile", profileId),
    resetProfile: () => ipcRenderer.invoke("monitor:reset-profile"),
  },
  device: {
    listUsb: () => ipcRenderer.invoke("device:list-usb"),
    discoverLan: () => ipcRenderer.invoke("device:discover-lan"),
    listLan: () => ipcRenderer.invoke("device:list-lan"),
    verifyUsb: (path: string) => ipcRenderer.invoke("device:verify-usb", path),
    scanWifi: (path: string, serialNumber?: string) => ipcRenderer.invoke("device:scan-wifi", path, serialNumber),
    configureWifi: (path: string, ssid: string, password: string, serialNumber?: string) =>
      ipcRenderer.invoke("device:configure-wifi", { path, ssid, password, serialNumber }),
    prepareBle: (path: string) => ipcRenderer.invoke("device:prepare-ble", path),
    selectFirmware: () => ipcRenderer.invoke("device:select-firmware"),
    flash: (path: string, firmwarePath: string, expectedSha256: string, serialNumber?: string) =>
      ipcRenderer.invoke("device:flash", { path, firmwarePath, expectedSha256, serialNumber }),
  },
  wallpaper: {
    info: () => ipcRenderer.invoke("wallpaper:info"),
    settings: () => ipcRenderer.invoke("wallpaper:settings"),
    library: () => ipcRenderer.invoke("wallpaper:library"),
    preview: (id) => ipcRenderer.invoke("wallpaper:preview", id),
    activate: (id) => ipcRenderer.invoke("wallpaper:activate", id),
    deleteItem: (id) => ipcRenderer.invoke("wallpaper:delete-item", id),
    setPlayback: (settings) => ipcRenderer.invoke("wallpaper:set-playback", settings),
    next: () => ipcRenderer.invoke("wallpaper:next"),
    setIdleMinutes: (minutes) => ipcRenderer.invoke("wallpaper:set-idle-minutes", minutes),
    upload: (input) => ipcRenderer.invoke("wallpaper:upload", input),
    remove: () => ipcRenderer.invoke("wallpaper:remove"),
  },
  touchSleep: {
    reportBacklight: (receipt) => ipcRenderer.invoke("touch-sleep:backlight", receipt),
    settings: () => ipcRenderer.invoke("touch-sleep:settings"),
    update: (input) => ipcRenderer.invoke("touch-sleep:update", input),
  },
  touchRotation: {
    settings: () => ipcRenderer.invoke("touch-rotation:settings"),
    rotateClockwise: () => ipcRenderer.invoke("touch-rotation:rotate-clockwise"),
  },
  security: {
    sign: (message: string) => ipcRenderer.invoke("security:sign", message),
  },
  diagnostics: {
    report: () => ipcRenderer.invoke("diagnostics:report"),
  },
  power: {
    mode: () => ipcRenderer.invoke("power:mode"),
    data: () => ipcRenderer.invoke("power:data"),
    externalState: () => ipcRenderer.invoke("power:external-state"),
    externalControl: (action, holdMinutes) => ipcRenderer.invoke("power:external-control", action, holdMinutes),
    updateSchedule: (input) => ipcRenderer.invoke("power:update-schedule", input),
  },
}

contextBridge.exposeInMainWorld("azoria", process.argv.includes("--yangci-mini") ? { music: api.music } : api)
