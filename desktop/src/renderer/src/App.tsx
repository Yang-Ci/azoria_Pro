import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react"
import { Activity, AudioLines, Battery, Bluetooth, Cable, Check, Copy, Minus, Square, X, CodeXml, Cpu, FileUp, Monitor, Radio, RefreshCw, Router, Settings, SlidersHorizontal, Sun, Tablet, Volume2, VolumeX, Zap } from "lucide-react"
import type { ControlName, ControlTarget, DiagnosticsReport, FirmwareImage, LanDevice, MonitorConnectionInfo, MonitorControlState, MonitorDisplaySummary, MonitorInputTarget, MonitorStatus, MonitorSystem, MonitorTransport, UsbDevice } from "../../shared/contracts"
import { connectBle } from "./ble"
import { inputFailureReason, inputMessages } from "../../shared/input-targets"
import { verifiedTouch } from "./wifi-provisioning"
import { useTouchWifi } from "./use-touch-wifi"
import { InputDeck } from "./components/input-deck"
import { YcBrand } from "./components/brand"
import { ProfileWizard } from "./components/profile-wizard"
import { WallpaperCard } from "./components/wallpaper-card"
import { MusicLyricsCard } from "./components/music-lyrics-card"
import { TouchSleepCard } from "./components/touch-sleep-card"
import { CodexUsagePage } from "./components/codex-usage-page"
import { BrightnessLinkCard } from "./components/brightness-link-card"
import { ComputerStatusCard } from "./components/computer-status-card"
import { DesktopSettingsCard } from "./components/desktop-settings-card"
import { PowerPage } from "./components/power-page"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Slider } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"

const emptyStatus: MonitorStatus = { brightness: 50, volume: 20, mute: false, input: "usbc" }
const emptyConnection: MonitorConnectionInfo = { displayId: "1", displayName: "未检测到显示器", profileId: "generic-ddc", profileName: "通用 DDC/CI 显示器", summary: "未连接", availableTransports: [], transport: "unavailable" }
const pages = [
  { value: "control", label: "显示器", icon: Monitor },
  { value: "music", label: "音乐歌词", icon: AudioLines },
  { value: "usage", label: "Codex / API", icon: CodeXml },
  { value: "touch", label: "AZORIA Touch", icon: Tablet },
  { value: "computer", label: "电脑状态", icon: Cpu },
  { value: "power", label: "电源", icon: Battery },
  { value: "diagnostics", label: "诊断", icon: Activity },
  { value: "developer", label: "开发者", icon: Cable },
]

function MetricSlider({ icon, label, value, online, disabled, onCommit, onEditingChange, children }: {
  icon: React.ReactNode
  label: string
  value: number
  online: boolean
  disabled: boolean
  onCommit(value: number): void
  onEditingChange(editing: boolean): void
  children?: React.ReactNode
}) {
  const [local, setLocal] = useState(value)
  useEffect(() => { if (!disabled) setLocal(value) }, [value, disabled])
  return <Card className="metric-panel">
    <div className="metric-heading">
      {icon}<h2>{label}</h2>{children}
      <span className="metric-value">{online ? local : "–"}<small>%</small></span>
    </div>
    <Slider className="metric-slider" aria-label={label} value={[online ? local : 0]} max={100} step={1}
      disabled={disabled || !online} onValueChange={next => setLocal(next[0] ?? 0)}
      onPointerDown={() => { if (online && !disabled) onEditingChange(true) }}
      onLostPointerCapture={() => onEditingChange(false)}
      onPointerCancel={() => { onEditingChange(false); setLocal(value) }}
      onValueCommit={(next) => { onEditingChange(false); onCommit(next[0] ?? 0) }} />
    <div className="metric-scale" aria-hidden="true" />
  </Card>
}

function transportLabel(transport: MonitorTransport, system?: MonitorSystem) {
  if (transport === "usb-hid-ddc") return "USB HID → DDC/CI"
  if (transport === "video-ddc") return "视频链路 → DDC/CI"
  if (transport === "internal-panel") {
    if (system === "linux") return "Linux 笔记本内屏"
    if (system === "windows") return "Windows 笔记本内屏"
    return "笔记本内屏"
  }
  return "不可用"
}

function metricValue(value: number | null | undefined, suffix = "") {
  if (value === null || value === undefined) return "--"
  return `${Math.round(value)}${suffix}`
}

function durationValue(value: number | null | undefined) {
  if (value === null || value === undefined) return "--"
  return `${Math.round(value)} ms`
}

