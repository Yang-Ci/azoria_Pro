import { MonitorCheck } from "lucide-react"
import { useEffect, useState } from "react"
import type { MonitorDisplaySummary, SharedDisplaySettings, SharedDisplaySnapshot } from "../../../shared/contracts"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

const inputs = [{ value: "auto", label: "自动识别" }, { value: "dp1", label: "DisplayPort" },
  { value: "hdmi1", label: "HDMI 1" }, { value: "hdmi2", label: "HDMI 2" }, { value: "usbc", label: "USB-C" }] as const

export function SharedDisplaysCard() {
  const [state, setState] = useState<SharedDisplaySnapshot | null>(null)
  const [draft, setDraft] = useState<SharedDisplaySettings | null>(null)
  const [displays, setDisplays] = useState<MonitorDisplaySummary[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  useEffect(() => {
    let active = true
    void Promise.all([window.azoria.sharedDisplays.snapshot(), window.azoria.monitor.listDisplays()]).then(([value, list]) => {
      if (!active) return
      setState(value); setDraft({ enabled: value.enabled, displays: value.displays })
      setDisplays(list.displays.filter(display => display.transport !== "internal-panel" && display.connector))
    }).catch(() => { if (active) setError("共享显示器设置读取失败") })
    const timer = window.setInterval(() => {
      void window.azoria.sharedDisplays.snapshot().then(value => { if (active) setState(value) }).catch(() => undefined)
    }, 2000)
    return () => { active = false; window.clearInterval(timer) }
  }, [])
  const save = async (restore = false) => {
    if (!draft) return
    setBusy(true); setError("")
    try {
      const value = await (restore ? window.azoria.sharedDisplays.restore() : window.azoria.sharedDisplays.save(draft))
      setState(value); setDraft({ enabled: value.enabled, displays: value.displays })
    } catch (cause) { setError(cause instanceof Error ? cause.message : "共享显示器设置保存失败") }
    finally { setBusy(false) }
  }
  const rows = [...displays, ...(draft?.displays ?? []).filter(item => !displays.some(display => display.id === item.displayId))
    .map(item => ({ id: item.displayId, name: `未连接显示器 · ${item.displayId}`, index: 0 }))]
  const dirty = draft && state && JSON.stringify(draft) !== JSON.stringify({ enabled: state.enabled, displays: state.displays })
  return <Card><CardHeader><CardTitle><MonitorCheck />共享显示器自动交接</CardTitle><CardDescription>切到其他电脑时暂时移除共享屏，切回时恢复，避免窗口留在不可见的屏幕上。</CardDescription></CardHeader>
    <CardContent className="space-y-4">
      {!state && !error && <p role="status" className="text-sm text-muted-foreground">正在读取设置…</p>}
      {state && !state.supported && <p role="status" className="text-sm text-muted-foreground">目前支持 Ubuntu / GNOME。每台参与交接的电脑需要启用此功能。</p>}
      {draft && (state?.supported || !!state?.suspendedDisplayIds.length) && <>
        <div className="flex items-center justify-between gap-4"><Label htmlFor="shared-displays-enabled">启用自动交接</Label>
          <Switch id="shared-displays-enabled" checked={draft.enabled} disabled={busy || !state?.supported} onCheckedChange={enabled => setDraft({ ...draft, enabled })} /></div>
        {dirty && <p role="status" className="text-xs text-amber-300">修改尚未保存</p>}
        {state?.supported && <details className="text-xs leading-5 text-muted-foreground"><summary>如何设置共享屏与输入口</summary>
          <p>每台电脑分别启用交接。勾选共享屏，保留“自动识别”并保存。把 YangCi 移到正显示本机画面的共享屏上，点击窗口记住输入口。重新接线后再点一次即可更新。</p>
        </details>}
        {!rows.length && <p className="text-sm text-muted-foreground">未检测到可交接的外接显示器。</p>}
        {rows.map(display => {
          const mapping = draft.displays.find(item => item.displayId === display.id)
          const learned = state?.learnedInputs.find(item => item.displayId === display.id)
          const suspended = state?.suspendedDisplayIds.includes(display.id)
          return <div key={display.id} className="flex flex-wrap items-center gap-3 rounded-md border border-border p-3">
            <input type="checkbox" id={`shared-${display.id}`} checked={!!mapping} disabled={busy || !state?.supported}
              className="size-4 accent-white" onChange={event => setDraft({ ...draft, displays: event.target.checked
                ? [...draft.displays, { displayId: display.id, input: "auto" }] : draft.displays.filter(item => item.displayId !== display.id) })} />
            <div className="min-w-40 flex-1"><Label htmlFor={`shared-${display.id}`}>{display.name}</Label>
              {mapping && <p className="mt-1 text-xs text-muted-foreground">{suspended ? "已切走，等待本机输入源恢复" : mapping.input === "auto"
                ? learned ? `已识别本机接入 ${inputs.find(item => item.value === learned.input)?.label}` : "等待在此屏幕上点击 YangCi 以识别输入口" : "使用指定的本机输入口"}</p>}</div>
            {mapping && <Select value={mapping.input} disabled={busy || !state?.supported} onValueChange={input => setDraft({ ...draft,
              displays: draft.displays.map(item => item.displayId === display.id ? { ...item, input: input as typeof item.input } : item) })}>
              <SelectTrigger aria-label={`${display.name}本机输入口`} className="w-36"><SelectValue /></SelectTrigger>
              <SelectContent>{inputs.map(input => <SelectItem key={input.value} value={input.value}>{input.label}</SelectItem>)}</SelectContent>
            </Select>}
          </div>
        })}
        <div className="flex flex-wrap gap-2"><Button disabled={busy || !state?.supported || !dirty || draft.enabled && !draft.displays.length} onClick={() => void save()}>{busy ? "正在保存…" : "保存交接设置"}</Button>
          {!!state?.suspendedDisplayIds.length && <Button variant="outline" disabled={busy} onClick={() => void save(true)}>恢复屏幕并停止交接</Button>}</div>
      </>}
      {(error || state?.error) && <p role="alert" className="text-sm text-red-400">{error || state?.error}</p>}
    </CardContent></Card>
}
