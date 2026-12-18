import { useEffect, useId, useState } from "react"
import { ArrowDown, ArrowUp, Cpu, MemoryStick } from "lucide-react"
import type { ComputerSnapshot } from "../../../shared/contracts"
import { Card, CardTitle } from "@/components/ui/card"

function rate(value: number | null): string { return value === null ? "--" : value >= 1048576 ? `${(value / 1048576).toFixed(1)} MB/s` : `${(value / 1024).toFixed(1)} KB/s` }
function Trend({ values, maximum, label }: { values: Array<number | null>; maximum: number; label: string }) {
  const id = useId()
  const segments: { x: number; y: number }[][] = []
  values.forEach((value, index) => {
    if (value === null) return
    if (!index || values[index - 1] === null) segments.push([])
    segments.at(-1)!.push({ x: 500 * index / Math.max(1, values.length - 1), y: 96 - 90 * Math.min(1, value / maximum) })
  })
  return <svg viewBox="0 0 500 100" preserveAspectRatio="none" className="metric-trend" role="img" aria-label={label}>
    <defs><linearGradient id={id} x2="0" y2="1">
      <stop stopColor="#dadadb" stopOpacity=".26" /><stop offset="1" stopColor="#dadadb" stopOpacity=".01" />
    </linearGradient></defs>
    <path d="M0 6H500 M0 51H500 M0 96H500" stroke="#ffffff19" strokeDasharray="4 5" />
    {segments.map(points => {
      const path = points.map(p => `${p.x},${p.y}`).join(" ")
      const end = points.at(-1)!
      return <g key={end.x}>
        <polygon points={`${points[0]!.x},96 ${path} ${end.x},96`} fill={`url(#${id})`} />
        <polyline points={path} fill="none" stroke="#dadadb" strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
        <circle cx={end.x} cy={end.y} r="3" fill="#fff" />
      </g>
    })}
  </svg>
}
export function ComputerStatusCard() {
  const [snapshot, setSnapshot] = useState<ComputerSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    const update = () => { void window.azoria.computer.snapshot().then(value => { if (active) { setSnapshot(value); setError(null) } }).catch(() => { if (active) setError("电脑状态暂时不可用") }) }
    update(); const timer = setInterval(update, 2000)
    return () => { active = false; clearInterval(timer) }
  }, [])
  const ready = snapshot?.available && !error
  const history = ready ? snapshot.history : []
  const networkReady = ready && snapshot.networkAvailable
  const items = [
    { title: "CPU", icon: <Cpu />, value: ready && snapshot.cpuPercent !== null ? `${snapshot.cpuPercent.toFixed(1)}%` : "--", detail: "全部核心平均使用率", values: history.map(item => item.cpuPercent), maximum: 100 },
    { title: "内存", icon: <MemoryStick />, value: ready ? `${snapshot.memoryPercent.toFixed(1)}%` : "--", detail: ready ? `${(snapshot.memoryUsedBytes / 1073741824).toFixed(1)} / ${(snapshot.memoryTotalBytes / 1073741824).toFixed(1)} GB` : "等待采样", values: history.map(item => item.memoryPercent), maximum: 100 },
    { title: "下载", icon: <ArrowDown />, value: rate(networkReady ? snapshot.networkRxBps : null), detail: "活动网卡接收合计", values: history.map(item => item.networkRxBps), maximum: Math.max(1024, ...history.map(item => item.networkRxBps ?? 0)) },
    { title: "上传", icon: <ArrowUp />, value: rate(networkReady ? snapshot.networkTxBps : null), detail: "活动网卡发送合计", values: history.map(item => item.networkTxBps), maximum: Math.max(1024, ...history.map(item => item.networkTxBps ?? 0)) },
  ]
  return <>
    <header className="page-heading">
      <h1>电脑状态</h1>
      <span role="status">{error ?? (ready ? "最近 1 分钟 · 每 2 秒更新" : "等待采样…")}</span>
    </header>
    <div className="panel-pair">
      {items.map(item => {
        const [value, unit] = item.value.replace("%", " %").split(" ")
        return <Card key={item.title} className="computer-metric">
          <CardTitle>{item.icon}{item.title}<span>{item.detail}</span></CardTitle>
          <strong>{value}<small>{unit}</small></strong>
          <Trend values={item.values} maximum={item.maximum} label={item.title + "近一分钟趋势"} />
        </Card>
      })}
    </div>
    {!networkReady && ready && <p role="status" className="page-note">正在等待网卡数据，重新连接或唤醒后会重新采样。</p>}
  </>
}
