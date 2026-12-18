import { useCallback, useEffect, useId, useState } from "react"
import { CalendarDays, Clock3, MoonStar, RotateCw } from "lucide-react"
import type { TouchRotationSettings, TouchSleepSettings, TouchSleepUpdate } from "../../../shared/contracts"
import { allSleepWeekdays, isTouchSleepActive, isTouchSleepPaused, localSleepDate, sleepDayLabels, sleepResumeDate, sleepWeekdays, sleepWeekdaysText, sleepWeekend } from "../../../shared/touch-sleep"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"

const defaults: TouchSleepSettings = {
  enabled: false,
  startMinutes: 23 * 60,
  endMinutes: 7 * 60,
  weekdays: [...allSleepWeekdays],
  resumeDate: null,
  active: false,
}

const defaultRotation: TouchRotationSettings = { degrees: 0 }

function timeValue(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`
}

function parseTime(value: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value)
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  return hours >= 0 && hours < 24 && minutes >= 0 && minutes < 60
    ? hours * 60 + minutes
    : null
}

export function TouchSleepCard({ onMessage, onEditSleep }: { onMessage(message: string): void; onEditSleep?: () => void }) {
  const showRotation = Boolean(onEditSleep)
  const id = useId()
  const [settings, setSettings] = useState(defaults)
  const [rotation, setRotation] = useState(defaultRotation)
  const [start, setStart] = useState(timeValue(defaults.startMinutes))
  const [end, setEnd] = useState(timeValue(defaults.endMinutes))
  const [days, setDays] = useState(defaults.weekdays)
  const [holiday, setHoliday] = useState(false)
  const [resumeDate, setResumeDate] = useState("")
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [now, setNow] = useState(() => new Date())

  const load = useCallback(async () => {
    try {
      const [nextSleep, nextRotation] = await Promise.all([
        window.azoria.touchSleep.settings(),
        showRotation ? window.azoria.touchRotation.settings() : Promise.resolve(defaultRotation),
      ])
      setSettings({ ...nextSleep, weekdays: nextSleep.weekdays ?? [...allSleepWeekdays], resumeDate: nextSleep.resumeDate ?? null })
      setStart(timeValue(nextSleep.startMinutes))
      setEnd(timeValue(nextSleep.endMinutes))
      setDays(nextSleep.weekdays ?? [...allSleepWeekdays])
      setHoliday(Boolean(nextSleep.resumeDate))
      setResumeDate(nextSleep.resumeDate ?? "")
      setRotation(nextRotation)
    } catch (error) {
      onMessage(error instanceof Error ? error.message : "Touch 设置读取失败")
    } finally {
      setLoading(false)
    }
  }, [onMessage, showRotation])

  useEffect(() => { void load() }, [load])
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 15_000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    let mounted = true
    const timer = window.setInterval(() => {
      void window.azoria.touchSleep.settings().then(next => {
        if (mounted) setSettings(current => ({ ...current, externalFollow: next.externalFollow }))
      }).catch(() => undefined)
    }, 5000)
    return () => { mounted = false; window.clearInterval(timer) }
  }, [])

  const update = async (enabled: boolean) => {
    const startMinutes = parseTime(start)
    const endMinutes = parseTime(end)
    if (startMinutes === null || endMinutes === null || startMinutes === endMinutes) {
      onMessage("息屏开始和结束时间必须不同")
      return
    }
    if (!days.length) { onMessage("请至少选择一个执行日期"); return }
    const requestDate = holiday && (resumeDate !== settings.resumeDate || isTouchSleepPaused(settings)) ? resumeDate : null
    if (requestDate !== null && (!sleepResumeDate(requestDate) || sleepResumeDate(requestDate)! <= new Date())) {
      onMessage("恢复日期请选择明天或以后的日期")
      return
    }
    const input: TouchSleepUpdate = { enabled, startMinutes, endMinutes, weekdays: days, resumeDate: requestDate }
    setSaving(true)
    try {
      const next = await window.azoria.touchSleep.update(input)
      setSettings(next)
      setStart(timeValue(next.startMinutes))
      setEnd(timeValue(next.endMinutes))
      setDays(next.weekdays)
      setHoliday(Boolean(next.resumeDate))
      setResumeDate(next.resumeDate ?? "")
      setNow(new Date())
      onMessage(enabled ? "定时息屏计划已保存" : "定时息屏已关闭，计划已保存")
    } catch (error) {
      onMessage(error instanceof Error ? error.message : "Touch 息屏设置保存失败")
    } finally {
      setSaving(false)
    }
  }

  const rotateClockwise = async () => {
    setRotating(true)
    try {
      const next = await window.azoria.touchRotation.rotateClockwise()
      setRotation(next)
      onMessage(`Touch 屏幕方向已保存为 ${next.degrees}°，连接后自动同步`)
    } catch (error) {
      onMessage(error instanceof Error ? error.message : "Touch 旋转设置保存失败")
    } finally {
      setRotating(false)
    }
  }

  const following = Boolean(settings.externalFollow)
  const active = settings.externalFollow ? !settings.externalFollow.awake : isTouchSleepActive(settings, now)
  const paused = !following && settings.enabled && isTouchSleepPaused(settings, now)
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  const blocked = loading || saving || following
  const resume = sleepResumeDate(resumeDate)
  const selectedResumeDate = holiday && (resumeDate !== settings.resumeDate || isTouchSleepPaused(settings, now)) ? resumeDate : null
  const invalidHoliday = selectedResumeDate !== null && (!resume || resume <= now)
  const dirty = start !== timeValue(settings.startMinutes) || end !== timeValue(settings.endMinutes) ||
    [...days].sort().join() !== [...settings.weekdays].sort().join() ||
    selectedResumeDate !== (isTouchSleepPaused(settings, now) ? settings.resumeDate : null)
  const invalid = !days.length || parseTime(start) === null || parseTime(end) === null || start === end ||
    invalidHoliday
  const toggleDay = (day: number) => setDays(current => current.includes(day) ? current.filter(value => value !== day) : [...current, day])

  const status = loading ? "正在读取…" : following ? active ? "跟随息屏" : "跟随亮屏" :
    !settings.enabled ? "未启用" : paused ? "假期暂停" : active ? "当前息屏" : "当前亮屏"
  if (onEditSleep) return <div className="device-settings">
    <div>
      <span>屏幕方向 · {rotation.degrees}°</span>
      <Button size="sm" variant="outline" disabled={loading || rotating} onClick={() => void rotateClockwise()}>
        <RotateCw />{rotating ? "正在保存…" : "旋转 90°"}
      </Button>
    </div>
    <div>
      <span>背光计划 · {status}</span>
      <Button size="sm" variant="outline" onClick={onEditSleep}><Clock3 />电源设置</Button>
    </div>
  </div>

  return <Card>
    <CardHeader className="flex flex-row items-start justify-between space-y-0">
      <div>
        <CardTitle><MoonStar />Touch 独立息屏</CardTitle>
        <CardDescription>{following ? "正在跟随外接屏，独立计划已暂停。可在外接屏设置里关闭跟随并保存。" : "仅控制小屏背光。仍可在 Touch 上手动开关外接屏。"}</CardDescription>
      </div>
      <Badge variant="outline">{status}</Badge>
    </CardHeader>
    <CardContent className="space-y-4">
      {!following && <div className="plan-grid">
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <Label htmlFor={`${id}-enabled`}>启用定时息屏</Label>
            <Switch id={`${id}-enabled`} checked={settings.enabled} disabled={blocked} onCheckedChange={(checked) => void update(checked)} />
          </div>
          <fieldset disabled={blocked} className="space-y-3">
            <legend className="mb-3 text-sm font-medium">重复日期</legend>
            <div className="flex flex-wrap gap-2">
              {[{ label: "每天", value: allSleepWeekdays }, { label: "周一至周五", value: sleepWeekdays }, { label: "周末", value: sleepWeekend }].map(preset =>
                <Button key={preset.label} type="button" size="sm" variant="outline" aria-pressed={[...days].sort().join() === preset.value.join()} onClick={() => setDays([...preset.value])}>{preset.label}</Button>)}
            </div>
            <div className="grid grid-cols-7 gap-2">
              {[1, 2, 3, 4, 5, 6, 0].map(day => <Button key={day} type="button" variant={days.includes(day) ? "default" : "outline"} aria-label={`星期${["日", "一", "二", "三", "四", "五", "六"][day]}`} aria-pressed={days.includes(day)} className="h-11 px-0" onClick={() => toggleDay(day)}>{sleepDayLabels[day]}</Button>)}
            </div>
            {!days.length && <p role="alert" className="text-sm text-red-400">请至少选择一天。</p>}
            <p className="text-xs leading-relaxed text-zinc-500">跨午夜按开始日计算，不自动匹配节假日或调休。</p>
          </fieldset>
        </div>
        <div className="space-y-4">
          <div className="grid grid-cols-[1fr_auto_1fr] items-end gap-3">
            <div className="space-y-2">
              <Label htmlFor={`${id}-start`}>Touch 熄屏时间</Label>
              <input id={`${id}-start`} type="time" value={start} disabled={blocked} onChange={(event) => setStart(event.target.value)} className="h-10 w-full rounded-md border border-white/10 bg-black px-3 text-sm outline-none focus:border-white/30" />
            </div>
            <span className="pb-2 text-sm text-zinc-600">至</span>
            <div className="space-y-2">
              <Label htmlFor={`${id}-end`}>Touch 亮屏时间</Label>
              <input id={`${id}-end`} type="time" value={end} disabled={blocked} onChange={(event) => setEnd(event.target.value)} className="h-10 w-full rounded-md border border-white/10 bg-black px-3 text-sm outline-none focus:border-white/30" />
            </div>
          </div>
          {(start === end || parseTime(start) === null || parseTime(end) === null) && <p role="alert" className="text-sm text-red-400">请选择不同的有效开始和结束时间。</p>}
          <div className="space-y-4 rounded-lg border border-white/10 p-4">
            <div className="flex items-center justify-between gap-4">
              <div><Label htmlFor={`${id}-holiday`} className="flex items-center gap-2"><CalendarDays className="size-4" />假期暂停</Label><p className="mt-1 text-sm text-zinc-500">到期恢复自动息屏。暂停期间仍可手动控制。</p></div>
              <Switch id={`${id}-holiday`} checked={selectedResumeDate !== null} disabled={blocked} onCheckedChange={checked => { setHoliday(checked); if (checked && (!resume || resume <= now)) setResumeDate(localSleepDate(tomorrow)) }} />
            </div>
            {selectedResumeDate !== null && <div className="space-y-2">
              <Label htmlFor={`${id}-resume`}>恢复日期</Label>
              <input id={`${id}-resume`} type="date" value={resumeDate} min={localSleepDate(tomorrow)} max="2099-12-31" disabled={blocked} aria-invalid={invalidHoliday} onChange={event => setResumeDate(event.target.value)} className="h-10 w-full rounded-md border border-white/10 bg-black px-3 text-sm outline-none focus:border-white/30" />
              {invalidHoliday && <p role="alert" className="text-sm text-red-400">恢复日期请选择明天或以后的日期。</p>}
              <p className="text-xs text-zinc-500">恢复日期当天 00:00 起自动恢复。关闭假期暂停并保存，可提前恢复。</p>
            </div>}
          </div>
        </div>
      </div>}
      <div className="space-y-2 rounded-lg bg-white/[0.03] p-3 text-sm text-zinc-400">
        <p>{following ? "独立息屏时段（已暂停） · " : "息屏时段 · "}{sleepWeekdaysText(settings.weekdays)} · {timeValue(settings.startMinutes)} 至{settings.startMinutes > settings.endMinutes ? "次日 " : " "}{timeValue(settings.endMinutes)}</p>
        {paused && <p className="text-amber-300">假期暂停中，{settings.resumeDate} 00:00 恢复。</p>}
        {dirty && <p role="status" className="text-amber-300">更改尚未保存</p>}
      </div>
      {!following && <Button disabled={blocked || invalid || !dirty} onClick={() => void update(settings.enabled)}>
        <Clock3 />{saving ? "正在保存…" : "保存息屏计划"}
      </Button>}
    </CardContent>
  </Card>
}
