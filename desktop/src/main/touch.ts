import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { isIPv4 } from "node:net"
import { homedir } from "node:os"
import path from "node:path"
import { StringDecoder } from "node:string_decoder"
import { promisify } from "node:util"
import { SerialPort } from "serialport"
import type { FirmwareImage, UsbDevice, WifiProvisioning } from "../shared/contracts"

const run = promisify(execFile)

export class TouchManager {
  private active = false

  constructor(
    private readonly token: string,
  ) {}

  private tools(): { python: string; esptool: string } {
    const platformio = path.join(homedir(), ".platformio")
    const python = process.platform === "win32"
      ? path.join(platformio, "penv", "Scripts", "python.exe")
      : path.join(platformio, "penv", "bin", "python")
    const esptool = path.join(platformio, "packages/tool-esptoolpy/esptool.py")
    if (!existsSync(python) || !existsSync(esptool)) throw new Error("本地固件工具不可用")
    return { python, esptool }
  }

  private async runEsptool(
    args: string[],
    options: { timeout: number; maxBuffer: number },
  ): Promise<{ stdout: string; stderr: string }> {
    const { python, esptool } = this.tools()
    const pythonArgs = process.platform === "win32" ? ["-X", "utf8", esptool, ...args] : [esptool, ...args]
    const result = await run(python, pythonArgs, { ...options, windowsHide: true })
    return { stdout: String(result.stdout), stderr: String(result.stderr) }
  }

  async listUsb(onlyPath?: string): Promise<UsbDevice[]> {
    const candidates = (await SerialPort.list())
      .filter((port) => {
        if (onlyPath !== undefined && port.path !== onlyPath) return false
        // macOS exposes native USB CDC as /dev/cu.usbmodem*, Linux as
        // /dev/ttyACM*, and Windows as COM*. Identify the controller from its
        // USB identity instead of hard-coding the macOS device-path spelling.
        const manufacturer = port.manufacturer?.toLowerCase() || ""
        const vendorId = port.vendorId?.replace(/^0x/i, "").toLowerCase() || ""
        const isEspressif = manufacturer.includes("espressif") || vendorId === "303a"
        // Windows often exposes the USB interface-instance suffix here (for
        // example `7&D3C5B45&0&0000`) instead of the ESP32 MAC address. Keep
        // every Espressif USB CDC candidate and use AZORIA_IDENTIFY below as
        // the authoritative device check.
        return isEspressif
      })
    // Independent probes share one USB operation. A silent ESP32 cannot
    // delay the start of other probes, and results stay in enumeration order.
    return this.withUsb(() => Promise.all(candidates.map(async (port) => {
      let verified = false
      try {
        const response = await this.transfer(port.path, "AZORIA_IDENTIFY\n", "AZORIA_TOUCH_V1", 1500)
        verified = response.includes("AZORIA_TOUCH_V1")
      } catch { /* Unverified ESP32-S3 devices remain available for recovery flashing. */ }
      return {
        path: port.path,
        name: `${verified ? "AZORIA Touch" : "ESP32-S3"} · ${port.path}`,
        verified,
        vendorId: port.vendorId,
        productId: port.productId,
        serialNumber: port.serialNumber,
        manufacturer: port.manufacturer,
      }
    })))
  }

  private async assertDevice(devicePath: string, requireTouch = false, serialNumber?: string): Promise<UsbDevice> {
    const device = (await this.listUsb(devicePath)).find(item => item.path === devicePath)
    if (!device) throw new Error("目标不是当前检测到的 USB 设备")
    // Recovery flashing must still be able to identify an unprovisioned ESP32.
    if (requireTouch && (!device.verified || (serialNumber && device.serialNumber !== serialNumber))) {
      throw new Error("未识别到所选 Touch，请重新检测 USB 后再试")
    }
    return device
  }

