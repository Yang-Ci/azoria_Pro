import { Check, Laptop, LoaderCircle } from "lucide-react"
import type { ControlTarget, MonitorInputTarget } from "../../../shared/contracts"
import { inputMessages } from "../../../shared/input-targets"

const inputs: { value: ControlTarget; label: string }[] = [
  { value: "dp1", label: "DisplayPort" },
  { value: "hdmi1", label: "HDMI 1" },
  { value: "usbc", label: "USB-C" },
  { value: "hdmi2", label: "HDMI 2" },
  { value: "internal", label: "笔记本内屏" },
]

// Front views of the sockets, with distinct shells and recessed contact strips.
function Port({ input }: { input: ControlTarget }) {
  if (input === "internal") return <Laptop className="port" strokeWidth={1.4} />
  const usb = input === "usbc"
  const shell = usb ? "M33 12H71a20 20 0 0 1 0 40H33a20 20 0 0 1 0-40Z"
    : input === "dp1" ? "M10 13Q10 10 13 10H76L94 27V51Q94 54 91 54H13Q10 54 10 51Z"
    : "M8 16Q8 13 11 13H93Q96 13 96 16V34L84 50H20L8 34Z"
  const width = usb ? 42 : 60
  return <svg className="port" viewBox="0 0 104 64" fill="none" aria-hidden="true">
    <defs>
      <linearGradient id={input + "-bevel"} x2=".24" y2="1">
        <stop stopColor="white" /><stop offset=".49" stopColor="#babebf" />
        <stop offset=".66" stopColor="#85888b" /><stop offset="1" stopColor="#f0f2f4" />
      </linearGradient>
    </defs>
    <path d={shell} transform="translate(0 2)" stroke="#121514" strokeWidth="7" />
    <path d={shell} fill="#090a0a" stroke={`url(#${input}-bevel)`} strokeWidth="6" strokeLinejoin="round" />
    <rect x={52-width/2} y="28" width={width} height={usb ? 8 : 10} rx="2" fill="#44474a" />
    <path d={`M${54-width/2} 29h${width-4}`} stroke="#cdd2d3" strokeWidth="2" />
    <path d={`M${55-width/2} 32h${width-6}`} stroke="#efd7a5" strokeWidth="3" strokeDasharray="1.5 2" />
  </svg>
}

type InputDeckProps = {
  current: ControlTarget
  displayId: string
  targets: MonitorInputTarget[]
  online: boolean
  disabled: boolean
  pending: ControlTarget | null
  onSelect: (input: ControlTarget) => void
}

function focusNeighbour(event: React.KeyboardEvent<HTMLDivElement>) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
  const cards = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"))
  const from = cards.findIndex(card => card === event.target)
  if (from < 0) return
  event.preventDefault()
  const step = event.key === "ArrowRight" ? 1 : -1
  cards[(from + step + cards.length) % cards.length]?.focus()
}

export function InputDeck({ current, displayId, targets, online, disabled, pending, onSelect }: InputDeckProps) {
  const center = inputs.findIndex(item => item.value === current)
  const half = Math.floor(inputs.length / 2)
  return <div className="input-stage" role="group" aria-label="显示器输入源" aria-busy={!!pending} onKeyDown={focusNeighbour}>
    <svg className="deck-orbit" viewBox="0 0 1000 300" preserveAspectRatio="none" fill="none" aria-hidden="true">
      <ellipse cx="500" cy="154" rx="472" ry="125" stroke="currentColor" strokeOpacity=".15" />
      <ellipse cx="500" cy="154" rx="488" ry="137" stroke="currentColor" strokeOpacity=".27" strokeDasharray="1 6" strokeWidth="2" />
      <circle cx="500" cy="29" r="10" stroke="var(--primary)" opacity=".4" />
      <circle cx="500" cy="29" r="3" fill="var(--primary)" />
      {[236, 764].map(x => <circle key={x} cx={x} cy="50.4" r="2.5" fill="currentColor" />)}
    </svg>
    {[-1, 1].map(side => <div key={side} className="deck-fins" data-side={side} aria-hidden="true">
      {Array.from({ length: 7 }, (_, i) => <i key={i} style={{ transform: `translateX(${i*7.2}%) rotateY(${48-i*3}deg) rotateZ(9deg) scale(${.86-i*.033})`, opacity: 1-i*.12 }} />)}
    </div>)}
    {inputs.map(({ label, value }, index) => {
      const target = targets.find(item => item.input === value)
      const selected = online && current === value && target?.displayId === displayId && target.action === "select-display"
      const reason = target?.reason
      // Wrap the two neighbours on each side without duplicating controls.
      const position = (index - center + inputs.length + half) % inputs.length - half
      const detail = pending === value ? (target?.action === "select-display" ? "正在选择显示器" : "正在检查通道") :
        selected ? "当前输入源" : reason === "no-device" ? "暂无设备" :
        reason === "ambiguous" ? "需选择显示器" : reason === "asleep" ? "外接屏已熄灭" :
        target?.action === "switch-input" ? "未确认连接" : target?.displayName || "检测中"
      return <button key={value} type="button" className="source-card" data-position={position} data-unavailable={reason}
        aria-pressed={!!selected} disabled={disabled || !target} title={reason ? inputMessages[reason] : target?.displayName || undefined}
        onClick={() => onSelect(value)}>
        <span className="source-index" aria-hidden="true">0{index+1}</span>
        {value === pending ? <LoaderCircle className="source-indicator animate-spin" /> :
          selected ? <Check className="source-indicator" strokeWidth={3} /> : <span className="source-light" />}
        <Port input={value} />
        <strong>{label}</strong>
        <span className="source-detail">{detail}</span>
      </button>
    })}
  </div>
}
