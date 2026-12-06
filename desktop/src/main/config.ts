import { randomBytes, randomUUID } from "node:crypto"
import { copyFile, readFile } from "node:fs/promises"
import path from "node:path"
import { writeAtomicJson } from "./atomic-json"

export interface AppConfig {
  token: string
  display: string
  desktopId: string
}

export function isValidDisplayId(displayId: string): boolean {
  return typeof displayId === "string" && displayId.length > 0 && displayId.length <= 128
}

export async function saveDisplayPreference(userData: string, displayId: string): Promise<void> {
  if (!isValidDisplayId(displayId)) throw new Error("显示器 ID 无效")
  const configPath = path.join(userData, "config.json")
  const parsed = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>
  if (typeof parsed.token !== "string" || parsed.token.length < 20) throw new Error("本机配置无效")
  parsed.display = displayId
  await writeAtomicJson(configPath, parsed)
  await writeAtomicJson(configPath + ".bak", parsed)
}

async function readConfigFile(filename: string): Promise<string | null> {
  try { return await readFile(filename, "utf8") }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

function parseConfig(raw: string | null): Partial<AppConfig> | null {
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed?.token !== "string" || parsed.token.length < 20) return null
    if (parsed.desktopId !== undefined && (typeof parsed.desktopId !== "string" || !/^[0-9a-f]{32}$/i.test(parsed.desktopId))) return null
    return parsed
  } catch { return null }
}

export async function loadConfig(userData: string): Promise<AppConfig> {
  const filename = path.join(userData, "config.json")
  const backup = filename + ".bak"
  const raw = await readConfigFile(filename)
  const primary = parseConfig(raw)
  const backupRaw = await readConfigFile(backup)
  const savedBackup = parseConfig(backupRaw)
  const saved = primary ?? savedBackup
  if (!saved && (raw !== null || backupRaw !== null)) {
    throw new Error(`本机配置无法读取。请从备份恢复 ${filename} 后重新启动，现有配置已保留。`)
  }
  const desktopId = saved?.desktopId ?? (saved?.token === savedBackup?.token ? savedBackup?.desktopId : undefined)
  const config: AppConfig = {
    token: saved?.token ?? randomBytes(24).toString("hex"),
    display: saved?.display && isValidDisplayId(saved.display) ? saved.display : "1",
    desktopId: desktopId?.toLowerCase() ?? randomBytes(16).toString("hex"),
  }
  if (!primary && raw !== null) await copyFile(filename, filename + ".damaged-" + randomUUID())
  const next = { ...saved, ...config }
  if (!primary || primary.desktopId !== config.desktopId || primary.display !== config.display) {
    await writeAtomicJson(filename, next)
  }
  if (backupRaw !== JSON.stringify(next, null, 2)) await writeAtomicJson(backup, next)
  return config
}
