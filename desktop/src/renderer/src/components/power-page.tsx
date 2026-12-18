import { useEffect, useRef, useState } from "react"
import { Battery, Bluetooth, Zap } from "lucide-react"
import { Card } from "@/components/ui/card"
import { TouchSleepCard } from "./touch-sleep-card"
import { DisplayScheduleCard } from "./display-schedule-card"
import type { ExternalPowerAction, ExternalPowerState, PowerData, PowerMode, DisplaySchedule } from "../../../shared/contracts"

const modeNames: Record<PowerMode, string> = { performance: "性能模式", balanced: "均衡模式", "power-saver": "节电模式", unknown: "未提供电源模式" }
const batteryNames: Record<PowerData["batteryStatus"], string> = { charging: "正在充电", discharging: "使用电池", full: "已充满", "no-battery": "未检测到电池", unknown: "电池状态未知" }
const emptyData: PowerData = { available: false, batteryLevel: null, batteryStatus: "unknown", devices: [], mode: "unknown", sampledAt: null, error: null }
const emptyPower: ExternalPowerState = { supported: false, off: false, externalCount: 0, internalAvailable: false, linked: false, scheduleActive: false, busy: false, error: null }

function BatteryBar({ value }: { value: number | null }) {
  return <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800"><div className={`h-full transition-[width] duration-300 motion-reduce:transition-none ${value !== null && value <= 20 ? "bg-orange-400" : "bg-primary"}`} style={{ width: `${value ?? 0}%` }} /></div>
}

type Section = "display" | "touch"
export function PowerPage({ section, onSectionChange }: { section: Section; onSectionChange(value: Section): void }) {
  const [data, setData] = useState(emptyData)
  const [external, setExternal] = useState(emptyPower)
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState("")
  const controlGeneration = useRef(0)
  useEffect(() => {
    let mounted = true, reading = false
    const refresh = async () => {
      if (reading) return
      reading = true
      const generation = controlGeneration.current
      try {
        const [power, screens] = await Promise.all([window.azoria.power.data(), window.azoria.power.externalState()])
        if (mounted && generation === controlGeneration.current) { setData(power); setExternal(screens) }
      } catch { if (mounted) setNotice("电源数据读取失败，正在重试") }
      finally { reading = false }
    }
    void refresh()
    const timer = window.setInterval(() => { void refresh() }, 5000)
    return () => { mounted = false; window.clearInterval(timer) }
  }, [])
  const control = async (action: ExternalPowerAction, holdMinutes?: number) => {
    controlGeneration.current++
    setPending(true); setNotice("")
    try { setExternal(await window.azoria.power.externalControl(action, holdMinutes)); setNotice(action === "off" ? "外接屏已熄灭，笔记本内屏保持开启" : action === "on" ? "外接屏已恢复" : action === "auto" ? "自动计划已恢复" : "旧版联动已关闭") }
    catch (error) { setNotice(error instanceof Error ? error.message : "外接屏控制失败") }
    finally { controlGeneration.current++; setPending(false) }
  }
  const saveSchedule = async (plan: DisplaySchedule) => {
    controlGeneration.current++
    setPending(true)
    try { setExternal(await window.azoria.power.updateSchedule(plan)); setNotice("外接屏每周计划已保存") }
    finally { controlGeneration.current++; setPending(false) }
  }
  return <>
    <header className="page-heading">
      <h1>电源管理</h1>
      <div className="section-switch" role="group" aria-label="选择电源设置">
        <button aria-pressed={section === "display"} onClick={() => onSectionChange("display")}>外接屏</button>
        <button aria-pressed={section === "touch"} onClick={() => onSectionChange("touch")}>Touch 背光</button>
      </div>
    </header>
    <Card className="metric-strip power-summary">
      <div>
        <span><Battery />电脑电池</span>
        <div className="flex justify-between gap-2"><span>{batteryNames[data.batteryStatus]}</span>
          {data.batteryLevel !== null && <strong>{data.batteryLevel}%</strong>}</div>
        {data.batteryLevel !== null && <BatteryBar value={data.batteryLevel} />}
        {data.error && <p role="status" className="text-xs text-zinc-400">{data.error}</p>}
      </div>
      <div>
        <span><Bluetooth />蓝牙设备</span>
        {data.devices.map(device => <div key={device.name} className="space-y-2">
          <div className="flex justify-between gap-3"><span>{device.name}</span><strong>{device.level === null ? "未提供电量" : `${device.level}%`}</strong></div>
          {device.level !== null && <BatteryBar value={device.level} />}
        </div>)}
        {!data.devices.length && <p>{data.available ? "暂无电量信息" : "未获取设备信息"}</p>}
      </div>
      <div><span><Zap />电源模式</span><p>{modeNames[data.mode]}</p></div>
    </Card>
    {(notice || external.error) && <p role="status" className="text-sm text-zinc-300">{notice || external.error}</p>}
    <div hidden={section !== "display"}>
      <DisplayScheduleCard state={external} pending={pending} onControl={control} onSave={saveSchedule} onMessage={setNotice} />
    </div>
    <div hidden={section !== "touch"}>
      <TouchSleepCard onMessage={setNotice} />
    </div>
  </>
}
