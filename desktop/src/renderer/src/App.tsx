import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react"
import { Activity, AudioLines, Battery, Bluetooth, Cable, Check, Copy, Minus, Square, X, CodeXml, Cpu, FileUp, Monitor, Radio, RefreshCw, Router, Settings, ShieldCheck, SlidersHorizontal, Sun, Tablet, Volume2, VolumeX, Zap } from "lucide-react"
import type { ControlName, ControlTarget, DiagnosticsReport, FirmwareImage, LanDevice, MonitorConnectionInfo, MonitorDisplaySummary, MonitorInputTarget, MonitorStatus, MonitorSystem, MonitorTransport, UsbDevice } from "../../shared/contracts"
import { connectBle } from "./ble"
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
  const initializedRef = useRef(false)
  const [message, setMessage] = useState("")
  const [refreshing, setRefreshing] = useState(false)
  useEffect(() => {
    if (!message) return
    const timeout = window.setTimeout(() => setMessage(""), 4200)
    return () => window.clearTimeout(timeout)
  }, [message])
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
  const [verifiedChip, setVerifiedChip] = useState("")
  const [firmware, setFirmware] = useState<FirmwareImage | null>(null)
  const [diagnostics, setDiagnostics] = useState<DiagnosticsReport | null>(null)
  useEffect(() => window.azoria.desktop.onMessage(setMessage), [])

  useEffect(() => {
    localStorage.setItem("azoria.developerMode", developerMode ? "1" : "0")
    if (!developerMode && tab === "developer") setTab("touch")
  }, [developerMode, tab])

  const refresh = useCallback(async (notify = false) => {
    try {
      await window.azoria.monitor.status()
      const next = await window.azoria.monitor.controlState()
      if (pendingCountRef.current || editingRef.current) return
      setStatus(next.status)
      setConnection(next.connection)
      setActiveDisplayId(next.connection.displayId)
      setInputTargets(next.targets)
      setOnline(next.connection.transport !== "unavailable")
      if (notify) setMessage(next.connection.transport !== "unavailable" ? "显示器已连接" : "未检测到可用显示器")
    }
    catch (error) {
      if (pendingCountRef.current) return
      setOnline(false)
      if (notify) setMessage(error instanceof Error ? error.message : "显示器未连接")
    }
  }, [])
  const refreshDisplays = useCallback(async () => {
    try {
      const next = await window.azoria.monitor.listDisplays()
      setDisplays(next.displays)
      setActiveDisplayId(next.activeDisplayId)
    }
    catch { /* DDC/CI enumeration is retried when the display page refreshes. */ }
  }, [])
  const refreshSnapshot = useCallback(async () => {
    try {
      const next = await window.azoria.monitor.controlState()
      if (pendingCountRef.current || editingRef.current) return
      setStatus(next.status)
      setConnection(next.connection)
      setActiveDisplayId(next.connection.displayId)
      setInputTargets(next.targets)
      setOnline(next.connection.transport !== "unavailable")
    }
    catch { /* The background loop will retry the next DDC/CI read. */ }
  }, [])
  const detectUsb = useCallback(async (notify = true) => {
    if (detectingRef.current) return
    detectingRef.current = true
    setUsbDetecting(true)
    try {
      const devices = await window.azoria.device.listUsb()
      setUsb(devices)
      setSelectedUsb(current => verifiedTouch(devices, current)?.path
        ?? devices.find(device => device.path === current)?.path ?? devices[0]?.path ?? "")
      setVerifiedChip("")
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
      void refresh()
      void refreshDisplays()
      void detectUsb(false)
      void discoverLan()
    }
    const statusTimer = window.setInterval(() => {
      if (!editingRef.current && pendingCountRef.current === 0) void refreshSnapshot()
    }, 2000)
    const connectionTimer = window.setInterval(() => { if (!editingRef.current && pendingCountRef.current === 0) void refresh() }, 30000)
    const lanTimer = window.setInterval(() => void refreshLan(), 2000)
    return () => { window.clearInterval(statusTimer); window.clearInterval(connectionTimer); window.clearInterval(lanTimer) }
  }, [refresh, refreshDisplays, detectUsb, discoverLan, refreshLan, refreshSnapshot])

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
    const request = ++controlRequestsRef.current[control]
    pendingCountRef.current++
    setPendingControls((current) => new Set(current).add(control))
    if (control === "input") setMessage("正在发送输入源切换指令")
    try {
      const next = await window.azoria.monitor.control({ control, value, final: true })
      if (request !== controlRequestsRef.current[control]) return
      setStatus((current) => ({ ...current, [control]: next[control] }))
      if (control === "input") {
        const nextState = await window.azoria.monitor.controlState()
        if (request !== controlRequestsRef.current[control]) return
        setStatus(nextState.status)
        setConnection(nextState.connection)
        setInputTargets(nextState.targets)
        setActiveDisplayId(nextState.connection.displayId)
      }
      setOnline(true)
      setMessage(control === "input" ? "已发送输入源切换指令" : "已保存到显示器")
    }
    catch (error) { if (request === controlRequestsRef.current[control]) setMessage(error instanceof Error ? error.message : "控制失败") }
    finally {
      pendingCountRef.current = Math.max(0, pendingCountRef.current - 1)
      if (request === controlRequestsRef.current[control]) {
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
        setMessage(`已选择固件 ${selected.version}`)
      }
    }).catch((error) => setMessage(error instanceof Error ? error.message : "固件选择失败"))
  }

  const locked = busy || pendingControls.size > 0
  const sliderProps = {
    online, disabled: locked,
    onEditingChange: (editing: boolean) => { editingRef.current = editing },
  }
  const reload = async () => {
    setRefreshing(true)
    try { await Promise.all([refresh(true), refreshDisplays()]) }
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
      <Button variant="ghost" size="icon" className="header-tool refresh-tool" aria-label="刷新显示器" title="刷新显示器"
        disabled={refreshing || locked} onClick={() => void reload()}><RefreshCw className={refreshing ? "animate-spin" : ""} /></Button>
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
          pending={pendingControls.has("input")} disabled={busy || [...pendingControls].some(control => control !== "input")}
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

       <TabsContent value="computer"><ComputerStatusCard /></TabsContent>
       <TabsContent value="settings" className="space-y-5">
         <DesktopSettingsCard onMessage={setMessage} />
         <Card className="flex items-center justify-between p-6">
           <Label htmlFor="developer-mode">开发者模式</Label>
           <Switch id="developer-mode" checked={developerMode} onCheckedChange={setDeveloperMode} />
         </Card>
       </TabsContent>

        <TabsContent value="power">
          <PowerPage />
        </TabsContent>

        <TabsContent value="music" className="grid gap-5">
          <MusicLyricsCard />
        </TabsContent>

        <TabsContent value="usage">
          <CodexUsagePage />
        </TabsContent>

        <TabsContent value="touch" className="grid gap-5 lg:grid-cols-2">
          <Card className="lg:col-span-2"><CardHeader><CardTitle>Touch 跟随模式</CardTitle><CardDescription>多台电脑使用 YangCi 时，在只需要岛仔的电脑上开启。开启后本机不连接或控制 Touch，岛仔和本机显示器功能仍可使用。设置只保存在这台电脑，切换后 YangCi 会自动重启。</CardDescription></CardHeader><CardContent><div className="flex items-center justify-between gap-4"><Label htmlFor="touch-follow-mode">{touchFollowMode ? "跟随模式已开启" : "跟随模式"}</Label><Switch id="touch-follow-mode" checked={touchFollowMode === true} disabled={touchFollowMode === null || changingTouchMode} onCheckedChange={value => void changeTouchMode(value)} /></div></CardContent></Card>
          {touchFollowMode === false && <>
          <Card><CardHeader><CardTitle>AZORIA Touch</CardTitle></CardHeader><CardContent className="space-y-4">
            {usb.filter(device => device.verified).length > 1 && <Select value={touch?.path} disabled={usbLocked}
              onValueChange={path => { wifi.resetConfirmation(); setSelectedUsb(path); setVerifiedChip("") }}>
              <SelectTrigger aria-label="选择要配置的 Touch"><SelectValue /></SelectTrigger>
              <SelectContent>{usb.filter(device => device.verified).map(device =>
                <SelectItem key={device.path} value={device.path}>{device.name}</SelectItem>)}</SelectContent>
            </Select>}
            {lanDevices.length ? <div className="space-y-2">{lanDevices.map((device) => <div key={device.id} className="rounded-lg border border-white/10 bg-black p-5"><div className="flex items-center justify-between"><p className="font-medium">{device.name}</p><Badge variant="outline" className="border-white/10"><Check />已连接</Badge></div></div>)}</div> : touch ? <div className="rounded-lg border border-white/10 bg-black p-5"><div className="flex items-center justify-between"><div><p className="font-medium">{touch.name}</p><p className="mt-1 text-sm text-zinc-500">USB 已连接{bleName ? " · 蓝牙已连接" : ""}</p></div><Badge variant="outline" className="border-white/10"><Check />已识别</Badge></div></div> : bleName ? <div className="rounded-lg border border-white/10 bg-black p-5"><div className="flex items-center justify-between"><div><p className="font-medium">{bleName}</p><p className="mt-1 text-sm text-zinc-500">蓝牙已连接</p></div><Badge variant="outline" className="border-white/10"><Bluetooth />已识别</Badge></div></div> : <div className="rounded-lg border border-dashed border-white/10 p-8 text-center text-sm text-zinc-500">未发现 AZORIA Touch</div>}<div className="grid grid-cols-2 gap-2"><Button variant="outline" disabled={usbLocked} onClick={() => void detectUsb()}><RefreshCw />{usbDetecting ? "正在检测…" : "重新检测 USB"}</Button>{touch && !blePrepared && <Button variant="outline" disabled={usbLocked} onClick={prepareBluetooth}><Cable />准备蓝牙</Button>}<Button variant="outline" disabled={bleConnecting} onClick={connectBluetooth}><Bluetooth />{bleName ? "蓝牙已连接" : bleConnecting ? "正在连接" : "连接蓝牙"}</Button></div></CardContent></Card>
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
          <div className="lg:col-span-2"><TouchSleepCard onMessage={setMessage} /></div>
          <div className="lg:col-span-2"><WallpaperCard devices={lanDevices} onMessage={setMessage} /></div>
          </>}
        </TabsContent>

        <TabsContent value="diagnostics" className="grid gap-5 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2"><Activity />控制健康</CardTitle>
              <CardDescription>最近 {diagnostics?.summary.recordCount ?? 0} 条事件</CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <div className="grid grid-cols-2 gap-x-8 gap-y-4 text-sm">
                <div className="flex justify-between"><span className="text-zinc-400">成功率</span><span className="font-mono tabular-nums">{metricValue(diagnostics?.summary.control.successRate, "%")}</span></div>
                <div className="flex justify-between"><span className="text-zinc-400">请求数</span><span className="font-mono tabular-nums">{diagnostics?.summary.control.requests ?? 0}</span></div>
                <div className="flex justify-between"><span className="text-zinc-400">平均耗时</span><span className="font-mono tabular-nums">{durationValue(diagnostics?.summary.control.averageDurationMs)}</span></div>
                <div className="flex justify-between"><span className="text-zinc-400">P95 耗时</span><span className="font-mono tabular-nums">{durationValue(diagnostics?.summary.control.p95DurationMs)}</span></div>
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
              <CardTitle className="flex items-center gap-2"><Radio />最近事件</CardTitle>
              <CardDescription>自动刷新</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {(diagnostics?.records ?? []).slice(-8).reverse().map((record) => (
                <div key={`${record.timestamp}-${record.event}`} className="space-y-1 border-b border-white/5 pb-2 text-sm last:border-0">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-mono text-xs text-zinc-500">{new Date(record.timestamp).toLocaleTimeString()}</span>
                    <Badge variant={record.level === "error" ? "destructive" : "outline"} className={record.level === "error" ? "" : "border-white/10"}>{record.level}</Badge>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-medium">{record.event}</span>
                    <span className="font-mono text-xs text-zinc-500">{record.control ?? "--"}</span>
                  </div>
                  {record.message && <p className="text-xs text-zinc-500">{record.message}</p>}
                </div>
              ))}
              {!diagnostics?.records.length && <p className="text-sm text-zinc-500">暂无事件</p>}
            </CardContent>
          </Card>
        </TabsContent>

        {developerMode && <TabsContent value="developer" className="grid gap-5 lg:grid-cols-2">
          <Card><CardHeader><CardTitle className="flex items-center gap-2"><Cable />固件刷写</CardTitle></CardHeader><CardContent className="space-y-4">{usb.length > 1 && <Select value={selectedUsb} disabled={usbLocked} onValueChange={(value) => { setSelectedUsb(value); setVerifiedChip("") }}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent>{usb.map((device) => <SelectItem key={device.path} value={device.path}>{device.name}</SelectItem>)}</SelectContent></Select>}{selectedDevice ? <div className="rounded-lg border border-white/10 bg-black p-4 text-sm text-zinc-400"><div className="flex items-center justify-between gap-3"><p className="text-white">{selectedDevice.name}</p><Badge variant="outline" className="border-white/10">{verifiedChip || (selectedDevice.verified ? "USB 身份已验证" : "ESP32-S3 候选设备")}</Badge></div><p className="mt-2 font-mono text-xs">{selectedDevice.path}</p></div> : <div className="rounded-lg border border-dashed border-white/10 p-8 text-center text-sm text-zinc-500">没有可刷写的 AZORIA Touch</div>}<Button variant="outline" className="w-full" onClick={selectFirmware}><FileUp />{firmware ? `${firmware.name} · ${firmware.version}` : "选择固件"}</Button><AlertDialog><AlertDialogTrigger asChild><Button className="w-full" disabled={touchFollowMode !== false || !selectedUsb || !firmware || usbLocked}><Zap />刷写固件</Button></AlertDialogTrigger><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>刷写 AZORIA Touch {firmware?.version}？</AlertDialogTitle><AlertDialogDescription>目标 {verifiedChip || "ESP32-S3"}，固件校验通过后写入。</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction onClick={() => { if (!firmware) return; setBusy(true); void window.azoria.device.verifyUsb(selectedUsb).then((identity) => { setVerifiedChip(identity.chip); return window.azoria.device.flash(selectedUsb, firmware.path, firmware.sha256) }).then(() => { setMessage("固件刷写完成"); void detectUsb(); void discoverLan() }).catch((error) => setMessage(error instanceof Error ? error.message : "身份校验或刷写失败")).finally(() => setBusy(false)) }}>校验并开始刷写</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog></CardContent></Card>
          <Card><CardHeader><CardTitle className="flex items-center gap-2"><ShieldCheck />开发诊断</CardTitle></CardHeader><CardContent className="space-y-3 text-sm"><div className="flex justify-between rounded-lg border border-white/10 p-4"><span className="text-zinc-400">显示器配置表</span><span>{connection.profileName}</span></div><div className="flex justify-between rounded-lg border border-white/10 p-4"><span className="text-zinc-400">控制路径</span><span>{transportLabel(connection.transport, displays.find((display) => display.id === connection.displayId)?.system)}</span></div><div className="flex justify-between rounded-lg border border-white/10 p-4"><span className="text-zinc-400">USB 候选过滤</span><span>Espressif + MAC</span></div><div className="flex justify-between rounded-lg border border-white/10 p-4"><span className="text-zinc-400">刷写前校验</span><span>ESP32-S3 + MAC 一致</span></div></CardContent></Card>
        </TabsContent>}
    </main>
    {message && <div className="desktop-notice" role="status">{message}</div>}
  </Tabs>
}
