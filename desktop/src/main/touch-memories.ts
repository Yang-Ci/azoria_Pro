import { createHash } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"

// Newest first. The TF reader can skip each record using its four lengths
// without loading the collection or its thumbnails into ESP32 RAM.
const signature = Buffer.from("YCM1")
const maxRecords = 100
function records(data: Buffer): number {
  if (!data.subarray(0, 4).equals(signature) || data.length < 6) throw new Error("回忆相册文件损坏")
  const count = data.readUInt16LE(4)
  let pos = 6
  for (let i = 0; i < count; ++i) {
    if (pos + 8 > data.length) throw new Error("回忆相册记录不完整")
    const lengths = [0, 2, 4, 6].map(offset => data.readUInt16LE(pos + offset))
    if (lengths[0]! > 32 || lengths[1]! > 256 || lengths[2]! > 1024 || (lengths[3] !== 0 && lengths[3] !== 12800)) throw new Error("回忆相册记录过大")
    pos += 8 + lengths.reduce((sum, n) => sum + n, 0)
  }
  if (count > maxRecords || pos !== data.length) throw new Error("回忆相册长度无效")
  return count
}
export class TouchMemories {
  private data = Buffer.from([89, 67, 77, 49, 0, 0])
  private hash = ""
  private chain: Promise<void> = Promise.resolve()
  private readonly file: string
  private failed = false
  constructor(directory: string, private readonly token: string) { this.file = path.join(directory, "touch-memories.bin") }
  authorized(header: string | undefined) { return !!this.token && header === `Bearer ${this.token}` }
  info() { return { memoryHash: this.hash, memorySize: this.hash ? this.data.length : 0 } }
  bytes() { return this.data }
  private adopt(data: Buffer) {
    records(data)
    this.data = Buffer.from(data)
    this.hash = createHash("sha256").update(data).digest("hex")
  }
  async initialize() {
    try { this.adopt(await readFile(this.file)) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.failed = true
    }
  }
  save(title: string, detail: string, cover: Buffer, now = new Date()): Promise<void> {
    const operation = this.chain.then(async () => {
      if (this.failed) throw new Error("回忆相册读取失败，请先恢复收藏文件")
      const count = records(this.data)
      if (count >= maxRecords) throw new Error("回忆相册已满（100 张）")
      const pad = (v: number) => String(v).padStart(2, "0")
      const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
      const fields = [Buffer.from(date), Buffer.from(Array.from(title.trim()).slice(0, 64).join("")), Buffer.from(Array.from(detail.trim()).slice(0, 250).join("")), cover]
      if (!fields[1]!.length || (cover.length !== 0 && cover.length !== 12800)) throw new Error("收藏内容无效")
      const header = Buffer.alloc(14)
      signature.copy(header)
      header.writeUInt16LE(count + 1, 4)
      fields.forEach((field, i) => header.writeUInt16LE(field.length, 6 + 2 * i))
      const next = Buffer.concat([header, ...fields, this.data.subarray(6)])
      await mkdir(path.dirname(this.file), { recursive: true })
      await writeFile(this.file + ".tmp", next, { mode: 0o600 })
      await rename(this.file + ".tmp", this.file)
      this.adopt(next)
    })
    this.chain = operation.catch(() => {})
    return operation
  }
}
