import { useEffect, useState } from "react"
import { Maximize2, Pause, Pin, PinOff, Play, SkipBack, SkipForward, X } from "lucide-react"
import { AlbumSleeve } from "./components/album-sleeve"
import { Slider } from "./components/ui/slider"
import { formatTime, useMusicPlayer } from "./components/use-music-player"
import "./music.css"
import "./mini-player.css"

const noop = () => {}

export function MiniPlayer() {
  const { snapshot, track, loading, busy, positionMs, currentIndex, runControl, controlError, setSeekingMs } = useMusicPlayer()
  const [pinned, setPinned] = useState(true)
  const [error, setError] = useState("")
  const playing = track?.status === "playing"
  const duration = track?.durationMs ?? 0
  const song = track ? JSON.stringify([track.trackId, track.title, track.artist, track.album]) : ""
  const line = snapshot.lines[currentIndex]?.text
  const caption = error || line || (snapshot.lines.length ? "♪" : track?.album || (track ? "暂无同步歌词" : ""))
  const windowAction = window.azoria.music.miniAction
  useEffect(() => { void windowAction("state").then(setPinned) }, [windowAction])
  useEffect(() => {
    setError(controlError)
    if (!controlError) return
    const timer = window.setTimeout(() => setError(""), 2500)
    return () => clearTimeout(timer)
  }, [controlError])
  const pinLabel = pinned ? "取消置顶" : "窗口置顶"

  return <main className="mini-player drag-region" aria-label="迷你播放器">
    <AlbumSleeve url={track?.artworkUrl ?? ""} title={track?.title ?? ""} playing={!!playing} song={song} onReady={noop} />
    <section className="mini-copy">
      <h1 title={track?.title}>{track?.title || (loading ? "正在加载歌曲中..." : "等待音乐播放")}</h1>
      <p>{track ? track.artist || "未知歌手" : "YangCi"}</p>
      <div className="mini-lyric" key={song + currentIndex} title={caption}>{caption}</div>
    </section>
    <div className="mini-tools">
      <button title={pinLabel} aria-label={pinLabel} aria-pressed={pinned} onClick={() => void windowAction("pin").then(setPinned)}>
        {pinned ? <Pin size={14} fill="currentColor" /> : <PinOff size={14} />}
      </button>
      <button title="展开音乐页" aria-label="展开音乐页" onClick={() => void windowAction("expand")}><Maximize2 size={14} /></button>
      <button title="关闭迷你播放器" aria-label="关闭迷你播放器" onClick={() => void windowAction("close")}><X size={16} /></button>
    </div>
    <div className="mini-transport">
      <button disabled={busy || !track?.controls.previous} aria-label="上一首" onClick={() => void runControl({ action: "previous" })}><SkipBack size={16} fill="currentColor" /></button>
      <button className="mini-play" disabled={busy || !(playing ? track?.controls.pause : track?.controls.play)}
        aria-label={playing ? "暂停" : "播放"} onClick={() => void runControl({ action: playing ? "pause" : "play" })}>
        {playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}
      </button>
      <button disabled={busy || !track?.controls.next} aria-label="下一首" onClick={() => void runControl({ action: "next" })}><SkipForward size={16} fill="currentColor" /></button>
    </div>
    <div className="mini-progress">
      <span>{formatTime(positionMs)}</span>
      <Slider aria-label="播放进度" className="no-drag" max={duration || 1} step={250}
        value={[Math.min(positionMs, duration)]} disabled={busy || !duration || !track?.controls.seek}
        onValueChange={value => setSeekingMs(value[0] ?? 0)}
        onPointerCancel={() => setSeekingMs(null)}
        onValueCommit={value => void runControl({ action: "seek", positionMs: value[0] ?? 0 })} />
      <span>{duration ? formatTime(duration) : "--:--"}</span>
    </div>
  </main>
}
