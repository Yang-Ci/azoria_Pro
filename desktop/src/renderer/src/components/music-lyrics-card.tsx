import { AlbumSleeve } from "./album-sleeve"
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { AudioLines, GalleryHorizontalEnd, Info, ListEnd, ListMusic, PictureInPicture2, Timer, Minus, Plus, Pause, Play, RefreshCw, Repeat1, Repeat2, Shuffle, SkipBack, SkipForward } from "lucide-react"
import { canPreviewQueue, gallerySong, isEdgePlayer, type MusicControlRequest, type MusicSource, type MusicTrack } from "../../../shared/contracts"
import { formatTime, neteasePlaybackMode, useMusicPlayer } from "./use-music-player"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Slider } from "@/components/ui/slider"
import "../music.css"

function sourceLabel(source: MusicSource) {
  if (source === "netease") return "网易云音乐"
  if (source === "qqmusic") return "QQ 音乐"
  return "系统媒体"
}

function neteasePlaybackModeLabel(track: MusicTrack) {
  const mode = neteasePlaybackMode(track)
  if (mode === "shuffle") return "随机播放"
  if (mode === "track") return "单曲循环"
  if (mode === "list") return "列表循环"
  if (mode === "order") return "顺序播放"
  return "未同步，点击切换"
}

