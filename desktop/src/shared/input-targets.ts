import type { ControlTarget, InputUnavailableReason, MonitorInputTarget } from "./contracts"

// Keep this order independent of the on-screen order on either device.
const wireOrder: ControlTarget[] = ["dp1", "hdmi1", "hdmi2", "usbc", "internal"]
export const inputMessages: Record<InputUnavailableReason, string> = {
  "no-device": "该通道暂时没有设备",
  ambiguous: "匹配到多台显示器，请先在桌面端选择显示器",
  asleep: "外接屏已熄灭，请先在电源面板恢复外接屏",
}

export function inputFailure(reason: InputUnavailableReason): Error {
  return Object.assign(new Error(inputMessages[reason]), { reason })
}

export function isInputFailureReason(value: unknown): value is InputUnavailableReason {
  return typeof value === "string" && Object.hasOwn(inputMessages, value)
}

export function inputFailureReason(error: unknown): InputUnavailableReason | undefined {
  if (!(error instanceof Error)) return
  if ("reason" in error && isInputFailureReason(error.reason)) return error.reason
  // Electron serializes only the message of a rejected IPC invocation.
  const message = error.message.replace(/^Error invoking remote method 'monitor:(?:relay-)?control': (?:Error: )?/, "")
  return (Object.keys(inputMessages) as InputUnavailableReason[]).find(reason => inputMessages[reason] === message)
}

export function touchInputTargets(targets: MonitorInputTarget[]): string {
  return wireOrder.map(input => {
    const target = targets.find(item => item.input === input)
    if (target?.action === "select-display") return "1"
    if (target?.reason === "no-device") return "0"
    if (target?.reason === "ambiguous") return "a"
    if (target?.reason === "asleep") return "z"
    // An advertised VCP source alone tells us nothing about cable presence.
    return "?"
  }).join("")
}
