import { useMemo, useState } from "react"
import { ChevronLeft, ChevronRight, Grid3X3 } from "lucide-react"
import type { TokenActivity } from "../../../shared/usage"
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card"
import { Button } from "./ui/button"

const views = ["每天", "每周", "累计总量"] as const
type View = typeof views[number]
const amounts = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 })
const smallAmounts = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 2 })
const dayMs = 86_400_000

function formatTokens(count: number) {
  const value = count / 100_000_000
  const formatter = value < 0.1 ? smallAmounts : amounts
  return `${formatter.format(value)} 亿 Token`
}

// Date keys have already been bucketed in local time. Use UTC for calendar
// arithmetic so daylight saving transitions never drop or repeat a square.
function calendar(days: TokenActivity["days"], year: number, view: View, today: string) {
  const first = Date.UTC(year, 0, 1)
  const offset = (new Date(first).getUTCDay() + 6) % 7
  const length = (Date.UTC(year + 1, 0, 1) - first) / dayMs
  const weeks = Math.ceil((length + offset) / 7)
  const months: { label: string; column: number }[] = []
  const cells: { label: string; count: number; column: number; row: number }[] = []
  let total = 0, weekly = 0, start = ""
  for (let i = 0; i < length; i++) {
    const date = new Date(first + i * dayMs)
    const key = date.toISOString().slice(0, 10)
    const column = Math.floor((offset + i) / 7) + 1
    const row = (offset + i) % 7 + 1
    if (date.getUTCDate() === 1) months.push({ label: `${date.getUTCMonth() + 1}月`, column })
    if (key > today) continue
    if (row === 1 || !i) { weekly = 0; start = key }
    const count = days[key] ?? 0
    total += count
    weekly += count
    if (view === "每天") cells.push({ label: key, count, column, row })
    else if (row === 7 || i === length - 1 || key === today) {
      const cumulative = view === "累计总量"
      cells.push({ label: cumulative ? `截至 ${key}` : `${start} 至 ${key}`, count: cumulative ? total : weekly, column, row: 1 })
    }
  }
  const counts = cells.map(cell => cell.count).filter(Boolean).sort((a, b) => a - b)
  return { cells, weeks, months, total, counts }
}

export function TokenActivityCard({ data, error, now }: { data: TokenActivity | null; error: boolean; now: number }) {
  const [view, setView] = useState<View>("每天")
  const [selectedYear, setYear] = useState<number | null>(null)
  const [hover, setHover] = useState<number | null>(null)
  const [focus, setFocus] = useState<number | null>(null)
  const date = new Date(now)
  const today = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(v => String(v).padStart(2, "0")).join("-")
  const year = selectedYear ?? date.getFullYear()
  const oldest = useMemo(() => data ? Number(Object.keys(data.days).sort()[0]?.slice(0, 4) ?? year) : year, [data, year])
  const { cells, weeks, months, total, counts } = useMemo(() => calendar(data?.days ?? {}, year, view, today), [data, year, view, today])
  const daily = view === "每天"
  const active = cells[hover ?? focus ?? -1]
  const describe = (cell: typeof cells[number]) => `${cell.label} · ${formatTokens(cell.count)}`
  const columns = { gridTemplateColumns: `repeat(${weeks}, 1fr)` }
  return <Card className="token-card">
    <CardHeader className="flex flex-row items-center justify-between space-y-0">
      <CardTitle><Grid3X3 />Token 活动</CardTitle>
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="icon" aria-label="上一年" disabled={year <= oldest} onClick={() => setYear(year - 1)}><ChevronLeft /></Button>
        <span className="text-sm tabular-nums">{year}</span>
        <Button variant="ghost" size="icon" aria-label="下一年" disabled={year >= date.getFullYear()} onClick={() => setYear(year + 1)}><ChevronRight /></Button>
        <div className="section-switch" role="group" aria-label="Token 统计方式">
          {views.map(item => <button key={item} aria-pressed={view === item} onClick={() => setView(item)}>{item}</button>)}
        </div>
      </div>
    </CardHeader>
    <CardContent>
      {data ? <>
        <div className="token-grid" role="group" aria-label="使用方向键查看 Token 数量" data-daily={daily} style={columns} onMouseLeave={() => setHover(null)}>
          {cells.map((cell, index) => {
            const level = cell.count ? [0.25, 0.5, 0.75, 0.9].filter(q => cell.count >= counts[Math.floor(counts.length * q)]!).length + 1 : 0
            const height = daily ? undefined : `${Math.max(3, 100 * cell.count / (counts.at(-1) || 1))}%`
            return <button key={index} data-level={level} aria-label={describe(cell)} title={describe(cell)} tabIndex={index === (focus ?? cells.length - 1) ? 0 : -1}
              style={{ gridColumn: cell.column, gridRow: cell.row, height }}
              onMouseEnter={() => setHover(index)} onClick={event => event.currentTarget.focus()} onFocus={() => setFocus(index)} onBlur={() => setFocus(null)}
              onKeyDown={event => {
                const step = daily ? 7 : 1
                const delta = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -step, ArrowRight: step }[event.key]
                if (!delta) return
                event.preventDefault()
                setHover(null)
                const target = event.currentTarget.parentElement?.children[index + delta]
                if (target instanceof HTMLElement) target.focus()
              }} />
          })}
        </div>
        <div className="token-months" style={columns}>{months.map(m => <span key={m.label} style={{ gridColumn: m.column }}>{m.label}</span>)}</div>
        <div className="token-caption">
          <span>{active ? describe(active) : total ? `${year} 年共 ${formatTokens(total)}` : "本年暂无 Token 记录"}</span>
          <span>本机会话 · 含缓存输入{daily && <>　少{[0,1,2,3,4,5].map(i => <i key={i} data-level={i} />)}多</>}</span>
        </div>
      </> : !error && <p role="status" className="text-sm text-muted-foreground">正在统计本机会话…</p>}
      {(data?.incomplete || error) && <p role="status" className="text-sm text-amber-300">{error ? "活动读取失败，请刷新重试。" : "部分会话无法读取，统计可能不完整。"}</p>}
    </CardContent>
  </Card>
}