function useAlbumEntrance(track: MusicTrack | null) {
  const layout = useRef<HTMLDivElement>(null)
  const start = useRef<DOMRect | undefined>(undefined)
  const [revealed, setRevealed] = useState(false)
  const active = !!track
  const reveal = useCallback(() => {
    if (revealed || !active) return
    start.current = layout.current?.querySelector(".album-sleeve")?.getBoundingClientRect()
    setRevealed(true)
  }, [active, revealed])

  // Wait briefly for late artwork, but never hold controls hostage to an image.
  useEffect(() => {
    if (!active || revealed) return
    const timeout = window.setTimeout(reveal, 650)
    return () => window.clearTimeout(timeout)
  }, [active, revealed, reveal])

  useLayoutEffect(() => {
    if (!active) { setRevealed(false); return }
    const sleeve = layout.current?.querySelector(".album-sleeve")
    const from = start.current
    if (!revealed || !sleeve || !from || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return
    const to = sleeve.getBoundingClientRect()
    if (!to.width || !from.width) return
    const animation = sleeve.animate([
      { transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width})` },
      { transform: "none" },
    ], { duration: 520, easing: "cubic-bezier(.22,.75,.18,1)", fill: "backwards", delay: 80 })
    return () => animation.cancel()
  }, [active, revealed])
  return { layout, ready: active && revealed, reveal }
}

interface PlaybackControlsProps {
  track: MusicTrack
  positionMs: number
  busy: boolean
  onPositionChange(value: number | null): void
  onControl(request: MusicControlRequest): Promise<void>
  onCalibrate(positionMs: number): Promise<void>
}

function PlaybackControls({ track, positionMs, busy, onPositionChange, onControl, onCalibrate }: PlaybackControlsProps) {
  const playing = track.status === "playing"
  const repeatActive = track.repeatMode === "track" || track.repeatMode === "list"
  const repeatStateKnown = track.repeatMode !== "unknown"
  const canCycleRepeat = track.controls.repeat && (repeatStateKnown || track.source === "netease")
  const neteaseMode = neteasePlaybackMode(track)
  const neteaseModeLabel = neteasePlaybackModeLabel(track)
  const calibration = !track.controls.seek && (track.positionSource === "estimated" || track.positionSource === "manual")
  const seekEnabled = track.durationMs > 0 && (track.controls.seek || calibration)

  return <div className="music-controls">
    <div className="music-timeline">
      <Slider
        aria-label={calibration ? "校准当前播放进度" : "播放进度"}
        value={[track.durationMs > 0 ? Math.min(positionMs, track.durationMs) : 0]}
        max={Math.max(track.durationMs, 1)}
        step={250}
        disabled={!seekEnabled || busy}
        onValueChange={(value) => onPositionChange(value[0] ?? 0)}
        onPointerCancel={() => onPositionChange(null)}
        onValueCommit={(value) => { const position = value[0] ?? 0; if (calibration) void onCalibrate(position); else void onControl({ action: "seek", positionMs: position }) }}
      />
      <div className="flex justify-between text-xs tabular-nums text-zinc-400">
        <span>{formatTime(positionMs)}</span>
        <span>{track.durationMs > 0 ? formatTime(track.durationMs) : "--:--"}</span>
      </div>
    </div>
    <div className="music-buttons">
      {track.source === "netease" ? <Button type="button" size="icon" variant="secondary" disabled={(!track.controls.repeat && !track.controls.shuffle) || busy} aria-label={`播放模式：${neteaseModeLabel}`} title={`播放模式：${neteaseModeLabel}`} onClick={() => void onControl({ action: "cycle-play-mode" })}>
        {neteaseMode === "shuffle" ? <Shuffle className="size-4" /> : neteaseMode === "track" ? <Repeat1 className="size-4" /> : neteaseMode === "list" ? <Repeat2 className="size-4" /> : <ListEnd className="size-4" />}
      </Button> : <Button type="button" size="icon" variant={track.shuffleActive ? "secondary" : "ghost"} disabled={!track.controls.shuffle || track.shuffleActive === null || busy} aria-label={track.shuffleActive ? "关闭随机播放" : "开启随机播放"} title={track.controls.shuffle ? (track.shuffleActive ? "关闭随机播放" : "开启随机播放") : "播放器未提供随机控制"} onClick={() => void onControl({ action: "toggle-shuffle" })}>
        <Shuffle className="size-4" />
      </Button>}
      <Button type="button" size="icon" variant="ghost" disabled={!track.controls.previous || busy} aria-label="上一首" title="上一首" onClick={() => void onControl({ action: "previous" })}>
        <SkipBack className="fill-current" />
      </Button>
      <Button type="button" size="icon" className="music-play" disabled={busy || (playing ? !track.controls.pause : !track.controls.play)} aria-label={playing ? "暂停" : "播放"} title={playing ? "暂停" : "播放"} onClick={() => void onControl({ action: playing ? "pause" : "play" })}>
        {playing ? <Pause className="size-5 fill-current" /> : <Play className="size-5 fill-current" />}
      </Button>
      <Button type="button" size="icon" variant="ghost" disabled={!track.controls.next || busy} aria-label="下一首" title="下一首" onClick={() => void onControl({ action: "next" })}>
        <SkipForward className="fill-current" />
      </Button>
      {track.source === "netease" ? <span aria-hidden="true" /> : <Button type="button" size="icon" variant={repeatActive ? "secondary" : "ghost"} disabled={!canCycleRepeat || busy} aria-label={`循环模式：${track.repeatMode === "track" ? "单曲循环" : track.repeatMode === "list" ? "列表循环" : track.repeatMode === "unknown" ? "未同步，点击切换" : "关闭"}`} title={track.controls.repeat ? `循环模式：${track.repeatMode === "track" ? "单曲" : track.repeatMode === "list" ? "列表" : track.repeatMode === "unknown" ? "未同步，点击后由播放器切换一次" : "关闭"}` : "播放器未提供循环控制"} onClick={() => void onControl({ action: "cycle-repeat" })}>
        {track.repeatMode === "track" ? <Repeat1 className="size-4" /> : <Repeat2 className="size-4" />}
      </Button>}
    </div>
  </div>
}

export function MusicLyricsCard() {
  const [gallery, setGallery] = useState(() => localStorage.getItem("yangci.music-layout") === "gallery")
  const [webQueue, setWebQueue] = useState(() => localStorage.getItem("yangci.netease-edge-queue") === "on")
  const toggleWebQueue = () => {
    setWebQueue(!webQueue)
    try { localStorage.setItem("yangci.netease-edge-queue", webQueue ? "off" : "on") } catch { /* Session only. */ }
  }
  const switchLayout = () => {
    setGallery(!gallery)
    followLyrics()
    try { localStorage.setItem("yangci.music-layout", gallery ? "lyrics" : "gallery") } catch { /* Session only. */ }
  }
  const { snapshot, track, loading, busy, controlError, setSeekingMs, positionMs, currentIndex,
    refresh, runControl, calibrate, offsetMs, setOffset } = useMusicPlayer()
  const { layout, ready, reveal } = useAlbumEntrance(track)
  const currentRef = useRef<HTMLButtonElement>(null)
  const lyricsRef = useRef<HTMLDivElement>(null)
  const [browsing, setBrowsing] = useState(false)
  const resumeTimer = useRef<number | undefined>(undefined)
  const followLyrics = useCallback(() => {
    window.clearTimeout(resumeTimer.current)
    setBrowsing(false)
  }, [])
  const browseLyrics = () => {
    if (snapshot.lines.length === 0) return
    window.clearTimeout(resumeTimer.current)
    setBrowsing(true)
    resumeTimer.current = window.setTimeout(followLyrics, 5000)
  }
  useEffect(() => () => window.clearTimeout(resumeTimer.current), [])

  useLayoutEffect(() => {
    const container = lyricsRef.current
    const line = currentRef.current
    if (!container || browsing) return
    if (!line) { container.scrollTop = 0; return }
    let { clientHeight: height, clientWidth: width } = container
    let frame = 0
    const resize = new ResizeObserver(() => {
      if (container.clientHeight !== height || container.clientWidth !== width) {
        height = container.clientHeight
        width = container.clientWidth
        window.cancelAnimationFrame(frame)
        container.scrollTop = line.offsetTop - (height - line.offsetHeight) / 2
      }
    })
    resize.observe(container)
    const cleanup = () => { resize.disconnect(); window.cancelAnimationFrame(frame) }
    const target = Math.max(0, Math.min(container.scrollHeight - container.clientHeight,
      line.offsetTop - (container.clientHeight - line.offsetHeight) / 2))
    const start = container.scrollTop
    const distance = target - start
    // Seeking and track changes should land directly on the current line.
    if (Math.abs(distance) > container.clientHeight || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      container.scrollTop = target
      return cleanup
    }
    const startedAt = performance.now()
    const scroll = (now: number) => {
      const progress = Math.min(1, Math.max(0, now - startedAt) / 310)
      container.scrollTop = start + distance * (1 - (1 - progress) ** 3)
      if (progress < 1) frame = window.requestAnimationFrame(scroll)
    }
    frame = window.requestAnimationFrame(scroll)
    return cleanup
  }, [ready, browsing, gallery, currentIndex, track?.title, track?.artist, snapshot.lines.length])
  useEffect(() => { followLyrics() }, [track?.title, track?.artist, followLyrics])

  const seekOrCalibrate = useCallback(async (positionMs: number) => {
    followLyrics()
    if (track?.controls.seek) await runControl({ action: "seek", positionMs })
    else await calibrate(positionMs)
  }, [followLyrics, runControl, calibrate, track?.controls.seek])

  const positionLabel = track?.positionSource === "system" ? "系统精确进度"
    : track?.positionSource === "accessibility" ? "播放器精确进度"
      : track?.positionSource === "manual" ? "手动校准进度"
        : track?.positionSource === "estimated" ? "播放时间估算"
          : "没有播放进度"

  const playbackLabel = track?.status === "playing" ? "正在播放" : track?.status === "paused" ? "已暂停" : track?.status === "stopped" ? "已停止" : "音乐歌词"
  const provider = snapshot.provider === "netease" ? "网易云音乐" : snapshot.provider === "qqmusic" ? "QQ 音乐" : "LRCLIB"
  const album = track?.album && track.album !== track.title ? track.album : ""
  return <section className="music-page" data-gallery={gallery} aria-label="音乐歌词">
    <div className="music-toolbar">
      <div className="music-source">
        <AudioLines size={19} />
        <span>{playbackLabel}</span>
        {track && <span>{sourceLabel(track.source)}</span>}
      </div>
      {gallery && isEdgePlayer(track) && <Button variant="outline" className="music-layout-switch edge-queue"
        aria-pressed={webQueue} onClick={toggleWebQueue}
        title={webQueue ? "已启用，点击停止读取 Edge 中网易云音乐的队列" : "允许只读本机 Edge 默认配置中的网易云播放队列和模式"}>
        <ListEnd />网易云队列
      </Button>}
      <Button variant="outline" className="music-layout-switch" onClick={switchLayout}
        title={gallery ? "切换到歌词模式" : "切换到立体封面"}>
        {gallery ? <ListMusic /> : <GalleryHorizontalEnd />}{gallery ? "歌词模式" : "立体封面"}
      </Button>
      <Button variant="outline" size="icon" aria-label="打开迷你播放器" title="打开迷你播放器"
        onClick={() => void window.azoria.music.openMini()}><PictureInPicture2 /></Button>
      {track && snapshot.lines.length > 0 && <Dialog>
        <DialogTrigger asChild>
          <Button variant="outline" size="icon" aria-label="歌词同步" title="歌词同步"><Timer /></Button>
        </DialogTrigger>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>歌词同步</DialogTitle>
            <DialogDescription>只调整这首歌的歌词显示时间，主窗口和迷你播放器同步生效。</DialogDescription>
          </DialogHeader>
          <div className="rounded-xl bg-white/5 px-3 py-4 text-center">
            <p className="truncate text-xs text-zinc-400">{track.title}</p>
            <p className="mt-2 line-clamp-2 min-h-6 text-base font-medium">{snapshot.lines[currentIndex]?.text || "♪"}</p>
          </div>
          <div className="flex items-center justify-between gap-3">
            <Button variant="outline" disabled={offsetMs <= -10000} onClick={() => setOffset(offsetMs - 100)}><Minus />延后</Button>
            <output className="text-center text-sm tabular-nums">{offsetMs === 0 ? "原始时间" : (offsetMs > 0 ? "提前 " : "延后 ") + (Math.abs(offsetMs) / 1000).toFixed(1) + " 秒"}</output>
            <Button variant="outline" disabled={offsetMs >= 10000} onClick={() => setOffset(offsetMs + 100)}>提前<Plus /></Button>
          </div>
          <Button variant="ghost" disabled={!offsetMs} onClick={() => setOffset(0)}>恢复默认</Button>
        </DialogContent>
      </Dialog>}
      {track && <Dialog>
        <DialogTrigger asChild>
          <Button variant="outline" size="icon" aria-label="歌曲信息" title="歌曲信息"><Info /></Button>
        </DialogTrigger>
        <DialogContent className="max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="break-words pr-5 leading-snug">{track.title}</DialogTitle>
            <DialogDescription className="break-words">{track.artist || "未知歌手"}{album && ` · ${album}`}</DialogDescription>
          </DialogHeader>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-3 text-sm text-zinc-400 [&_dd]:break-words [&_dd]:text-zinc-100">
            <dt>播放器</dt><dd>{sourceLabel(track.source)}</dd>
            <dt>播放进度</dt><dd>{positionLabel}</dd>
            {track.source === "netease" ? <><dt>播放模式</dt><dd>{neteasePlaybackModeLabel(track)}</dd></> : <>
              {track.shuffleActive !== null && <><dt>随机播放</dt><dd>{track.shuffleActive ? "开启" : "关闭"}</dd></>}
              {track.repeatMode !== "unknown" && <><dt>循环模式</dt><dd>{track.repeatMode === "track" ? "单曲循环" : track.repeatMode === "list" ? "列表循环" : "关闭"}</dd></>}
            </>}
            <dt>歌词来源</dt><dd>{snapshot.provider ? provider : snapshot.message}</dd>
            {snapshot.provider && <><dt>歌词同步</dt><dd>{snapshot.syncReady ? "可用" : "需校准"}</dd></>}
            {snapshot.matchedTitle && <><dt>匹配歌曲</dt><dd>{snapshot.matchedTitle}{snapshot.matchedArtist && ` · ${snapshot.matchedArtist}`}</dd></>}
          </dl>
          {track.positionSource === "estimated" && <p className="text-sm leading-6 text-muted-foreground">当前进度为估算值。拖动进度条或点击正在播放的歌词可校准显示，不会改变播放器进度。</p>}
          {track.positionSource === "manual" && <p className="text-sm leading-6 text-muted-foreground">已手动校准。播放器进度变化后，可再次点击实际歌词重新校准。</p>}
        </DialogContent>
      </Dialog>}
      <Button variant="outline" size="icon" disabled={loading} aria-label="刷新音乐信息" title="刷新音乐信息"
        onClick={() => void refresh()}><RefreshCw className={loading ? "animate-spin" : ""} /></Button>
    </div>
    <div className="music-layout" ref={layout} data-loading={!ready}>
      <div className="music-player">
        <AlbumSleeve url={track?.artworkUrl ?? ""} title={track?.title ?? ""} onReady={reveal} gallery={gallery}
          song={gallerySong(track)} artist={track?.artist} queueEnabled={canPreviewQueue(track)} webQueue={webQueue && isEdgePlayer(track)}
          playing={ready && track?.status === "playing"} />
        {ready && track ? <>
          {gallery && <div className="gallery-lyric">{snapshot.lines[currentIndex]?.text}</div>}
          <div className="music-meta">
            <h1 title={track.title}>{track.title}</h1>
            <p title={[track.artist, album].filter(Boolean).join(" · ")}>
              <span>{track.artist || "未知歌手"}</span>
              {album && <><span aria-hidden="true">·</span><span>{album}</span></>}
            </p>
          </div>
          <PlaybackControls track={track} positionMs={positionMs} busy={busy} onPositionChange={setSeekingMs} onControl={runControl} onCalibrate={seekOrCalibrate} />
          {controlError && <p role="alert" className="mt-2 text-sm text-red-400">{controlError}</p>}
        </> : <p className="music-loading" role="status">{gallery && !track ? "等待播放歌曲" : "正在加载歌曲中..."}</p>}
      </div>
      {ready && track && !gallery && <div className="lyrics-panel">
        <div ref={lyricsRef} role="region" aria-label="同步歌词" className="music-lyrics" data-timed={snapshot.lines.length > 0} data-browsing={browsing}
          onWheel={browseLyrics} onTouchMove={browseLyrics}>
          {snapshot.lines.map((line, index) => <button type="button" key={`${line.timeMs}-${index}`}
            data-distance={currentIndex < 0 ? undefined : Math.min(4, Math.abs(index - currentIndex))}
            ref={index === currentIndex ? currentRef : undefined} aria-current={index === currentIndex ? true : undefined}
            title={track.controls.seek ? "点击跳转到这句歌词" : "点击将歌词进度校准到这句"}
            onClick={() => void seekOrCalibrate(Math.max(0, line.timeMs - offsetMs))}>{line.text}</button>)}
          {!snapshot.lines.length && snapshot.plainText && <p className="whitespace-pre-line">{snapshot.plainText}</p>}
          {!snapshot.lines.length && !snapshot.plainText && <div className="music-empty">
            <AudioLines size={34} strokeWidth={1.4} />
            <p>{snapshot.provider ? "暂无可显示的歌词" : snapshot.message || "暂未匹配到歌词"}</p>
          </div>}
        </div>
        {browsing ? <Button variant="secondary" size="sm" className="follow-lyrics" onClick={followLyrics}>回到当前歌词</Button>
          : snapshot.lines.length > 0 && !track.controls.seek && !snapshot.syncReady &&
          <span className="calibration-hint">点击当前唱到的歌词校准进度</span>}
      </div>}
    </div>
  </section>
}