  async verifyUsb(devicePath: string): Promise<{ chip: string; mac: string }> {
    await this.assertDevice(devicePath)
    const { python, esptool } = this.tools()
    let stdout = ""
    let stderr = ""
    try {
      const result = await this.runEsptool(["--chip", "esp32s3", "--port", devicePath, "chip-id"], {
        timeout: 20000, maxBuffer: 256 * 1024,
      })
      stdout = result.stdout
      stderr = result.stderr
    } catch (error) {
      const output = `${(error as { stdout?: string }).stdout || ""}\n${(error as { stderr?: string }).stderr || ""}`
      if (/no serial data received|failed to connect/i.test(output)) throw new Error("无法连接 ESP32-S3 刷写模式")
      throw new Error("ESP32-S3 身份校验失败")
    }
    const output = `${stdout}\n${stderr}`
    if (!output.includes("Connected to ESP32-S3")) throw new Error("USB 设备不是受支持的 ESP32-S3")
    const mac = output.match(/MAC:\s+([0-9a-f:]{17})/i)?.[1]?.toUpperCase()
    const device = (await this.listUsb(devicePath)).find((item) => item.path === devicePath)
    const expected = device?.serialNumber?.toUpperCase()
    const windowsInterfaceSerial = process.platform === "win32" && device?.verified
    if (!mac || !expected || (expected !== mac && !windowsInterfaceSerial)) {
      throw new Error("芯片 MAC 与 USB 身份不一致，已阻止刷写")
    }
    return { chip: "ESP32-S3", mac }
  }

  async inspectFirmware(firmwarePath: string): Promise<FirmwareImage> {
    if (path.extname(firmwarePath).toLowerCase() !== ".bin") throw new Error("请选择 .bin 固件")
    const file = await readFile(firmwarePath)
    const details = await stat(firmwarePath)
    if (!details.isFile() || details.size < 4096 || details.size > 0x640000) throw new Error("固件大小无效")
    if (!file.includes(Buffer.from("AZORIA_TOUCH_V1")) || !file.includes(Buffer.from("AZORIA Touch"))) {
      throw new Error("不是 AZORIA Touch 固件")
    }
    let output = ""
    try {
      const result = await this.runEsptool(["image-info", firmwarePath], {
        timeout: 15000, maxBuffer: 512 * 1024,
      })
      output = `${result.stdout}\n${result.stderr}`
    } catch { throw new Error("固件镜像校验失败") }
    if (!/Detected image type:\s*ESP32-S3/i.test(output) || !/Checksum:.*\(valid\)/i.test(output)) {
      throw new Error("固件不适用于 ESP32-S3")
    }
    const version = output.match(/App version:\s*([^\s]+)/i)?.[1]
    if (!version || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) throw new Error("固件版本无效")
    return {
      path: firmwarePath,
      name: path.basename(firmwarePath),
      version,
      chip: "ESP32-S3",
      size: details.size,
      sha256: createHash("sha256").update(file).digest("hex"),
    }
  }

  private async withUsb<T>(operation: () => Promise<T>): Promise<T> {
    if (this.active) throw new Error("USB 正在执行另一项操作")
    this.active = true
    try { return await operation() } finally { this.active = false }
  }

  private exchange(devicePath: string, command: string, marker: string, timeoutMs: number): Promise<string> {
    return this.withUsb(() => this.transfer(devicePath, command, marker, timeoutMs))
  }

