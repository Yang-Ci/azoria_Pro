import path from "node:path"
import { BrowserWindow, screen, type WebContents } from "electron"

const width = 400
const height = 152

export class MiniPlayerWindow {
  private window?: BrowserWindow
  private position?: Electron.Point
  private pinned = true

  constructor(private readonly development: boolean, private readonly onExpand: () => void) {}

  owns(sender: WebContents) {
    return this.window?.webContents === sender
  }

  open() {
    if (this.window) {
      if (this.window.isMinimized()) this.window.restore()
      this.window.show()
      return
    }
    const area = screen.getDisplayNearestPoint(this.position ?? screen.getCursorScreenPoint()).workArea
    const x = Math.max(area.x, Math.min(this.position?.x ?? area.x + area.width - width - 24, area.x + area.width - width))
    const y = Math.max(area.y, Math.min(this.position?.y ?? area.y + area.height - height - 24, area.y + area.height - height))
    const win = new BrowserWindow({
      x, y, width, height, title: "YangCi · 迷你播放器", frame: false, transparent: true,
      resizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true,
      show: false, alwaysOnTop: this.pinned, backgroundColor: "#00000000",
      webPreferences: {
        preload: path.join(__dirname, "../preload/index.js"), contextIsolation: true,
        nodeIntegration: false, sandbox: true, additionalArguments: ["--yangci-mini"],
      },
    })
    this.window = win
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    win.webContents.on("will-navigate", event => event.preventDefault())
    win.on("page-title-updated", event => event.preventDefault())
    win.on("move", () => {
      const [left, top] = win.getPosition()
      if (left !== undefined && top !== undefined) this.position = { x: left, y: top }
    })
    win.once("closed", () => { this.window = undefined })
    win.once("ready-to-show", () => win.showInactive())
    const url = this.development && process.env.ELECTRON_RENDERER_URL
    const loaded = url ? win.loadURL(url + "#mini-player") :
      win.loadFile(path.join(__dirname, "../renderer/index.html"), { hash: "mini-player" })
    void loaded.catch(() => { if (!win.isDestroyed()) win.destroy() })
  }

  action(sender: WebContents, action: string): boolean {
    const win = this.window
    if (!win || !this.owns(sender)) throw new Error("仅限迷你播放器")
    switch (action) {
      case "state": break
      case "pin":
        this.pinned = !this.pinned
        win.setAlwaysOnTop(this.pinned)
        break
      case "expand":
        this.onExpand()
        win.close()
        break
      case "close": win.close(); break
      default: throw new Error("无效的窗口操作")
    }
    return this.pinned
  }
}