export default function App() {
  useEffect(() => {
    const observe = (event: PointerEvent) => { if (event.isTrusted) void window.azoria.sharedDisplays.observeInteraction().catch(() => undefined) }
    window.addEventListener("pointerdown", observe)
    return () => window.removeEventListener("pointerdown", observe)
  }, [])
  const [tab, setTab] = useState("control")
  useEffect(() => { window.scrollTo(0, 0) }, [tab])
  const [powerSection, setPowerSection] = useState<"display" | "touch">("display")
  const { frameless, windowAction } = window.azoria.desktop
  const [maximized, setMaximized] = useState(false)
  useEffect(() => {
    if (frameless) return window.azoria.desktop.onMaximized(setMaximized)
  }, [frameless])
  useEffect(() => window.azoria.music.onOpenPage?.(() => setTab("music")), [])
  const [touchFollowMode, setTouchFollowMode] = useState<boolean | null>(null)
  const [changingTouchMode, setChangingTouchMode] = useState(false)
  useEffect(() => { void window.azoria.desktop.preferences().then(value => setTouchFollowMode(value.touchFollowMode)).catch(() => setMessage("无法读取 Touch 模式")) }, [])
  const changeTouchMode = async (enabled: boolean) => {
    setChangingTouchMode(true)
    try { await window.azoria.desktop.setTouchFollowMode(enabled); setMessage("设置已保存，YangCi 正在重启") }
    catch (error) { setChangingTouchMode(false); setMessage(error instanceof Error ? error.message : "模式切换失败") }
  }
  const [developerMode, setDeveloperMode] = useState(() => localStorage.getItem("azoria.developerMode") === "1")
  const [status, setStatus] = useState(emptyStatus)
  const [connection, setConnection] = useState(emptyConnection)
  const [displays, setDisplays] = useState<MonitorDisplaySummary[]>([])
  const [activeDisplayId, setActiveDisplayId] = useState("1")
  const [inputTargets, setInputTargets] = useState<MonitorInputTarget[]>([])
  const [pendingInput, setPendingInput] = useState<ControlTarget | null>(null)
  const [online, setOnline] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pendingControls, setPendingControls] = useState<Set<ControlName>>(() => new Set())
  const editingRef = useRef(false)
  useEffect(() => {
    editingRef.current = false
    window.scrollTo(0, 0)
  }, [tab])
  const pendingCountRef = useRef(0)
  const controlRequestsRef = useRef<Record<ControlName, number>>({ brightness: 0, volume: 0, mute: 0, input: 0 })
  const inputFeedbackRef = useRef(0)
  const initializedRef = useRef(false)
  const [notice, setNotice] = useState({ message: "" })
  const setMessage = useCallback((message: string) => setNotice({ message }), [])
  const [refreshing, setRefreshing] = useState(false)
  useEffect(() => {
    if (!notice.message) return
    const timeout = window.setTimeout(() => setMessage(""), 4200)
    return () => window.clearTimeout(timeout)
  }, [notice, setMessage])
  const [usb, setUsb] = useState<UsbDevice[]>([])
  const [usbDetecting, setUsbDetecting] = useState(false)
  const [lanSnapshot, setLanDevices] = useState<LanDevice[]>([])
  const [selectedUsb, setSelectedUsb] = useState("")
  const touch = verifiedTouch(usb, selectedUsb)
  const wifi = useTouchWifi(touch, lanSnapshot, setLanDevices)
  const lanDevices = wifi.devices
  const usbLocked = busy || usbDetecting || !!wifi.operation
  const detectingRef = useRef(false)
  const [bleName, setBleName] = useState("")
  const [bleConnecting, setBleConnecting] = useState(false)
  const [blePrepared, setBlePrepared] = useState(false)
  const [firmwareMessage, setFirmwareMessage] = useState("")
  const [flashing, setFlashing] = useState(false)
  const [firmware, setFirmware] = useState<FirmwareImage | null>(null)
  const [diagnostics, setDiagnostics] = useState<DiagnosticsReport | null>(null)
  useEffect(() => window.azoria.desktop.onMessage(setMessage), [])

  useEffect(() => {
    localStorage.setItem("azoria.developerMode", developerMode ? "1" : "0")
    if (!developerMode && tab === "developer") setTab("touch")
  }, [developerMode, tab])

  const applySnapshot = useCallback((next: MonitorControlState) => {
    setStatus(next.status)
    setConnection(next.connection)
    setActiveDisplayId(next.connection.displayId)
    setInputTargets(next.targets)
    setDisplays(next.displays)
    setOnline(next.ready && next.connection.transport !== "unavailable")
  }, [])
  const refresh = useCallback(async (notify = false) => {
    try {
      if (notify) await window.azoria.monitor.listDisplays()
      // Even without an active DDC channel, the inventory knows which
      // inputs are absent and can give a useful answer on the first click.
      await window.azoria.monitor.status().catch(() => undefined)
      const next = await window.azoria.monitor.controlState()
      if (pendingCountRef.current || editingRef.current) return
      applySnapshot(next)
      if (notify) setMessage(next.ready && next.connection.transport !== "unavailable" ? "显示器已连接" : "未检测到可用显示器")
    }
    catch (error) {
      if (pendingCountRef.current) return
      setOnline(false)
      if (notify) setMessage(error instanceof Error ? error.message : "显示器未连接")
    }
  }, [applySnapshot, setMessage])
  const refreshSnapshot = useCallback(async () => {
    try {
      const next = await window.azoria.monitor.controlState()
      if (pendingCountRef.current || editingRef.current) return
      applySnapshot(next)
    }
    catch { /* The background loop will retry the next DDC/CI read. */ }
  }, [applySnapshot])
  const detectUsb = useCallback(async (notify = true) => {
    if (detectingRef.current) return
    detectingRef.current = true
    setUsbDetecting(true)
    try {
      const devices = await window.azoria.device.listUsb()
      setUsb(devices)
      setSelectedUsb(current => verifiedTouch(devices, current)?.path
        ?? devices.find(device => device.path === current)?.path ?? devices[0]?.path ?? "")
      const verified = devices.filter(device => device.verified)
      if (notify) setMessage(verified.length ? `已识别 ${verified.length} 台 Touch` : "未检测到可用的 Touch USB 连接")
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "USB 检测失败")
    } finally {
      detectingRef.current = false
      setUsbDetecting(false)
    }
  }, [])
  const discoverLan = useCallback(async () => {
    setBusy(true)
    try {
      setLanDevices(await window.azoria.device.discoverLan())
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "局域网搜索失败")
    } finally {
      setBusy(false)
    }
  }, [])
  const changeDisplay = useCallback(async (displayId: string) => {
    pendingCountRef.current++
    setBusy(true)
    try {
      const connection = await window.azoria.monitor.selectDisplay(displayId)
      setConnection(connection)
      setActiveDisplayId(connection.displayId)
      try {
        setStatus(await window.azoria.monitor.status())
        setOnline(true)
        setMessage(`已切换到 ${connection.displayName}`)
      }
      catch {
        setOnline(false)
        setMessage(`已切换到 ${connection.displayName}，DDC/CI 暂不可用`)
      }
    }
    catch (error) {
      setMessage(error instanceof Error ? error.message : "显示器切换失败")
    }
    finally {
      pendingCountRef.current--
      setBusy(false)
      void refreshSnapshot()
    }
  }, [refreshSnapshot])
  const refreshLan = useCallback(async () => {
    try { setLanDevices(await window.azoria.device.listLan()) }
    catch { /* Preserve the last known device until its main-process lease expires. */ }
  }, [])
  useEffect(() => {
    if (!initializedRef.current) {
      initializedRef.current = true
      // The main process owns startup detection, hotplug and periodic DDC
      // reads. Reopening the window must not queue another hardware sweep.
      void refreshSnapshot()
      void detectUsb(false)
      void discoverLan()
    }
    const statusTimer = window.setInterval(() => {
      if (!editingRef.current && pendingCountRef.current === 0) void refreshSnapshot()
    }, 2000)
    const lanTimer = window.setInterval(() => void refreshLan(), 2000)
    return () => { window.clearInterval(statusTimer); window.clearInterval(lanTimer) }
  }, [detectUsb, discoverLan, refreshLan, refreshSnapshot])

  useEffect(() => {
    if (tab !== "diagnostics") return
    let active = true, reading = false
    const refresh = async () => {
      if (document.hidden || reading) return
      reading = true
      try {
        const report = await window.azoria.diagnostics.report()
        if (active) setDiagnostics(report)
      } catch { if (active) setDiagnostics(null) }
      finally { reading = false }
    }
    void refresh()
    const timer = window.setInterval(refresh, 2000)
    document.addEventListener("visibilitychange", refresh)
    return () => {
      active = false
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", refresh)
    }
  }, [tab])

  const detectOnTouchEntry = useEffectEvent(() => {
    if (!wifi.operation && !wifi.searching) void detectUsb(false)
  })
  useEffect(() => {
    if (tab === "touch") detectOnTouchEntry()
  }, [tab])

  const setControl = async (control: ControlName, value: number | boolean | ControlTarget) => {
    const target = control === "input" ? inputTargets.find(item => item.input === value) : undefined
    if (control === "input") {
      if (!target || target.action === "unavailable") {
        // An earlier valid command can still complete. Its cleanup must run,
        // but its reply must not replace feedback for this newer tap.
        inputFeedbackRef.current++
        setMessage(target?.reason ? inputMessages[target.reason] : "正在检测显示器")
        return
      }
      if (pendingInput === value || (!pendingInput && online && target.action === "select-display" &&
          target.displayId === activeDisplayId && status.input === value)) return
      inputFeedbackRef.current++
      setPendingInput(target.input)
      setMessage("")
    }
    const feedback = inputFeedbackRef.current
    const request = ++controlRequestsRef.current[control]
    pendingCountRef.current++
    setPendingControls((current) => new Set(current).add(control))
    try {
      const next = await window.azoria.monitor.control({ control, value, final: true })
      if (request !== controlRequestsRef.current[control]) return
      if (control !== "input") setStatus((current) => ({ ...current, [control]: next[control] }))
      setOnline(true)
      if (control !== "input") setMessage("已保存到显示器")
      else if (feedback === inputFeedbackRef.current && next.input === value) setMessage(target?.action === "select-display" ? `已选择 ${target.displayName}` : "已发送输入源切换指令")
    }
    catch (error) {
      if (request !== controlRequestsRef.current[control] || (control === "input" && feedback !== inputFeedbackRef.current)) return
      const reason = control === "input" && inputFailureReason(error)
      setMessage(reason ? inputMessages[reason] : error instanceof Error ? error.message.replace(/^Error invoking remote method 'monitor:control': Error: /, "") : "控制失败")
    }
    finally {
      pendingCountRef.current = Math.max(0, pendingCountRef.current - 1)
      if (request === controlRequestsRef.current[control]) {
        if (control === "input") {
          setPendingInput(null)
          void refreshSnapshot()
        }
        setPendingControls((current) => { const next = new Set(current); next.delete(control); return next })
      }
    }
  }
  const selectedDevice = useMemo(() => usb.find((device) => device.path === selectedUsb), [usb, selectedUsb])
  const internalPanel = status.input === "internal" || connection.transport === "internal-panel"
  const prepareBluetooth = () => { if (!touch) return; setBusy(true); void window.azoria.device.prepareBle(touch.path).then(() => { setBlePrepared(true); setMessage("AZORIA Touch 蓝牙已就绪") }).catch((error) => setMessage(error instanceof Error ? error.message : "蓝牙配对准备失败")).finally(() => setBusy(false)) }
  useEffect(() => { setBlePrepared(false) }, [touch?.path, touch?.serialNumber])
  const connectBluetooth = () => {
    setBleConnecting(true)
    void connectBle(
      () => window.azoria.monitor.relayStatus(),
      (request, nonce, commandId) => window.azoria.monitor.relayControl(request, nonce, commandId),
      (request) => window.azoria.music.control(request),
      () => { setBleName(""); setMessage("AZORIA Touch 蓝牙已断开") },
    ).then((name) => {
      setBleName(name)
      setMessage("AZORIA Touch 蓝牙已连接")
    }).catch((error) => { setBleName(""); setMessage(error instanceof Error ? error.message : "蓝牙连接失败") })
      .finally(() => setBleConnecting(false))
  }
  const importProfile = () => { void window.azoria.monitor.importProfile().then((result) => { if (result) { setConnection(result); setMessage(`已加载配置表：${result.profileName}`); void refresh() } }).catch((error) => setMessage(error instanceof Error ? error.message : "配置表加载失败")) }
  const selectFirmware = () => {
    void window.azoria.device.selectFirmware().then((selected) => {
      if (selected) {
        setFirmware(selected)
        setFirmwareMessage("")
        setMessage(`已选择固件 ${selected.version}`)
      }
    }).catch((error) => setMessage(error instanceof Error ? error.message : "固件选择失败"))
  }

  const updateFirmware = async () => {
    if (!selectedDevice || !firmware || usbLocked || changingTouchMode || touchFollowMode !== false) return
    setBusy(true)
    setFlashing(true)
    setFirmwareMessage("正在核验设备、备份并更新应用。请保持 USB 连接，不要退出桌面端。")
    try {
      const result = await window.azoria.device.flash(selectedDevice.path, firmware.path, firmware.sha256, selectedDevice.serialNumber)
      const summary = result.reconnected ? "固件已校验，Touch 已重新连接" : "固件已校验，尚未确认 Touch 重启，请重新检测 USB"
      setFirmwareMessage(`${summary}（${result.slot}）。本地备份保存在 ${result.backupDirectory}`)
      setMessage(summary)
      await detectUsb(false)
      void discoverLan()
    } catch (error) {
      const message = error instanceof Error ? error.message.replace(/^Error invoking remote method 'device:flash': Error: /, "") : "身份校验或刷写失败"
      setFirmwareMessage(message)
      setMessage(message.split("\n", 1)[0] || "固件更新未确认")
    } finally {
      setFlashing(false)
      setBusy(false)
    }
  }

  const locked = busy || pendingControls.size > 0
  const sliderProps = {
    online, disabled: locked,
    onEditingChange: (editing: boolean) => { editingRef.current = editing },
  }
  const reload = async () => {
    setRefreshing(true)
    try { await refresh(true) }
    finally { setRefreshing(false) }
  }
  return <Tabs value={tab} onValueChange={setTab} className="desktop-shell" data-mac={navigator.platform.startsWith("Mac")}>
    <header className="drag-region desktop-header" data-frameless={frameless} data-maximized={maximized}>
      <YcBrand />
      <TabsList className="no-drag desktop-nav" aria-label="功能导航">
        {pages.map(({ value, label, icon: Icon }) => value === "developer" && !developerMode ? null :
          <TabsTrigger key={value} value={value}><Icon size={16} />{label}</TabsTrigger>
        )}
        <TabsTrigger value="settings" aria-label="设置" title="设置" className="header-tool settings-tool"><Settings size={18} /></TabsTrigger>
      </TabsList>
      {tab === "control" && <Button variant="ghost" size="icon" className="header-tool refresh-tool" aria-label="刷新显示器" title="刷新显示器"
        disabled={refreshing || locked} onClick={() => void reload()}><RefreshCw className={refreshing ? "animate-spin" : ""} /></Button>}
      {frameless && <div className="window-buttons no-drag" role="group" aria-label="窗口控制">
        <button type="button" aria-label="最小化" title="最小化" onClick={() => windowAction("minimize")}><Minus size={16} /></button>
        <button type="button" aria-label={maximized ? "还原窗口" : "最大化"} title={maximized ? "还原窗口" : "最大化"}
          onClick={() => windowAction("maximize")}>{maximized ? <Copy size={13} /> : <Square size={13} />}</button>
        <button type="button" aria-label="关闭窗口" title="关闭窗口" onClick={() => windowAction("close")}><X size={16} /></button>
      </div>}
    </header>

    <main className="desktop-main">
      <TabsContent value="control">
        <div className="control-heading">
          <h1>显示器控制</h1>
          <span className="connection-state" data-online={online}>{online ? "已连接" : "未连接"}</span>
          <Select value={activeDisplayId} disabled={locked || !displays.length} onValueChange={(value) => void changeDisplay(value)}>
            <SelectTrigger className="display-picker" aria-label="选择显示器">
              <Monitor size={17} />
              <SelectValue>{displays.find(display => display.id === activeDisplayId)?.name || connection.displayName}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {displays.map((display) => <SelectItem key={display.id} value={display.id}>{display.name}</SelectItem>)}
            </SelectContent>
          </Select>
          <Dialog>
            <DialogTrigger asChild><Button variant="outline" className="profile-trigger"><SlidersHorizontal />配置表</Button></DialogTrigger>
            <DialogContent>
              <DialogHeader><DialogTitle>显示器配置表</DialogTitle><DialogDescription>{connection.profileName}</DialogDescription></DialogHeader>
              <div className="flex gap-2"><ProfileWizard onConnectionChange={setConnection} /><Button variant="outline" onClick={importProfile}><FileUp />加载</Button></div>
            </DialogContent>
          </Dialog>
        </div>
        <InputDeck current={status.input} displayId={activeDisplayId} targets={inputTargets} online={online}
          pending={pendingInput} disabled={busy || [...pendingControls].some(control => control !== "input")}
          onSelect={value => void setControl("input", value)} />
        <div className="metric-grid">
          <MetricSlider {...sliderProps} icon={<Sun />} label="亮度" value={status.brightness} onCommit={value => void setControl("brightness", value)} />
          <MetricSlider {...sliderProps} icon={status.mute ? <VolumeX /> : <Volume2 />} label={internalPanel ? "系统音量" : "音量"}
            value={status.volume} onCommit={value => void setControl("volume", value)}>
            {internalPanel && <span className="text-xs text-muted-foreground" title="音量和静音控制当前默认播放设备（包括耳机）。">默认设备</span>}
            <Button variant="outline" size="sm" className="mute-button" aria-pressed={status.mute} disabled={locked || !online}
              onClick={() => void setControl("mute", !status.mute)}><VolumeX />{status.mute ? "取消静音" : "静音"}</Button>
          </MetricSlider>
        </div>
        <BrightnessLinkCard displays={displays} onMessage={setMessage} onChanged={() => void refreshSnapshot()} />
      </TabsContent>

       <TabsContent value="computer" className="workspace computer-page"><ComputerStatusCard /></TabsContent>
       <TabsContent value="settings" className="workspace settings-page">
         <header className="page-heading"><h1>桌面设置</h1><div className="flex items-center gap-3">
           <Label htmlFor="developer-mode">开发者模式</Label>
           <Switch id="developer-mode" checked={developerMode} onCheckedChange={setDeveloperMode} />
         </div></header>
         <DesktopSettingsCard onMessage={setMessage} />
       </TabsContent>

        <TabsContent value="power" className="workspace power-page">
          <PowerPage section={powerSection} onSectionChange={setPowerSection} />
        </TabsContent>

        <TabsContent value="music" className="grid gap-5">
          <MusicLyricsCard />
        </TabsContent>

        <TabsContent value="usage" className="workspace usage-page">
          <CodexUsagePage />
        </TabsContent>

        <TabsContent value="touch" className="workspace touch-page">
          <header className="page-heading">
            <h1>AZORIA Touch</h1>
            <div className="flex items-center gap-3">
              <Label htmlFor="touch-follow-mode">跟随模式</Label>
              <Switch id="touch-follow-mode" checked={touchFollowMode === true} disabled={touchFollowMode === null || changingTouchMode || flashing} onCheckedChange={value => void changeTouchMode(value)} />
            </div>
          </header>
          <p className="page-note">开启跟随模式后，本机不再连接 Touch，仍可使用信息岛和显示器控制。切换模式会重启 YangCi。</p>
          {touchFollowMode === false && <>
            <div className="panel-pair">
              <Card><CardHeader><CardTitle><Tablet />设备连接</CardTitle></CardHeader><CardContent className="space-y-4">
                {usb.filter(device => device.verified).length > 1 && <Select value={touch?.path} disabled={usbLocked}
                  onValueChange={path => { wifi.resetConfirmation(); setSelectedUsb(path); setFirmwareMessage("") }}>
                  <SelectTrigger aria-label="选择要配置的 Touch"><SelectValue /></SelectTrigger>
                  <SelectContent>{usb.filter(device => device.verified).map(device =>
                    <SelectItem key={device.path} value={device.path}>{device.name}</SelectItem>)}</SelectContent>
                </Select>}
                {lanDevices.length ? <div className="space-y-2">{lanDevices.map((device) => <div key={device.id} className="device-item"><div className="flex items-center justify-between"><p className="font-medium">{device.name}</p><Badge variant="outline" className="border-white/10"><Check />已连接</Badge></div></div>)}</div> : touch ? <div className="device-item"><div className="flex items-center justify-between"><div><p className="font-medium">{touch.name}</p><p className="mt-1 text-sm text-zinc-500">USB 已连接{bleName ? " · 蓝牙已连接" : ""}</p></div><Badge variant="outline" className="border-white/10"><Check />已识别</Badge></div></div> : bleName ? <div className="device-item"><div className="flex items-center justify-between"><div><p className="font-medium">{bleName}</p><p className="mt-1 text-sm text-zinc-500">蓝牙已连接</p></div><Badge variant="outline" className="border-white/10"><Bluetooth />已识别</Badge></div></div> : <div className="rounded-lg border border-dashed border-white/10 p-8 text-center text-sm text-zinc-500">未发现 AZORIA Touch</div>}
                <div className="flex flex-wrap gap-2"><Button variant="outline" disabled={usbLocked} onClick={() => void detectUsb()}><RefreshCw />{usbDetecting ? "正在检测…" : "重新检测 USB"}</Button>{touch && !blePrepared && <Button variant="outline" disabled={usbLocked} onClick={prepareBluetooth}><Cable />准备蓝牙</Button>}<Button variant="outline" disabled={bleConnecting} onClick={connectBluetooth}><Bluetooth />{bleName ? "蓝牙已连接" : bleConnecting ? "正在连接" : "连接蓝牙"}</Button></div>
                <TouchSleepCard onMessage={setMessage} onEditSleep={() => { setPowerSection("touch"); setTab("power") }} />
              </CardContent></Card>
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2"><Router />Wi‑Fi 配置</CardTitle>
                  <CardDescription>小屏连接 2.4 GHz Wi‑Fi，电脑可用网线，两者需在同一局域网。</CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  {!touch && !usbDetecting && !wifi.searching && <p className="text-sm text-zinc-500">请连接 USB 数据线并点击“重新检测 USB”进行配网。</p>}
                  <Button variant="outline" className="w-full" disabled={!touch || usbLocked || wifi.searching} onClick={() => void wifi.scan()}>
                    {wifi.operation === "scan" ? "正在扫描…" : "扫描 2.4 GHz 网络"}
                  </Button>
                  <Select value={wifi.networks.some(network => network.ssid === wifi.ssid) ? wifi.ssid : ""}
                    disabled={usbLocked || !wifi.networks.length} onValueChange={wifi.changeSsid}>
                    <SelectTrigger aria-label="选择扫描到的 Wi‑Fi"><SelectValue placeholder="选择扫描到的 Wi‑Fi" /></SelectTrigger>
                    <SelectContent className="wifi-network-list" collisionPadding={12}>{wifi.networks.map(network =>
                      <SelectItem key={network.ssid} value={network.ssid}>{network.secure ? "加密 · " : "开放 · "}{network.ssid} · {network.rssi} dBm</SelectItem>)}</SelectContent>
                  </Select>
                  <input className="h-10 w-full rounded-md border border-white/10 bg-black px-3 text-sm outline-none focus:border-white/30"
                    disabled={usbLocked} value={wifi.ssid} onChange={event => wifi.changeSsid(event.target.value)} placeholder="Wi‑Fi 名称（也可手动输入）" aria-label="Wi‑Fi 名称" />
                  <input className="h-10 w-full rounded-md border border-white/10 bg-black px-3 text-sm outline-none focus:border-white/30"
                    disabled={usbLocked || wifi.secure === false} type="password" autoComplete="new-password" value={wifi.password}
                    onChange={event => wifi.changePassword(event.target.value)} placeholder={wifi.secure === false ? "开放网络，无需密码" : "Wi‑Fi 密码"} aria-label="Wi‑Fi 密码" />
                  <Button className="w-full" disabled={usbLocked || !wifi.canSave} onClick={() => void wifi.save()}>
                    {wifi.operation === "save" ? "正在连接…" : wifi.searching ? "等待小屏上线…" : "保存并连接"}
                  </Button>
                  {wifi.message && <p role="status" className="text-sm text-zinc-400">{wifi.message}</p>}
                </CardContent>
              </Card>
            </div>
            <WallpaperCard devices={lanDevices} onMessage={setMessage} />
          </>}
        </TabsContent>

        <TabsContent value="diagnostics" className="workspace diagnostics-page">
          <header className="page-heading">
            <h1>控制诊断</h1><span>最近 {diagnostics?.summary.recordCount ?? 0} 条事件</span>
          </header>
          <Card className="metric-strip">
            <div className="flex justify-between"><span className="text-zinc-400">成功率</span><span className="font-mono tabular-nums">{metricValue(diagnostics?.summary.control.successRate, "%")}</span></div>
            <div className="flex justify-between"><span className="text-zinc-400">请求数</span><span className="font-mono tabular-nums">{diagnostics?.summary.control.requests ?? 0}</span></div>
            <div className="flex justify-between"><span className="text-zinc-400">平均耗时</span><span className="font-mono tabular-nums">{durationValue(diagnostics?.summary.control.averageDurationMs)}</span></div>
            <div className="flex justify-between"><span className="text-zinc-400">P95 耗时</span><span className="font-mono tabular-nums">{durationValue(diagnostics?.summary.control.p95DurationMs)}</span></div>
          </Card>
          <div className="panel-pair diagnostic-panels">
            <Card>
              <CardHeader><CardTitle><Activity />控制详情</CardTitle></CardHeader>
              <CardContent className="space-y-4">
                <div className="space-y-3 text-sm">
                  <div className="flex justify-between"><span className="text-zinc-400">路径耗时</span><span className="font-mono tabular-nums">{durationValue(diagnostics?.summary.control.averageRouteDurationMs)}</span></div>
                  <div className="flex justify-between"><span className="text-zinc-400">预览复用</span><span className="font-mono tabular-nums">{diagnostics?.summary.control.reusedPreviews ?? 0}</span></div>
                  <div className="flex justify-between"><span className="text-zinc-400">路径失败</span><span className="font-mono tabular-nums">{diagnostics?.summary.control.routeFailures ?? 0}</span></div>
                  <div className="flex justify-between"><span className="text-zinc-400">回读不一致</span><span className="font-mono tabular-nums">{diagnostics?.summary.control.readbackMismatches ?? 0}</span></div>
                </div>
                <Separator />
                <div className="space-y-3 text-sm">
                  <div className="flex justify-between"><span className="text-zinc-400">配置档</span><span>{diagnostics?.connection.profileName ?? "--"}</span></div>
                  <div className="flex justify-between"><span className="text-zinc-400">控制路径</span><span>{diagnostics ? transportLabel(diagnostics.connection.transport, displays.find((display) => display.id === diagnostics.connection.displayId)?.system) : "--"}</span></div>
                  <div className="flex justify-between"><span className="text-zinc-400">平台</span><span>{diagnostics?.system.platform ?? "--"}</span></div>
                  <div className="flex justify-between"><span className="text-zinc-400">Electron</span><span>{diagnostics?.system.electronVersion ?? "--"}</span></div>
                </div>
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle><Radio />最近事件</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                {(diagnostics?.records ?? []).slice(-8).reverse().map((record) => (
                  <div key={`${record.timestamp}-${record.event}`} className="event-row">
                    <time>{new Date(record.timestamp).toLocaleTimeString("zh-CN", { hour12: false })}</time>
                    <Badge variant={record.level === "error" ? "destructive" : "outline"}>{record.level}</Badge>
                    <div><span>{record.event}</span>
                      {record.message && <p className="text-xs text-zinc-400">{record.message}</p>}
                    </div>
                    <span className="text-xs text-zinc-400">{record.control}</span>
                  </div>
                ))}
                {!diagnostics?.records.length && <p className="text-sm text-zinc-500">暂无事件</p>}
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        {developerMode && <TabsContent value="developer" className="workspace developer-page">
          <header className="page-heading"><h1>开发者工具</h1>
            <Button variant="outline" size="sm" onClick={() => setTab("diagnostics")}><Activity />查看诊断</Button>
          </header>
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2"><Cable />固件刷写</CardTitle>
              <CardDescription>核对 ESP32-S3 身份、固件和启动分区，备份后仅更新当前应用。</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {usb.length > 1 && <Select value={selectedUsb} disabled={usbLocked} onValueChange={value => { setSelectedUsb(value); setFirmwareMessage("") }}>
                <SelectTrigger aria-label="选择刷写设备"><SelectValue /></SelectTrigger>
                <SelectContent>{usb.map(device => <SelectItem key={device.path} value={device.path}>{device.name}</SelectItem>)}</SelectContent>
              </Select>}
              {selectedDevice ? <div className="rounded-lg border border-white/10 bg-black p-4 text-sm text-zinc-400">
                <div className="flex items-center justify-between gap-3">
                  <p className="text-white">{selectedDevice.name}</p>
                  <Badge variant="outline" className="border-white/10">{selectedDevice.verified ? "USB 身份已验证" : "ESP32-S3 候选设备"}</Badge>
                </div>
                <p className="mt-2 font-mono text-xs">{selectedDevice.path}</p>
              </div> : <div className="rounded-lg border border-dashed border-white/10 p-8 text-center text-sm text-zinc-500">没有可刷写的 AZORIA Touch</div>}
              <div className="flex flex-wrap gap-3">
                <Button variant="outline" disabled={usbLocked} className="min-w-0 flex-1" onClick={selectFirmware}>
                  <FileUp /><span className="truncate">{firmware ? `${firmware.name} · ${firmware.version}` : "选择固件"}</span>
                </Button>
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button disabled={touchFollowMode !== false || changingTouchMode || !selectedDevice || !firmware || usbLocked}>
                      <Zap />{flashing ? "正在刷写" : "刷写固件"}
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>为 {selectedDevice?.name} 刷写固件 {firmware?.version}？</AlertDialogTitle>
                      <AlertDialogDescription>
                        {!selectedDevice?.verified && "未收到 Touch 身份回复，请确认这是需要恢复的目标板。"}
                        将备份启动区域和当前应用，再核对启动分区并刷写。小屏会重启，请保持供电和 USB 连接。备份包含设备配置，请妥善保管。
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter><AlertDialogCancel>取消</AlertDialogCancel>
                      <AlertDialogAction onClick={() => void updateFirmware()}>校验、备份并刷写</AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </div>
              {firmwareMessage && <p role="status" className="whitespace-pre-line break-all text-sm text-zinc-400">{firmwareMessage}</p>}
            </CardContent>
          </Card>
        </TabsContent>}
    </main>
    {notice.message && <div className="desktop-notice" role="status">{notice.message}</div>}
  </Tabs>
}