  private transfer(devicePath: string, command: string, marker: string, timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const port = new SerialPort({ path: devicePath, baudRate: 115200, autoOpen: false })
      let received = ""
      let pending = ""
      const decoder = new StringDecoder("utf8")
      let settled = false
      const scanning = marker === "AZORIA_NETWORKS_DONE"
      let scanTimer: NodeJS.Timeout | undefined
      const finish = (error?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearTimeout(scanTimer)
        const complete = () => error ? reject(error) : resolve(received)
        port.isOpen ? port.close(() => complete()) : complete()
      }
      const timer = setTimeout(() => finish(new Error("小屏幕 USB 响应超时")), timeoutMs)
      // A scan normally takes about 9 s. Firmware can retry once. Its periodic
      // AZORIA_READY and unrelated telemetry do not indicate scan progress.
      const waitForScan = () => {
        clearTimeout(scanTimer)
        scanTimer = setTimeout(() => finish(new Error("小屏扫描长时间无响应。请检查 USB 连接，稍后重试或手动输入 Wi‑Fi 名称。")), 15000)
      }
      port.on("data", (data: Buffer) => {
        if (settled) return
        const chunk = decoder.write(data)
        received += chunk
        pending += chunk
        const lines = pending.split(/\r?\n/)
        pending = lines.pop() || ""
        for (const line of lines) {
          if (scanning) {
            if (line === "Azoria Display Controller") {
              finish(new Error("小屏在扫描时重启，请等启动完成后重新检测 USB。"))
              return
            }
            if (/^AZORIA_(SCAN_STARTED|SCAN_RETRY|NETWORK)\b/.test(line)) waitForScan()
          }
          if (line.startsWith("AZORIA_ERROR")) {
            const reason = line.slice("AZORIA_ERROR".length).trim()
            if (reason === "Wi-Fi operation in progress") {
              finish(new Error("小屏仍在处理上一次 Wi‑Fi 操作，请稍后重试。"))
              return
            }
            finish(new Error(reason === "Wi-Fi connection failed; check the password"
              ? "小屏连接 Wi‑Fi 失败，请检查名称、密码和 2.4 GHz 信号；设备会尝试恢复之前的网络"
              : reason || "小屏幕拒绝操作"))
            return
          }
          if (line === marker || line.startsWith(`${marker} `)) { finish(); return }
        }
      })
      port.once("close", () => finish(new Error("小屏 USB 连接已断开，请重新连接并检测 USB。")))
      port.on("error", (error) => finish(error))
      port.open((error) => {
        if (error) return finish(error)
        if (settled) { port.close(); return }
        if (scanning) waitForScan()
        port.write(command, (writeError) => { if (writeError) finish(writeError) })
      })
    })
  }

  async scanWifi(devicePath: string, serialNumber?: string) {
    await this.assertDevice(devicePath, true, serialNumber)
    const response = await this.exchange(devicePath, "AZORIA_SCAN\n", "AZORIA_NETWORKS_DONE", 45000)
    return response.split(/\r?\n/).filter((line) => line.startsWith("AZORIA_NETWORK ")).flatMap((line) => {
      const values = new URLSearchParams(line.slice("AZORIA_NETWORK ".length))
      const ssid = values.get("ssid")
      if (!ssid) return []
      return [{ ssid, rssi: Number(values.get("rssi") || -100), secure: values.get("secure") === "1" }]
    })
  }

  async configureWifi(devicePath: string, ssid: string, password: string, serialNumber?: string): Promise<WifiProvisioning> {
    const device = await this.assertDevice(devicePath, true, serialNumber)
    if (!ssid || new TextEncoder().encode(ssid).length > 32) throw new Error("Wi‑Fi 名称无效")
    if (new TextEncoder().encode(password).length > 63) throw new Error("Wi‑Fi 密码过长")
    const values = new URLSearchParams({ ssid, pass: password, host: "", port: "8732", token: this.token })
    try {
      const response = await this.exchange(devicePath, `AZORIA_CONFIG ${values}\n`, "AZORIA_OK", 45000)
      const ip = /^AZORIA_WIFI_OK ip=([0-9.]+)\s*$/m.exec(response)?.[1]
      // USB exposes MAC bytes in network order. Firmware prints ESP.getEfuseMac()
      // as a little-endian integer. Windows may expose only a USB instance suffix.
      const mac = device.serialNumber?.replace(/[:-]/g, "")
      const deviceId = mac && /^[0-9a-f]{12}$/i.test(mac)
        ? Buffer.from(mac, "hex").reverse().toString("hex").toUpperCase()
        : undefined
      return { savedAt: Date.now(), deviceId, address: ip && isIPv4(ip) && ip !== "0.0.0.0" ? ip : undefined }
    } catch (error) {
      if (error instanceof Error && error.message === "小屏幕 USB 响应超时") {
        throw new Error("配网结果未确认：USB 响应超时。小屏可能仍在连接或已重启，请检查小屏网络状态后再重试")
      }
      throw error
    }
  }

  async prepareBle(devicePath: string): Promise<void> {
    await this.assertDevice(devicePath, true)
    const values = new URLSearchParams({ token: this.token })
    await this.exchange(devicePath, `AZORIA_PAIR ${values}\n`, "AZORIA_OK", 5000)
  }

  async flash(devicePath: string, firmwarePath: string, expectedSha256: string): Promise<void> {
    await this.verifyUsb(devicePath)
    const firmware = await this.inspectFirmware(firmwarePath)
    if (!/^[0-9a-f]{64}$/.test(expectedSha256) || firmware.sha256 !== expectedSha256) {
      throw new Error("所选固件已发生变化")
    }
    try {
      await this.runEsptool([
        "--chip", "esp32s3", "--port", devicePath, "--baud", "460800",
        "--before", "default-reset", "--after", "hard-reset", "write-flash",
        "--flash-mode", "keep", "--flash-freq", "keep", "--flash-size", "keep",
        "0x10000", firmwarePath,
      ], { timeout: 240000, maxBuffer: 2 * 1024 * 1024 })
    } catch (error) {
      const output = `${(error as { stdout?: string }).stdout || ""}\n${(error as { stderr?: string }).stderr || ""}`
      if (/no serial data received|failed to connect/i.test(output)) throw new Error("无法连接 ESP32-S3 刷写模式")
      throw new Error("固件写入失败")
    }
  }
}
