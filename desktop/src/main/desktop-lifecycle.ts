type CloseEvent = { preventDefault(): void }

const updatingMessage = "Touch 固件正在更新，请保持 USB 连接，完成后再退出或重启。"

// Electron still calls the other before-quit listeners after preventDefault().
// Run teardown only once the quit request has actually been accepted.
export class DesktopLifecycle {
  private state: "running" | "updating" | "restarting" | "quitting" = "running"
  private readonly cleanup: (() => void)[] = []

  constructor(private readonly notify: (message: string) => void) {}

  get quitting(): boolean { return this.state === "quitting" }

  onQuit(dispose: () => void): void { this.cleanup.push(dispose) }

  blockClose(event: CloseEvent): boolean {
    if (this.state !== "updating") return false
    event.preventDefault()
    this.notify(updatingMessage)
    return true
  }

  beforeQuit(event: CloseEvent): void {
    if (this.quitting || this.blockClose(event)) return
    this.state = "quitting"
    for (const dispose of this.cleanup.splice(0)) dispose()
  }

  private requireRunning(): void {
    if (this.state === "updating") throw new Error(updatingMessage)
    if (this.state !== "running") throw new Error("YangCi 正在退出或重启，请稍后再试。")
  }

  async updateFirmware<T>(update: () => Promise<T>): Promise<T> {
    this.requireRunning()
    this.state = "updating"
    try { return await update() }
    finally { this.state = "running" }
  }

  async scheduleRestart(schedule: () => Promise<void>): Promise<void> {
    this.requireRunning()
    this.state = "restarting"
    try { await schedule() }
    catch (error) {
      if (!this.quitting) this.state = "running"
      throw error
    }
  }
}
