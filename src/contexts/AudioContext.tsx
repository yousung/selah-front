import { createContext, useContext, useEffect, useMemo, useRef, useState, useCallback, ReactNode, RefObject, SyntheticEvent } from 'react'
import { useSettingsStore } from '@/store/settingsStore'
import { useRecentStore } from '@/store/recentStore'
import { useQueueStore } from '@/store/queueStore'
import { useCachedMediaStore } from '@/store/cachedMediaStore'
import { api } from '@/lib/api'
import { buildLocalDashManifest, deleteMedia, getCachedMediaPlaybackUrl, isOpfsSupported, MEDIA_DOWNLOADED_EVENT, MEDIA_CORRUPT_EVENT } from '@/lib/mediaStore'
import type { MediaDownloadedDetail } from '@/lib/mediaStore'
import { checkDashSupport, destroyDash, ensureDashPlayer, isDashAbortError, isDashAttached, isStaleUrlDashError, loadDash, reloadOnceForShakaChunk, setDashVideoHeight, unloadDash } from '@/lib/dashPlayer'
import { isDesktopSafari, isIosWebKit } from '@/lib/mediaStore'
import { primeMediaElement } from '@/lib/mediaUnlock'
import { useBackgroundAudioHandoff } from '@/lib/useBackgroundAudioHandoff'
import { isIOS } from '@/lib/platform'
import { setLastDashSupport, setLastPlayback, setLastPlaybackError, setLastPlayAttempt } from '@/lib/mediaDiag'
import { thumbUrl, thumbQualityFor } from '@/lib/thumb'
import { saveSermonResume, clearSermonResume } from '@/lib/sermonResume'
import { isLiveVideo } from '@/lib/liveVideo'

interface VideoInfo {
  id: string
  youtubeId?: string | null
  title: string
  thumbnail: string | null
  tag: string | null
  type?: string | null
  hymnTitle?: string | null
  duration?: number | null
  chapter?: number | null
  playerPath?: string
  isSecret?: boolean | string | null
  isLive?: boolean | string | null
  categoryId?: string
  categoryTitle?: string
}

interface VideoDetail {
  id: string
  youtubeId?: string | null
  title: string
  thumbnail: string | null
  tag: string | null
  type?: string | null
  hymnTitle?: string | null
  chapter?: number | null
  duration?: number | null
  playerPath?: string | null
  lyric?: { hymnTitle?: string | null } | null
  isSecret?: boolean | string | null
  isLive?: boolean | string | null
}

interface AudioContextValue {
  currentVideo: VideoInfo | null
  isPlaying: boolean
  isLoading: boolean
  isEnded: boolean
  duration: number
  autoNextProgress: number | null
  error: string | null
  volume: number
  /**
   * 백엔드가 Invidious JSON 실패로 `latest_version` 폴백 URL을 준 스트림인가(`fallback: true`).
   * 다운로드 엔드포인트가 503이라 수동 다운로드 버튼을 숨기는 용도로만 쓴다(재생·seek은 동일).
   */
  isStreamFallback: boolean
  /** 실제 재생이 `<video>`(DASH)에서 일어나는가. 비디오 모드 + DASH 폴백 아님. 전체화면 버튼 노출 조건. */
  isVideoPlayback: () => boolean
  reactPlayerRef: RefObject<HTMLVideoElement | null>
  videoSlotRef: RefObject<HTMLDivElement | null>
  // resume: "이 트랙을 그 위치에서 이어서 연다"는 뜻 = **seekTo를 존중하라는 표시**.
  // 두 경우에 쓴다: (1) 내부 재진입(다운로드 완료 후 전환, 캐시 실패 후 스트림 폴백),
  // (2) 사용자가 이어듣기 팝업에서 그 위치를 명시적으로 고른 경우(PlayerPage).
  // (seek이 전면 개방되어 seekTo는 이 플래그 없이도 적용된다. 이 플래그는 샤카 청크 리로드 가드 등에 쓰인다.)
  playVideo: (video: VideoInfo, options?: { autoPlay?: boolean; skipRecentAdd?: boolean; seekTo?: number; resume?: boolean; fresh?: boolean }) => Promise<void>
  stop: () => void
  togglePlay: () => void
  /** 무조건 멈춤(토글 아님). 재생 대기 중인 자동재생도 취소 — 방송중 오버레이처럼 다른 소리가 시작될 때 쓴다. */
  pause: () => void
  seek: (seconds: number) => void
  seekBy: (delta: number) => void
  seekFraction: (fraction: number) => void
  cancelAutoNext: () => void
  setVolume: (v: number) => void
  onVideoPlay: () => void
  onVideoPause: () => void
  onVideoWaiting: () => void
  onVideoCanPlay: () => void
  onVideoTimeUpdate: (e: SyntheticEvent<HTMLVideoElement>) => void
  onVideoLoadedMetadata: (e: SyntheticEvent<HTMLVideoElement>) => void
  onVideoDurationChange: (e: SyntheticEvent<HTMLVideoElement>) => void
  onVideoEnded: () => void
  onVideoError: () => void
}

const AudioCtx = createContext<AudioContextValue | null>(null)
const PositionCtx = createContext<number>(0)

// 이번 세션 동안 로컬 재생을 건너뛰고 스트림으로만 가는 cacheKey(id-type) 집합.
// iOS에서 SW-라우팅 실패성 에러(NETWORK/SRC_NOT_SUPPORTED)에 파일을 보존한 채
// 폴백할 때, 재생→getCachedMediaPlaybackUrl→swUrl→다시 에러 무한루프를 막는다.
// (probe 0-0 206 성공이 전체 재생 성공을 보장하지 않기 때문.) reload 시 초기화.
const _forceStreamThisSession = new Set<string>()

// 손상 판정 후 1회 재다운로드를 시도한 cacheKey(id-type) 집합. 재다운로드한 파일이
// 또 손상이면(3초 무진행) 무한 재다운로드 루프를 막기 위해 이번 세션은 스트림으로 폴백한다.
// 재생이 실제로 진행되면(syncPosition) 해당 키를 비워 다음 손상 시 다시 재다운로드한다.
const _corruptRetriedThisSession = new Set<string>()

function stripBrackets(title: string) {
  return title.replace(/\[.*?\]/g, '').trim()
}

function updateMediaSessionMetadata(video: VideoInfo) {
  if (!('mediaSession' in navigator) || !('MediaMetadata' in window)) return
  const subtitle = stripBrackets(video.title)
  const title = video.hymnTitle?.trim() || subtitle || video.title

  const { mediaMode, quality } = useSettingsStore.getState()
  const artworkSrc = thumbUrl(video.thumbnail, thumbQualityFor(mediaMode, quality))

  navigator.mediaSession.metadata = new MediaMetadata({
    title,
    artist: subtitle || '주님의 교회',
    album: 'Selah',
    artwork: artworkSrc
      ? [
          { src: artworkSrc, sizes: '96x96' },
          { src: artworkSrc, sizes: '128x128' },
          { src: artworkSrc, sizes: '192x192' },
          { src: artworkSrc, sizes: '256x256' },
          { src: artworkSrc, sizes: '384x384' },
          { src: artworkSrc, sizes: '512x512' },
        ]
      : undefined,
  })
}

function clearMediaSessionMetadata() {
  if (!('mediaSession' in navigator)) return
  navigator.mediaSession.metadata = null
  navigator.mediaSession.playbackState = 'none'
  if (typeof navigator.mediaSession.setPositionState === 'function') {
    try { navigator.mediaSession.setPositionState() } catch { /* noop */ }
  }
}

function normalizeDbDuration(duration?: number | null) {
  return typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : null
}

export function AudioProvider({ children }: { children: ReactNode }) {
  // audioRef는 오디오 재생용 단일 <audio> 엘리먼트를 가리킨다. 캐시(same-origin blob/sw)든
  // 스트림(cross-origin)이든 이 하나의 엘리먼트로 직접 재생한다. (과거 곡별 볼륨 증폭·노이즈
  // 필터를 위해 Web Audio 그래프에 배선한 boost 엘리먼트를 별도로 뒀으나, iOS WebKit의
  // MediaElementSource 재생 끊김 버그로 기능 자체를 제거하고 단순 재생으로 되돌렸다.)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const reactPlayerRef = useRef<HTMLVideoElement | null>(null)
  const videoSlotRef = useRef<HTMLDivElement | null>(null)
  const quality = useSettingsStore((s) => s.quality)
  const mediaMode = useSettingsStore((s) => s.mediaMode)
  const videoQuality = useSettingsStore((s) => s.videoDownloadQuality)
  const autoNextDelay = useSettingsStore((s) => s.autoNextDelay)
  const playMode = useSettingsStore((s) => s.playMode)
  const playbackRate = useSettingsStore((s) => s.playbackRate)
  const queueIds = useQueueStore((s) => s.ids)
  const queueIndex = useQueueStore((s) => s.index)
  const setQueue = useQueueStore((s) => s.setQueue)
  const [currentVideo, setCurrentVideo] = useState<VideoInfo | null>(null)
  const [isPlaying, setIsPlaying] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [isEnded, setIsEnded] = useState(false)
  const [position, setPosition] = useState(0)
  const positionRef = useRef(0)
  // syncPosition에서 setPosition/updatePositionState(React 리렌더 유발)를 ~200ms로 스로틀하기 위한
  // 마지막 UI 동기화 시각. positionRef 자체 갱신/종료감지는 이 스로틀과 무관하게 매 timeupdate마다 수행.
  const lastUiSyncRef = useRef(0)
  const [duration, setDuration] = useState(0)
  const [autoNextProgress, setAutoNextProgress] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [volume, setVolume] = useState(1)
  const currentVideoDataRef = useRef<VideoInfo | null>(null)
  const playVideoRef = useRef<AudioContextValue['playVideo'] | null>(null)
  const localPlaybackRef = useRef<{ id: string; type: 'audio' | 'video' } | null>(null)
  // 네트워크 스트림(매니페스트/스트림 URL)으로 재생 중인 곡 — `?fresh=1` 재요청을 **1회** 쓸 수 있는 상태.
  // 백엔드는 Invidious 응답을 URL 만료까지(최대 5h) 캐시하므로, 그 URL이 일찍 죽으면 같은 요청으로는
  // 같은 죽은 URL을 또 받는다. 재시도 직전에 null로 내려(동기 check-and-set) 한 번만 나가게 한다.
  // seekTo는 이 재생이 요청받은 시작 위치다 — DASH 로드 실패 시점엔 positionRef가 아직 0이라 이걸로 복원한다.
  // 저장 파일(blob/SW/로컬 DASH) 재생과 fresh 재요청 자신은 null로 둔다.
  const freshRetryIdRef = useRef<{ id: string; seekTo: number | null } | null>(null)
  // fresh 재시도가 진행 중인 곡 id. 죽은 매니페스트는 오디오·비디오 스트림이 각각 CRITICAL을 내고 loadDash도
  // reject하므로, 첫 신호가 재시도를 띄운 뒤 남은 신호(이전 시도의 것)가 에러 배너/progressive 폴백으로
  // 새지 않게 이 동안은 조용히 버린다. 재시도의 playVideo가 끝나면(.finally) 내린다.
  const freshRetryInFlightRef = useRef<string | null>(null)
  const localFallbackInProgressRef = useRef(false)
  // 저장 파일 재생 감시 타이머(3초 무진행 → 손상 판정). 캐시 재생에만 설치한다.
  const cacheWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 손상→재다운로드 완료 시 재생을 재개할 대상(찬송 포함). MEDIA_DOWNLOADED 핸들러가 소비.
  const pendingCorruptReplayRef = useRef<{ id: string; type: 'audio' | 'video' } | null>(null)
  // 손상 판정 후 손상 파일을 떼어내는 동안(재다운로드 대기) 발생하는 미디어 error를
  // "재생 오류" 배너로 표시하지 않고 삼키기 위한 가드. 새 재생/진행 감지 시 해제된다.
  const corruptHandlingRef = useRef(false)
  const isPlayingRef = useRef(false)
  useEffect(() => { isPlayingRef.current = isPlaying }, [isPlaying])
  useEffect(() => { currentVideoDataRef.current = currentVideo }, [currentVideo])
  useEffect(() => {
    if (!('mediaSession' in navigator) || !currentVideo) return
    navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused'
  }, [currentVideo, isPlaying])
  // 재생 중 화면 자동잠금 방지(Screen Wake Lock). 지원 브라우저(iOS 16.4+ 등)에 한해 동작하며,
  // 사용자가 직접 전원버튼으로 잠그거나 앱을 백그라운드로 보내는 것은 막지 못한다(스펙상 탭이
  // hidden되면 잠금 자동 해제) — "자동 화면 꺼짐"만 방지한다. 탭이 다시 visible되면 재생 중일 때
  // 재요청한다.
  useEffect(() => {
    if (!('wakeLock' in navigator)) return
    let sentinel: WakeLockSentinel | null = null
    let cancelled = false
    const acquire = async () => {
      if (!isPlaying || document.visibilityState !== 'visible') return
      try {
        sentinel = await navigator.wakeLock.request('screen')
        if (cancelled) { sentinel.release().catch(() => {}); sentinel = null }
      } catch { /* 미지원/거부 — 무시 */ }
    }
    void acquire()
    const onVisible = () => { if (document.visibilityState === 'visible') void acquire() }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', onVisible)
      sentinel?.release().catch(() => {})
      sentinel = null
    }
  }, [isPlaying])
  // ── 설교(SERMON) 재생위치 전역 저장: 5초마다 videoId별 맵에 기록 ──
  // PlayerPage가 아닌 전역(AudioContext)에 두어 미니재생바 상태에서도 기록되게 한다.
  // 끝나기 30초 전 이후면 다 들은 것으로 보고 해당 설교 위치를 삭제한다.
  useEffect(() => {
    const interval = setInterval(() => {
      const vid = currentVideoDataRef.current
      if (!vid || vid.type !== 'SERMON') return
      const dur = durationRef.current
      if (dur <= 0) return
      const pos = positionRef.current
      if (pos >= dur - 30) { clearSermonResume(vid.id); return }
      if (pos <= 0) return
      saveSermonResume({
        videoId: vid.id,
        videoTitle: vid.title,
        categoryId: vid.categoryId,
        categoryTitle: vid.categoryTitle,
        playerPath: vid.playerPath,
        position: pos,
      })
    }, 5000)
    return () => clearInterval(interval)
  }, [])
  const pendingAutoPlayRef = useRef(false)
  const autoNextTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const currentVideoIdRef = useRef<string | null>(null)
  const durationRef = useRef(0)
  const hasAuthoritativeDurationRef = useRef(false)
  const pendingSeekRef = useRef<number | null>(null)
  const blobUrlRef = useRef<string | null>(null)
  // DB duration(currentVideo)을 절대 신뢰한다. Safari가 일부 AAC를 길이 2배(실콘텐츠+무음)로
  // 디코드해 element.duration이 틀려도, DB 값이 있으면 그것을 표시/재생바/종료감지/seek 클램프에
  // 모두 쓴다. DB 값이 없을 때만 element 파생 duration으로 폴백한다.
  const dbDuration = normalizeDbDuration(currentVideo?.duration)
  // DB 값만 신뢰. element.duration(Safari 2배 디코드)으로 폴백하지 않는다. DB가 없으면 0
  // (절대 element 2배를 표시하지 않음). _duration state는 내부 폴백 계산에만 남겨둔다.
  const effectiveDuration = dbDuration ?? 0
  void duration
  // durationRef/권위 플래그는 effectiveDuration 기준. syncPosition 종료감지·seek 클램프가
  // DB 길이를 써서 실제 끝에서 멈추고(무음 꼬리 제거) 시간 표시도 DB와 일치한다.
  useEffect(() => {
    durationRef.current = effectiveDuration
    hasAuthoritativeDurationRef.current = dbDuration != null
  }, [effectiveDuration, dbDuration])

  // 재생 객체가 duration 없이 들어오는 경로(persist된 큐 meta, 일부 preview/recent 등)가
  // 있어 currentVideo.duration이 undefined일 수 있다. 그러면 DB-신뢰 표시가 0이 된다.
  // currentVideo에 DB duration이 없으면 상세 API로 권위 duration을 가져와 패치한다.
  useEffect(() => {
    const cur = currentVideo
    if (!cur) return
    if (normalizeDbDuration(cur.duration) != null) return
    let cancelled = false
    api.get<VideoDetail>(`/videos/${cur.id}`)
      .then(({ data }) => {
        const d = normalizeDbDuration(data.duration)
        if (cancelled || d == null) return
        setCurrentVideo((v) => (v && v.id === cur.id ? { ...v, duration: d } : v))
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [currentVideo?.id, currentVideo?.duration])
  // 배속은 설교(SERMON)에만 적용. 찬송 등 그 외 콘텐츠는 항상 정속(1).
  const playbackRateRef = useRef(playbackRate)
  useEffect(() => { playbackRateRef.current = playbackRate }, [playbackRate])
  const applyPlaybackRate = useCallback((media: HTMLMediaElement) => {
    const isSermon = currentVideoDataRef.current?.type === 'SERMON'
    media.playbackRate = isSermon ? playbackRateRef.current : 1
  }, [])
  // 재생 중 설정에서 배속 변경 시 즉시 반영(설교일 때만). currentVideo 의존으로
  // 곡 전환 시에도 재실행돼 정속/배속이 콘텐츠 타입에 맞게 갱신된다.
  useEffect(() => {
    if (audioRef.current) applyPlaybackRate(audioRef.current)
    if (reactPlayerRef.current) applyPlaybackRate(reactPlayerRef.current)
  }, [playbackRate, currentVideo, applyPlaybackRate])

  const updateActualDuration = useCallback((durationSeconds: number) => {
    if (hasAuthoritativeDurationRef.current) return
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return
    setDuration(durationSeconds)
  }, [])

  const getKnownDuration = useCallback((mediaDuration: number) => {
    if (Number.isFinite(durationRef.current) && durationRef.current > 0) return durationRef.current
    if (Number.isFinite(mediaDuration) && mediaDuration > 0) return mediaDuration
    return null
  }, [])

  // 잠금화면/Now Playing 재생바를 권위 duration(DB)에 맞춘다. setPositionState를 안 주면
  // iOS는 element.duration(Safari가 일부 AAC를 2배로 디코드)을 써서 잠금화면 총시간이
  // 포그라운드(DB값)보다 길어진다 → 끝으로 드래그 시 실제 끝을 넘어 다음곡으로 튄다.
  const updatePositionState = useCallback((media: HTMLMediaElement) => {
    if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') return
    const duration = durationRef.current
    if (!Number.isFinite(duration) || duration <= 0) {
      // 권위 duration 미상 → 잔존 상태 클리어(2배값 노출 방지)
      try { navigator.mediaSession.setPositionState() } catch { /* noop */ }
      return
    }
    const position = Math.max(0, Math.min(positionRef.current, duration))
    const playbackRate = media.playbackRate || 1
    try {
      navigator.mediaSession.setPositionState({ duration, position, playbackRate })
    } catch { /* invalid state(예: position>duration 순간) 무시 */ }
  }, [])

  const syncPosition = useCallback((media: HTMLMediaElement) => {
    const knownDuration = durationRef.current
    const currentTime = media.currentTime

    // 실제 재생 진행 감지 → 손상 감시 타이머 해제 + 재다운로드 시도 플래그 초기화
    if (currentTime > 0) {
      if (cacheWatchdogRef.current) { clearTimeout(cacheWatchdogRef.current); cacheWatchdogRef.current = null }
      corruptHandlingRef.current = false
      const lp = localPlaybackRef.current
      if (lp) _corruptRetriedThisSession.delete(`${lp.id}-${lp.type}`)
    }

    if (hasAuthoritativeDurationRef.current && knownDuration > 0 && currentTime >= knownDuration) {
      media.pause()
      positionRef.current = knownDuration
      setPosition(knownDuration)
      setIsPlaying(false)
      setIsEnded(true)
      updatePositionState(media)
      return
    }

    positionRef.current = currentTime

    // React state(setPosition)/mediaSession 갱신은 ~200ms로 스로틀 — position은 timeupdate마다
    // (초당 수회) 바뀌어 이를 그대로 setState하면 useAudio() 소비자 13곳이 초당 수회 리렌더된다.
    // 증폭/노이즈필터(Web Audio worklet) 경로는 메인스레드 잼에 취약해 리렌더 폭주가 worklet
    // 언더런(미세 끊김)의 원인 중 하나였다. positionRef는 위에서 매번 갱신되므로 seek 등 즉시
    // 필요한 값 조회는 스로틀의 영향을 받지 않는다.
    const now = performance.now()
    if (now - lastUiSyncRef.current >= 200) {
      lastUiSyncRef.current = now
      setPosition(currentTime)
      updatePositionState(media)
    }
  }, [updatePositionState])

  const applySeek = useCallback((media: HTMLMediaElement, seconds: number) => {
    const knownDuration = getKnownDuration(media.duration)
    const target = knownDuration == null
      ? Math.max(0, seconds)
      : Math.max(0, Math.min(seconds, knownDuration))

    try {
      media.currentTime = target
      pendingSeekRef.current = null
      positionRef.current = target
      setPosition(target)
      setIsEnded(false)
      updatePositionState(media)
      return true
    } catch {
      pendingSeekRef.current = target
      setIsEnded(false)
      return false
    }
  }, [getKnownDuration, updatePositionState])

  const applyPendingSeek = useCallback((media: HTMLMediaElement) => {
    const pending = pendingSeekRef.current
    if (pending == null || media.readyState < 1) return
    applySeek(media, pending)
  }, [applySeek])

  const qualityRef = useRef(quality)
  useEffect(() => { qualityRef.current = quality }, [quality])
  // 비디오 모드 화질(설정 → 재생 → 화질)은 저장 화질이자 스트림 화질이다. 재생 중 변경도 바로 적용된다.
  useEffect(() => { setDashVideoHeight(videoQuality === '720p' ? 720 : 360) }, [videoQuality])
  const mediaModeRef = useRef(mediaMode)
  useEffect(() => { mediaModeRef.current = mediaMode }, [mediaMode])

  // MSE/ManagedMediaSource가 없는 기기(iOS 17.1 미만 Safari 등)는 DASH를 못 돌린다.
  // 그런 기기에서 비디오 모드를 켜면 화면은 못 주더라도 **소리는 나야 하므로**
  // `<audio>` 스트림 경로로 폴백한다. 기기 능력이라 세션 내내 안 바뀐다(리셋하지 않는다).
  const dashFallbackRef = useRef(false)
  /**
   * **이번 재생에서** shaka 청크 로드가 실패했는가. `dashFallbackRef`와 달리 래치하지 않고
   * `playVideo` 진입마다 리셋한다 — 청크 404는 기기 능력이 아니라 배포 직후 stale
   * index.html 같은 **일시적** 원인이라 다음 재생에서 다시 시도해야 한다.
   * 그래도 이번 재생 안에서는 `isVideoPlayback()`이 일관되게 false를 답해야 하므로
   * (재생 주체가 `<audio>`인데 `<video>`라고 답하면 error 가드·mediaSession·seek가 전부
   * 엉뚱한 엘리먼트를 본다) 아래 판정에 같이 넣는다.
   */
  const dashLoadFailedRef = useRef(false)
  /**
   * 실제 재생이 `<video>`(shaka)에서 일어나는가.
   * 비디오 모드라도 DASH 폴백 중이면 재생 주체는 `<audio>`이므로 false다.
   * 재생 엘리먼트를 고르는 모든 분기는 `mediaModeRef.current === 'video'` 대신 이걸 써야 한다.
   */
  // 비디오 모드 백그라운드 오디오 핸드오프 중인가(`useBackgroundAudioHandoff`). 켜져 있으면 재생 주체는 `<audio>`다.
  const audioHandoffActiveRef = useRef(false)
  const isVideoPlayback = useCallback(
    () => mediaModeRef.current === 'video' && !dashFallbackRef.current && !dashLoadFailedRef.current && !audioHandoffActiveRef.current,
    [],
  )
  const audioHandoff = useBackgroundAudioHandoff({
    audioRef,
    videoRef: reactPlayerRef,
    activeRef: audioHandoffActiveRef,
    isVideoPlayback,
    isPlayingRef,
    currentIdRef: currentVideoIdRef,
    positionRef,
    qualityRef,
    reloadVideoAt: (seekTo, autoPlay) => {
      const v = currentVideoDataRef.current
      if (v) void playVideoRef.current?.(v, { seekTo, autoPlay, skipRecentAdd: true, resume: true })
    },
  })

  /**
   * shaka가 `<audio>`를 몰고 있는가(= 이번 재생을 DASH 오디오 경로로 하기로 했는가).
   *
   * 재생 엘리먼트가 `<audio>`라는 점은 기존 오디오 경로와 같지만 **성질이 다르다**:
   * src를 밖에서 건드리면 안 되고, `getAttribute('src')`가 null이며, 스트림인데도 seek이 된다.
   * 그래서 2-상태였던 `isVideoPlayback()`만으로는 갈라지지 않아 별도 플래그를 둔다.
   *
   * "의도" 플래그다 — DASH 분기에 들어가는 **첫 await 이전**에 켠다. load 성공 후에 켜면
   * 그 사이(매니페스트 왕복 ~1초)에 끼어드는 MEDIA_DOWNLOADED 재진입이 이 값을 false로 보고
   * 캐시 경로로 들어가 `audio.src`를 쓰면서 attach 중인 MediaSource와 충돌한다.
   * 물리적 attach 여부는 `isDashAttached(audio)`가 따로 답한다(src 쓰기 가드는 그쪽을 쓴다).
   */
  const dashOnAudioRef = useRef(false)

  // 폴백 스트림 여부(수동 다운로드 버튼 숨김용).
  const [isStreamFallback, setIsStreamFallback] = useState(false)

  /**
   * `<audio>`를 shaka에서 완전히 떼어낸다. **`audio.src`를 쓰기 전에 반드시 거쳐야 한다** —
   * attach된 엘리먼트에 밖에서 src를 쓰면 shaka가 물고 있는 MediaSource가 깨져 재생이 죽는다.
   * `unloadDash()`는 attach를 유지하므로 여기선 부족하다(detach까지 하는 `destroyDash()`를 쓴다).
   * Player 인스턴스는 다음 DASH 재생 때 다시 만들어진다 — shaka 모듈 자체는 이미 로드돼 있어 싸다.
   */
  const releaseAudioFromDash = useCallback(async () => {
    dashOnAudioRef.current = false
    if (isDashAttached(audioRef.current)) await destroyDash()
  }, [])

  const cancelAutoNext = useCallback(() => {
    if (autoNextTimerRef.current) {
      clearInterval(autoNextTimerRef.current)
      autoNextTimerRef.current = null
    }
    setAutoNextProgress(null)
  }, [])

  const clearCacheWatchdog = useCallback(() => {
    if (cacheWatchdogRef.current) {
      clearTimeout(cacheWatchdogRef.current)
      cacheWatchdogRef.current = null
    }
  }, [])

  // 저장(다운로드) 파일을 자동재생으로 틀 때만 호출한다. 3초 내 실제 재생 진행(position>0)이
  // 없으면 파일 손상으로 간주: 파일 삭제 후 재다운로드(MEDIA_CORRUPT_EVENT)를 트리거하고,
  // 재다운로드 후에도 손상이면 무한루프 방지로 스트림 폴백한다.
  // 오디오에만 설치된다. 비디오 저장분은 로컬 DASH(shaka)로 트는데, 손상이면 shaka error →
  // 스트림 재시도 경로를 타므로 이 watchdog(=`<audio>` src 전제)이 필요 없다.
  const armCacheWatchdog = useCallback((id: string) => {
    clearCacheWatchdog()
    const type = 'audio' as const
    const key = `${id}-${type}`
    cacheWatchdogRef.current = setTimeout(() => {
      cacheWatchdogRef.current = null
      const lp = localPlaybackRef.current
      // 여전히 같은 로컬 재생이고, 다른 폴백이 진행 중이 아니며, 진행이 전혀 없을 때만 손상 처리
      if (!lp || `${lp.id}-${lp.type}` !== key) return
      if (localFallbackInProgressRef.current) return
      const media = audioRef.current
      if (positionRef.current > 0 || (media?.currentTime ?? 0) > 0) return
      const activeVideo = currentVideoDataRef.current

      // 손상 확정: 캐시 재생 요청 후 3초간 재생이 시작/진행되지 않음.
      // 손상 파일을 떼어낸다(중단된 src로 인한 후속 error는 corruptHandlingRef로 삼킴).
      localPlaybackRef.current = null
      pendingAutoPlayRef.current = false
      corruptHandlingRef.current = true
      if (media) {
        media.pause()
        // isDashAttached 가드가 없어도 안전한 이유: 이 watchdog은 `localPlaybackRef`가 이 곡을
        // 가리킬 때만(=저장 파일 재생 중일 때만) 여기 도달하는데, 그 경로는 진입 전에
        // releaseAudioFromDash()로 shaka를 이미 떼어낸다. **이 불변식이 깨지면 가드를 넣어야 한다.**
        media.src = ''
      }
      setIsLoading(false)
      setIsPlaying(false)
      setLastPlaybackError({
        code: null,
        networkState: media?.networkState ?? null,
        readyState: media?.readyState ?? null,
        src: media?.src || null,
        preservedFile: false,
      })

      if (_corruptRetriedThisSession.has(key)) {
        // 재다운로드한 파일도 손상 → 무한 재다운로드 방지: 이번 세션은 스트림으로 폴백.
        _forceStreamThisSession.add(key)
        pendingCorruptReplayRef.current = null
        // 손상 파일은 소유자(비디오 저장 공유 여부)와 무관하게 지운다.
        void deleteMedia(id, type, { purge: true }).finally(() => {
          useCachedMediaStore.getState().refresh()
          if (activeVideo) {
            void playVideoRef.current?.(activeVideo, { autoPlay: true, skipRecentAdd: true, seekTo: 0 })
          }
        })
        return
      }

      // 첫 손상: 삭제 후 재다운로드 트리거. PlayerPage가 메시지 표시 + handleDownload 실행,
      // 다운로드 완료 시 MEDIA_DOWNLOADED 핸들러가 pendingCorruptReplay로 재생을 재개한다.
      _corruptRetriedThisSession.add(key)
      pendingCorruptReplayRef.current = { id, type }
      void deleteMedia(id, type, { purge: true })
        .finally(() => useCachedMediaStore.getState().refresh())
        .finally(() => window.dispatchEvent(new CustomEvent(MEDIA_CORRUPT_EVENT, { detail: { id, type } })))
    }, 3000)
  }, [clearCacheWatchdog])

  const isMountedRef = useRef(false)
  useEffect(() => {
    if (!isMountedRef.current) { isMountedRef.current = true; return }
    clearCacheWatchdog()
    pendingCorruptReplayRef.current = null
    corruptHandlingRef.current = false
    audioHandoff.reset()
    // shaka가 <audio>를 몰고 있으면 src를 비우면 안 된다 — 아래 destroyDash()가 detach하면서
    // 정리한다. 순서상 여기가 destroyDash보다 먼저라 가드가 없으면 MediaSource를 깨뜨린다.
    if (audioRef.current) {
      audioRef.current.pause()
      if (!isDashAttached(audioRef.current)) audioRef.current.src = ''
    }
    dashOnAudioRef.current = false
    // 모드 전환 → Layout이 <video>를 언마운트/재마운트하므로 shaka Player를 완전히 파괴한다.
    // (destroyDash는 reactPlayerRef가 이미 null이어도 자체 보관한 엘리먼트에서 detach한다.)
    reactPlayerRef.current?.pause()
    void destroyDash()
    clearMediaSessionMetadata()
    cancelAutoNext()
    localPlaybackRef.current = null
    localFallbackInProgressRef.current = false
    pendingAutoPlayRef.current = false
    pendingSeekRef.current = null
    setCurrentVideo(null)
    currentVideoDataRef.current = null
    currentVideoIdRef.current = null
    hasAuthoritativeDurationRef.current = false
    setIsPlaying(false)
    setIsLoading(false)
    setIsEnded(false)
    positionRef.current = 0
    setPosition(0)
    setDuration(0)
    setError(null)
  }, [audioHandoff, cancelAutoNext, clearCacheWatchdog, mediaMode])

  // 스트림 재생 실패 시 같은 곡을 `fresh`로 한 번만 다시 연다(freshRetryIdRef 주석 참고). 다시 열었으면 true.
  // seekTo는 지금 잡아 둔다 — playVideo가 시작하자마자 positionRef를 0으로 되돌린다.
  const tryFreshRetry = useCallback((): boolean => {
    const active = currentVideoDataRef.current
    const armed = freshRetryIdRef.current
    if (!active || armed?.id !== active.id) return false
    freshRetryIdRef.current = null
    const seekTo = pendingSeekRef.current ?? (positionRef.current > 0 ? positionRef.current : armed.seekTo ?? undefined)
    // 일시정지 중 버퍼링 실패로 소리가 나면 안 된다 — MEDIA_DOWNLOADED 재진입과 같은 기준.
    const autoPlay = isPlayingRef.current || pendingAutoPlayRef.current
    freshRetryInFlightRef.current = active.id
    void playVideoRef.current?.(active, { autoPlay, skipRecentAdd: true, resume: true, seekTo, fresh: true })
      .finally(() => {
        if (freshRetryInFlightRef.current === active.id) freshRetryInFlightRef.current = null
      })
    return true
  }, [])

  /** 현재 곡의 fresh 재시도가 진행 중인가(freshRetryInFlightRef 주석). */
  const isFreshRetrying = useCallback(
    () => freshRetryInFlightRef.current !== null && freshRetryInFlightRef.current === currentVideoIdRef.current,
    [],
  )

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return

    const makeHandlers = (audio: HTMLAudioElement): [string, EventListener][] => [
      ['loadedmetadata', () => updateActualDuration(audio.duration)],
      ['durationchange', () => updateActualDuration(audio.duration)],
      ['loadedmetadata', () => applyPendingSeek(audio)],
      ['durationchange', () => applyPendingSeek(audio)],
      ['timeupdate', () => syncPosition(audio)],
      ['play', () => {
        pendingAutoPlayRef.current = false
        setIsPlaying(true); setIsLoading(false); updatePositionState(audio)
      }],
      ['pause', () => {
        setIsPlaying(false)
      }],
      ['waiting', () => setIsLoading(true)],
      ['canplay', () => {
        applyPendingSeek(audio)
        // 배속 재적용. `load()`는 스펙상 playbackRate를 defaultPlaybackRate(=1)로 되돌리는데,
        // 스트림 경로는 `audio.src = ...` → applyPlaybackRate → `load()` 순서라 설정한 배속이
        // 곧바로 지워진다(HEAD 2.4.34 실측: 설정 1.5x인데 스트림 재생은 rate=1). 저장 파일
        // 재생은 load()를 안 타서 멀쩡했기 때문에 "다운로드하면 배속이 되는" 증상으로 보였다.
        // <video>는 이미 onVideoCanPlay에서 같은 처리를 한다 — 여기서 대칭을 맞춘다.
        applyPlaybackRate(audio)
        setIsLoading(false)
        // 모바일 브라우저는 동적 src 직후 play()를 보류하는 경우가 있다.
        // 실제 play 이벤트 전까지 자동재생 의도를 유지하고 재생 가능 시 다시 요청한다.
        if (pendingAutoPlayRef.current && audio.paused) {
          void audio.play().catch(() => { setIsLoading(false) })
        }
      }],
      ['ended', () => {
        setIsPlaying(false); setIsEnded(true)
        const v = currentVideoDataRef.current
        if (v?.type === 'SERMON') clearSermonResume(v.id)
      }],
      ['error', () => {
        // 비디오 모드에서 <audio>는 쓰이지 않는다(재생은 shaka가 <video>에서 한다).
        // 이 엘리먼트의 error를 사용자 배너로 올리면 멀쩡한 DASH 재생 위에 "재생 오류"가 뜬다.
        // 단 DASH 폴백 중이면 재생 주체가 <audio>라 이 error는 진짜다 — 거르면 안 된다.
        if (isVideoPlayback()) return
        // src를 비우는 정리 과정(effect cleanup의 `audio.src = ''`, 모드 전환)에서도 브라우저는
        // error(code 4, MEDIA_ERR_SRC_NOT_SUPPORTED)를 쏜다. 실제 재생 실패가 아니므로 무시한다.
        // (React StrictMode의 dev 이펙트 2회 실행이 이 경로를 매 로드마다 밟게 만든다.)
        //
        // 단 shaka가 이 <audio>를 몰고 있으면 판정 기준이 다르다: shaka 5.x는 MediaSource를
        // `src` 속성이 아니라 `<source>` 자식으로 붙이므로 **정상 재생 중에도 속성은 null**이다.
        // 그대로 두면 DASH 오디오의 진짜 에러를 전부 삼켜 무음만 남는다(<video>에서 이미 밟은
        // 지뢰라 거긴 currentSrc로 고쳐뒀다). attach 중이면 같은 기준(currentSrc)을 쓴다.
        if (isDashAttached(audio) ? !audio.currentSrc : !audio.getAttribute('src')) return
        if (cacheWatchdogRef.current) { clearTimeout(cacheWatchdogRef.current); cacheWatchdogRef.current = null }
        // 손상 처리 중 떼어낸 src로 인한 후속 error는 무시(재다운로드 흐름 유지).
        if (corruptHandlingRef.current) { setIsLoading(false); return }
        const localPlayback = localPlaybackRef.current
        const activeVideo = currentVideoDataRef.current
        if (localPlayback && activeVideo?.id === localPlayback.id && !localFallbackInProgressRef.current) {
          // 아직 적용되지 못한 pending seek이 있으면 그게 "있어야 할 위치"다. loadedmetadata
          // 전에 error가 나면 positionRef는 0이라, 이걸 안 보면 폴백이 0초로 되감긴다.
          const seekTo = pendingSeekRef.current ?? positionRef.current
          const errorCode = audio.error?.code ?? null
          // 진짜 손상(MEDIA_ERR_DECODE=3)일 때만 파일 삭제한다. NETWORK(2)/
          // SRC_NOT_SUPPORTED(4)/ABORTED(1) 등 SW-라우팅 실패성 에러에선 파일을 보존하고
          // 이번 세션만 스트림으로 폴백한다. (데스크탑 Chrome 포함 전 플랫폼 적용:
          // 다운로드 직후 자동재생이 SW 경유 캐시재생에서 SRC_NOT_SUPPORTED로 실패하면
          // 멀쩡한 다운로드 파일이 즉시 삭제 → 새로고침마다 재다운로드되던 버그를 막는다.)
          const shouldDelete = errorCode === MediaError.MEDIA_ERR_DECODE
          setLastPlaybackError({
            code: errorCode,
            networkState: audio.networkState,
            readyState: audio.readyState,
            src: audio.src || null,
            preservedFile: !shouldDelete,
          })
          localFallbackInProgressRef.current = true
          localPlaybackRef.current = null
          audio.pause()
          // 위 watchdog과 같은 이유로 가드가 없다: 이 블록은 `localPlayback`(=저장 파일 재생)
          // 조건 안이고, 그 경로는 releaseAudioFromDash()로 shaka를 떼고 들어온다.
          audio.src = ''
          const cleanup = shouldDelete
            ? deleteMedia(localPlayback.id, localPlayback.type, { purge: true })
                .finally(() => useCachedMediaStore.getState().refresh())
            : Promise.resolve()
          if (!shouldDelete) {
            // 파일 보존 시: 재생→swUrl→재에러 무한루프를 막기 위해 이번 세션 스킵 등록.
            _forceStreamThisSession.add(`${localPlayback.id}-${localPlayback.type}`)
          }
          void cleanup.finally(() => {
            setError(null)
            void playVideoRef.current?.(activeVideo, {
              autoPlay: true,
              skipRecentAdd: true,
              seekTo,
              resume: true,
            }).finally(() => { localFallbackInProgressRef.current = false })
          })
          return
        }
        // 스트림 URL 재생 실패(백엔드 캐시의 URL이 일찍 만료된 경우 등) → `fresh`로 URL을 새로 받아 1회 재시도.
        // <audio>는 HTTP 상태를 노출하지 않아 원인을 가리지 않는다. 횟수는 freshRetryIdRef가 1회로 묶는다.
        // shaka가 몰던 <audio>면 같은 실패가 shaka error로도 온다 — 이미 재시도 중이면 버린다.
        if (isDashAttached(audio) && isFreshRetrying()) return
        if (tryFreshRetry()) return
        setError('재생 오류가 발생했습니다.')
        setIsLoading(false)
      }],
    ]

    const handlers = makeHandlers(audio)
    handlers.forEach(([event, handler]) => audio.addEventListener(event, handler))

    return () => {
      handlers.forEach(([event, handler]) => audio.removeEventListener(event, handler))
      audio.pause()
      // shaka가 붙어 있으면 src를 비우는 게 아니라 떼어내야 한다(MediaSource 파손 방지).
      if (isDashAttached(audio)) { dashOnAudioRef.current = false; void destroyDash() }
      else audio.src = ''
      if (blobUrlRef.current) { URL.revokeObjectURL(blobUrlRef.current); blobUrlRef.current = null }
    }
  }, [applyPendingSeek, applyPlaybackRate, isFreshRetrying, isVideoPlayback, syncPosition, tryFreshRetry, updateActualDuration, updatePositionState])

  // shaka error 이벤트(로드 중단/취소 코드는 dashPlayer가 걸러낸 뒤 호출) → 기존 에러 UX.
  // 이게 없으면 매니페스트/세그먼트 실패 시 사용자가 회색 화면만 보게 된다.
  const handleDashError = useCallback((code: number | null, httpStatus: number | null) => {
    // 세그먼트 URL 만료(403/410 등) → 매니페스트를 `fresh`로 다시 받아 1회 재시도한다. 이 콜백은
    // dashPlayer의 severity 게이트(CRITICAL만)를 통과한 뒤에만 불리고, 로컬 DASH는 freshRetryIdRef가 null이라 제외된다.
    if (isFreshRetrying()) return
    if (isStaleUrlDashError(code, httpStatus) && tryFreshRetry()) return
    // shaka가 <audio>를 몰고 있으면 실패한 엘리먼트도 메시지도 오디오 쪽이다.
    // (오디오만 듣는 사용자에게 "비디오 재생 오류"가 뜨면 무슨 말인지 알 수 없다.)
    const onAudio = dashOnAudioRef.current
    const el = onAudio ? audioRef.current : reactPlayerRef.current
    setLastPlaybackError({
      code,
      networkState: el?.networkState ?? null,
      readyState: el?.readyState ?? null,
      src: `dash:${currentVideoIdRef.current ?? ''}`,
      preservedFile: true,
    })
    setError(onAudio ? '재생 오류가 발생했습니다.' : '비디오 재생 오류가 발생했습니다.')
    setIsLoading(false)
    // 엘리먼트가 아직 재생 중이면(버퍼가 남아 소리/화면이 계속 나오는 상태) isPlaying을
    // 내리면 안 된다. React 상태만 "정지"가 되어 재생버튼이 굳고, 사용자가 그 버튼을 누르면
    // togglePlay가 `video.paused === false`를 보고 **멀쩡히 나오던 재생을 오히려 일시정지**시킨다.
    // 실제로 멈추는 순간엔 <video>의 pause 이벤트(onVideoPause)가 isPlaying을 내려준다.
    if (!el || el.paused) setIsPlaying(false)

    // 이 재생은 죽었다 → DASH 관련 상태를 내려놓는다(둘 다 안 내리면 이후가 망가진다):
    //  - dashOnAudioRef가 true로 남으면 MEDIA_DOWNLOADED 핸들러가 "DASH로 잘 재생 중"이라고
    //    보고 로컬 전환을 건너뛴다 → 다운로드가 끝나도 **저장 파일이 죽은 재생을 못 살린다.**
    // 여기서 false로 내려도 shaka는 아직 <audio>에 attach된 상태라, 이어지는 캐시 재생은
    // releaseAudioFromDash()의 isDashAttached() 검사에 걸려 정상적으로 detach 후 진행된다.
    dashOnAudioRef.current = false
  }, [isFreshRetrying, tryFreshRetry])

  const playVideo = useCallback(async (video: VideoInfo, options?: { autoPlay?: boolean; skipRecentAdd?: boolean; seekTo?: number; resume?: boolean; fresh?: boolean }) => {
    // 비공개 영상: 모든 미디어 요청 차단 + 현재 재생 중인 미디어를 즉시 멈춘다.
    // (early-return만 하면 이전 곡 오디오가 계속 재생되고, currentVideo가 이전 곡으로
    //  남아 그 곡 다운로드 완료 시 재생되는 버그가 생긴다.)
    if (video.isSecret) {
      cancelAutoNext()
      clearCacheWatchdog()
      pendingCorruptReplayRef.current = null
      corruptHandlingRef.current = false
      // shaka가 <audio>를 몰고 있으면 src를 비우지 말고 떼어낸다(MediaSource 파손 방지).
      // unloadDash()는 attach를 유지하므로, 다음 재생이 progressive면 src를 못 쓴다.
      const audioEl = audioRef.current
      if (audioEl) {
        audioEl.pause()
        if (!isDashAttached(audioEl)) audioEl.src = ''
      }
      reactPlayerRef.current?.pause()
      dashOnAudioRef.current = false
      setIsStreamFallback(false)
      // <audio>에 붙어 있었으면 detach까지(destroy) 해야 다음 progressive 재생이 src를 쓸 수 있다.
      // <video>는 어차피 DASH 전용이라 attach를 유지하는 unload가 싸다.
      if (isDashAttached(audioEl)) void destroyDash()
      else void unloadDash()
      clearMediaSessionMetadata()
      localPlaybackRef.current = null
      pendingAutoPlayRef.current = false
      pendingSeekRef.current = null
      currentVideoDataRef.current = video
      currentVideoIdRef.current = video.id
      setCurrentVideo(video)
      setIsPlaying(false)
      setIsLoading(false)
      setIsEnded(false)
      hasAuthoritativeDurationRef.current = false
      positionRef.current = 0
      setPosition(0)
      setDuration(0)
      setError(null)
      return
    }

    const autoPlay = options?.autoPlay ?? true
    const isVideoMode = mediaModeRef.current === 'video'
    // 아래 스트림 분기가 URL을 받은 뒤에만 다시 켠다(저장 파일 재생·fresh 재요청은 꺼진 채로 둔다).
    freshRetryIdRef.current = null
    const freshParams = options?.fresh ? { fresh: 1 } : {}

    // ── iOS 제스처 언락 (반드시 이 함수의 첫 await 이전 = 아직 사용자 제스처 태스크 안) ──
    // 구형 iOS WebKit은 엘리먼트별로 "제스처 중 play()가 한 번 불렸는가"를 요구한다. 이 함수는
    // 스트림 URL/매니페스트를 await로 받아온 **뒤에** play()를 부르므로 그 요구를 못 맞춘다.
    // 무음 WAV로 미리 언락해 둔다.
    //
    // ⚠️ 이게 실기기 증상("첫 탭 무음, 두 번째 탭부터 재생")의 원인이라는 **확증은 없다.**
    // iOS 26.5 시뮬레이터 실측에서는 프라이머 없이도 await 후 play()가 성공했다(WebKit 16.4+는
    // transient activation 모델이라 수백 ms 갭이 제스처를 끊지 않는다). 시뮬레이터가 이 제약을
    // 강제하지 않아 재현이 안 되는 것인지, 원인이 딴 데 있는지는 미결이다. 저비용·저위험
    // 완화책으로 남겨두고, 실제 판정은 아래 setLastPlayAttempt가 남기는 실기기 데이터로 한다.
    //
    // 옛 src를 무음으로 덮으므로 이전 곡이 새어나오지 않는다. 제스처 없이 호출된 경우
    // (자동재생 effect, auto-next, MEDIA_DOWNLOADED 재진입)엔 play()가 조용히 거절될 뿐이고
    // 엘리먼트는 어차피 EMPTY로 되돌아가므로 무해하다.
    let primed = false
    if (isIOS()) {
      // shaka가 잡고 있는 <video>는 건드리면 MediaSource가 깨진다. 그 경우 이미 앞선 재생으로
      // 언락돼 있다. DASH 폴백 중엔 재생 주체가 <audio>라 오디오는 항상 언락한다.
      if (isVideoMode) {
        const videoEl = reactPlayerRef.current
        if (videoEl && !isDashAttached(videoEl)) primeMediaElement(videoEl)
      }
      // <audio>도 같은 가드가 필요하다. 프라이머는 `src = SILENT_WAV`를 쓰므로, shaka가 붙은
      // <audio>에 무조건 걸면 두 번째 곡부터 MediaSource가 깨진다(무음/재생 불가).
      if (!isDashAttached(audioRef.current)) primeMediaElement(audioRef.current)
      primed = true
    }

    cancelAutoNext()
    // 새 재생 요청 → 이전 손상 감시 타이머/대기 중인 손상 재생 해제(스테일 방지)
    clearCacheWatchdog()
    pendingCorruptReplayRef.current = null
    corruptHandlingRef.current = false
    currentVideoDataRef.current = video
    setCurrentVideo(video)
    updateMediaSessionMetadata(video)
    currentVideoIdRef.current = video.id
    if (!options?.skipRecentAdd) useRecentStore.getState().add({
      id: video.id,
      youtubeId: video.youtubeId ?? null,
      title: video.title,
      thumbnail: video.thumbnail,
      tag: video.tag,
      type: video.type ?? null,
      hymnTitle: video.hymnTitle ?? null,
      duration: video.duration ?? null,
      chapter: video.chapter ?? null,
      isLive: video.isLive ?? null,
    })
    setIsLoading(true)
    setError(null)
    setIsEnded(false)
    // 어느 경로로 갈지 아직 모른다 → 일단 "스트림 seek 불가"로 리셋하고, DASH 로드에
    // 성공한 분기에서만 다시 켠다. 여기서 안 지우면 이전 곡의 DASH 상태가 남아
    // seek 버튼이 켜진 채 눌러도 안 되는 상태가 된다.
    setIsStreamFallback(false)
    // 곡 전환 시 옛 미디어를 즉시 멈춘다. 안 그러면 아래 async(getCachedMediaPlaybackUrl 등)
    // 동안 옛 트랙의 timeupdate가 계속 발화해 positionRef를 옛 위치로 되돌리고, 새 트랙의
    // 빠른 재다운로드 재생(seekTo: positionRef.current)이 옛 위치로 점프하는 버그가 생긴다.
    audioRef.current?.pause()
    reactPlayerRef.current?.pause()
    audioHandoff.discardPrepared()
    positionRef.current = 0
    pendingSeekRef.current = null
    setPosition(0)
    const dbDuration = normalizeDbDuration(video.duration)
    hasAuthoritativeDurationRef.current = dbDuration != null
    setDuration(dbDuration ?? 0)

    const mediaType = isVideoMode ? 'video' : 'audio'
    const cacheKey = `${video.id}-audio`
    // 이 블록(`<audio src>` 저장 파일 재생)은 오디오 전용이다. 비디오 저장분은 아래 비디오 분기가 로컬 DASH로 튼다.
    if (!isVideoMode && isOpfsSupported() && !_forceStreamThisSession.has(cacheKey)) {
      try {
        const localUrl = await getCachedMediaPlaybackUrl(video.id, 'audio')
        if (localUrl) {
          if (blobUrlRef.current) { URL.revokeObjectURL(blobUrlRef.current); blobUrlRef.current = null }
          if (localUrl.startsWith('blob:')) blobUrlRef.current = localUrl
          localPlaybackRef.current = { id: video.id, type: 'audio' }
          setLastPlayback({ id: video.id, type: 'audio', source: localUrl.startsWith('blob:') ? 'blob' : 'sw', src: localUrl })
          const audio = audioRef.current
          if (!audio) return
          // 직전 곡을 DASH로 틀었다면 shaka가 이 <audio>를 물고 있다. 떼지 않고 src를 쓰면
          // MediaSource가 깨져 재생이 죽는다(await 뒤라 트랙 교체 재확인 필요).
          await releaseAudioFromDash()
          if (currentVideoIdRef.current !== video.id) return
          audio.src = localUrl
          audio.volume = volume
          applyPlaybackRate(audio)
          pendingAutoPlayRef.current = autoPlay
          if (options?.seekTo != null) pendingSeekRef.current = options.seekTo
          if (!autoPlay) {
            audio.load()
            setIsLoading(false)
            return
          }
          // 저장 파일 재생: 3초 무진행 시 손상 판정 watchdog.
          armCacheWatchdog(video.id)
          try {
            setLastPlayAttempt({ phase: 'cache', el: audio, error: null, primed, pending: true })
            await audio.play()
            setLastPlayAttempt({ phase: 'cache', el: audio, error: null, primed })
          } catch (e) {
            setLastPlayAttempt({ phase: 'cache', el: audio, error: e, primed })
            setIsLoading(false)
            // 자동재생 차단(NotAllowedError)과 재생 중단(AbortError)은 **파일 손상이 아니다**
            // → watchdog 해제(멀쩡한 파일 오삭제 방지).
            // AbortError는 다른 코드가 이 엘리먼트의 src를 갈아끼웠을 때 나온다. shaka teardown
            // 경합은 destroyDash의 idempotent teardown으로 막았지만, 그런 부류의 경합이 하나라도
            // 남으면 결과가 "멀쩡한 다운로드 파일 삭제 + 재다운로드"라 안전망을 같이 둔다.
            const errName = (e as DOMException)?.name
            if (
              (errName === 'NotAllowedError' || errName === 'AbortError') &&
              localPlaybackRef.current?.id === video.id &&
              localPlaybackRef.current?.type === 'audio'
            ) {
              clearCacheWatchdog()
            }
          }
          return
        }
      } catch {}
    }

    // ── Safari 계열 오디오는 스트림을 DASH로 받는다 ──────────────────────────────
    // Invidious 오디오 스트림(itag 140)은 fragmented MP4다(moov에 샘플 테이블 없음 +
    // moof/mdat 조각). Chrome 계열은 progressive로 스트리밍 디먹싱하지만 Safari
    // (AVFoundation)는 인덱스를 만들려고 **파일 전체를 읽는다** → 49MB 설교가 27.8초 뒤에야
    // 재생을 시작한다(iPhone 17 시뮬 실측). MSE로 먹이면 shaka가 sidx로 필요한 레인지만
    // 받아 즉시 시작한다. 근거 전문: `.omc/findings-download-slow.md`.
    //
    // 게이트가 Safari 계열 전체인 이유: 같은 증상을 **호스트 맥 Safari에서도 재현**했다
    // (progressive로 readyState가 25초간 0, DASH로는 410ms만에 로드 + 20초 버퍼).
    // `isDesktopSafari()`는 iPadOS의 데스크탑 UA도 잡는다 — iPad Safari는 UA에 iPhone/iPad가
    // 없어 `isIosWebKit()`만으로는 놓친다. Chrome/Firefox/안드로이드는 두 판정 모두 거짓이라
    // 코드상 기존 progressive 경로가 그대로 실행된다.
    // UA 판정을 **먼저** 평가해야 비-Safari가 shaka(~800KB/gzip 267KB) 동적 import를 타지 않는다.
    const wantsAudioDash = !isVideoMode && (isIosWebKit() || isDesktopSafari())

    // MSE 미지원 기기는 DASH를 아예 못 돌린다. 확인 없이 load()하면 실패해서
    // 화면도 소리도 안 나오므로(= progressive 시절 대비 기능 회귀), 아래 오디오
    // 스트림 경로로 흘려보낸다.
    //
    // **"기기 미지원"과 "청크 로드 실패"를 구분해서 래치한다.** 전자는 기기 능력이라 세션
    // 내내 안 바뀌지만, 후자는 배포 직후 stale index.html이 옛 chunk 해시를 가리켜 404나는
    // 일시적 상황이다. 둘을 뭉뚱그려 래치하면 한 번 걸린 세션은 끝까지 Safari 오디오가
    // 27.8초 progressive로 되돌아가고(= 이 릴리스가 고친 바로 그 증상) 비디오 모드는 영구
    // 오디오 전용이 된다. `loadShaka()`는 실패 시 재시도가 가능하게 해 두었으므로,
    // 로드 실패는 이번 재생만 폴백하고 다음 재생에서 다시 물어본다.
    dashLoadFailedRef.current = false
    if ((isVideoMode || wantsAudioDash) && !dashFallbackRef.current) {
      const support = await checkDashSupport()
      // 진단에 남긴다 — "Safari인데 왜 느리냐" 신고에서 게이트 미적용인지 청크 404인지 가른다.
      setLastDashSupport(support)
      if (support === 'unsupported') dashFallbackRef.current = true
      else if (support === 'load-failed') {
        dashLoadFailedRef.current = true
        // 청크를 못 받았다. 재시도로는 절대 복구되지 않으므로(ES 모듈 맵이 실패를 문서
        // 단위로 캐시) **리로드 한 번**이 유일한 복구 경로다. 세션당 1회로 묶여 있다.
        //
        // 조건을 좁힌 이유: 리로드는 재생을 끊는다. 사용자가 방금 카드를 눌러 아직 소리를
        // 기다리는 중일 때만(= 새로 여는 재생) 안전하다. `resume`/`skipRecentAdd`가 붙은
        // 내부 재진입(다운로드 완료 전환, 캐시 실패 폴백, 손상 복구, 이어듣기 팝업)은
        // 이미 듣고 있던 흐름이라 끊으면 안 되므로 제외한다.
        if (autoPlay && !options?.resume && !options?.skipRecentAdd && reloadOnceForShakaChunk()) {
          return
        }
      }
    }
    const dashUsable = !dashFallbackRef.current && !dashLoadFailedRef.current
    // 네트워크/동적 import 대기 중 트랙이 바뀌었으면 이 재생 요청은 폐기한다.
    if (currentVideoIdRef.current !== video.id) return

    if (wantsAudioDash && dashUsable && audioRef.current) {
      const audio = audioRef.current
      // "DASH로 간다"는 의도를 **첫 await 이전에** 세운다. 로드 성공 후에 켜면 그 사이
      // (매니페스트 왕복 ~1초)에 끼어드는 MEDIA_DOWNLOADED 재진입이 false를 보고 캐시
      // 경로로 들어가 attach 중인 <audio>에 src를 써 MediaSource를 깬다.
      dashOnAudioRef.current = true
      try {
        const { data } = await api.get<{ manifest: string; duration: number | null; mimeType: string }>(
          `/videos/${video.id}/manifest`,
          { params: freshParams },
        )
        if (currentVideoIdRef.current !== video.id) return
        freshRetryIdRef.current = options?.fresh ? null : { id: video.id, seekTo: options?.seekTo ?? null }
        const dashDuration = normalizeDbDuration(data.duration)
        if (dashDuration != null) {
          hasAuthoritativeDurationRef.current = true
          setDuration(dashDuration)
        }
        setLastPlayback({ id: video.id, type: 'audio', source: 'stream', src: `dash:${video.id}` })
        localPlaybackRef.current = null
        pendingAutoPlayRef.current = autoPlay
        // shaka가 startTime을 처리하므로 element 기반 pending seek은 쓰지 않는다.
        pendingSeekRef.current = null
        await ensureDashPlayer(audio, handleDashError)
        if (currentVideoIdRef.current !== video.id) return
        audio.volume = volume
        await loadDash(data.manifest, data.mimeType, options?.seekTo ?? null)
        if (currentVideoIdRef.current !== video.id) return
        applyPlaybackRate(audio)
        // shaka는 load() resolve 시점에 startTime을 아직 element에 반영하지 않은 경우가 있다.
        const startPos = audio.currentTime > 0 ? audio.currentTime : (options?.seekTo ?? 0)
        positionRef.current = startPos
        setPosition(startPos)
        if (!autoPlay) {
          setIsLoading(false)
          return
        }
        pendingAutoPlayRef.current = false
        try {
          setLastPlayAttempt({ phase: 'dash', el: audio, error: null, primed, pending: true })
          await audio.play()
          setLastPlayAttempt({ phase: 'dash', el: audio, error: null, primed })
        } catch (e) {
          setLastPlayAttempt({ phase: 'dash', el: audio, error: e, primed })
          setIsLoading(false)
        }
        return
      } catch (e) {
        // 새 load가 이전 load를 대체하며 나는 취소는 사용자 에러가 아니다(그 재생은 이미 폐기됨).
        if (isDashAbortError(e)) return
        // 이미 fresh 재시도가 떴다(같은 실패의 shaka error가 먼저 왔다) → 이 시도는 폐기한다.
        if (!options?.fresh && isFreshRetrying()) return
        // 받은 매니페스트로 load()가 실패했다(세그먼트 URL 만료 등) → progressive로 내려가기 전에 `fresh`로 1회 재시도.
        if (currentVideoIdRef.current === video.id && tryFreshRetry()) return
        // 그 외 실패(매니페스트 404/파싱 실패 등)는 **기존 progressive 스트림 경로로 폴백**한다.
        // 느리더라도 소리가 나는 게 낫다. 아래에서 audio.src를 써야 하므로 attach를 반드시 푼다.
        await releaseAudioFromDash()
        if (currentVideoIdRef.current !== video.id) return
      }
    }

    if (isVideoMode && dashUsable) {
      // 비디오 = DASH(shaka). YouTube가 muxed 포맷을 끊어 단일 progressive URL로는 화면이
      // 안 나온다(오디오 폴백만 옴). 백엔드가 절대 BaseURL로 치환한 MPD 전문을 주면
      // blob URL로 만들어 shaka에 로드한다. seek 위치는 load()의 startTime으로 넘긴다.
      const videoEl = reactPlayerRef.current
      if (!videoEl) {
        setError('스트림을 불러올 수 없습니다.')
        setIsLoading(false)
        return
      }
      // 재생 주체가 <video>다 — <audio>에 남아 있던 DASH 의도는 여기서 내린다
      // (ensureDashPlayer가 싱글턴을 <audio>에서 detach하고 <video>에 재부착한다).
      dashOnAudioRef.current = false
      // 비디오 모드 저장분(video-only + audio-only 두 파일)이 있으면 로컬 DASH 매니페스트로 튼다 —
      // 네트워크 없이 같은 shaka 경로로 소리·화면·seek이 모두 된다. 로컬 로드가 실패하면 이번 세션은
      // 스트림으로 돌린다(아래 catch). 파일은 지우지 않는다(재다운로드 루프 방지, 오디오의 force-stream과 같은 정책).
      const localKey = `${video.id}-video`
      const local = isOpfsSupported() && !_forceStreamThisSession.has(localKey)
        ? await buildLocalDashManifest(video.id)
        : null
      if (currentVideoIdRef.current !== video.id) return
      try {
        const data = local
          ? { ...local, mimeType: 'application/dash+xml' }
          : (await api.get<{ manifest: string; duration: number | null; mimeType: string }>(
              `/videos/${video.id}/manifest`,
              { params: freshParams },
            )).data
        // 네트워크 대기 중 트랙이 바뀌었으면(다른 곡 재생/정지) 이 결과는 폐기한다.
        if (currentVideoIdRef.current !== video.id) return
        freshRetryIdRef.current = local || options?.fresh ? null : { id: video.id, seekTo: options?.seekTo ?? null }
        const streamDuration = normalizeDbDuration(data.duration)
        if (streamDuration != null) {
          hasAuthoritativeDurationRef.current = true
          setDuration(streamDuration)
        }
        setLastPlayback({ id: video.id, type: mediaType, source: local ? 'local-dash' : 'stream', src: `dash:${video.id}` })
        localPlaybackRef.current = null
        pendingAutoPlayRef.current = autoPlay
        // shaka가 startTime을 처리하므로 element 기반 pending seek은 쓰지 않는다.
        pendingSeekRef.current = null
        await ensureDashPlayer(videoEl, handleDashError)
        if (currentVideoIdRef.current !== video.id) return
        videoEl.volume = volume
        await loadDash(data.manifest, data.mimeType, options?.seekTo ?? null)
        if (currentVideoIdRef.current !== video.id) return
        applyPlaybackRate(videoEl)
        // shaka는 load() resolve 시점에 startTime을 아직 element에 반영하지 않은 경우가 있다
        // (currentTime=0, readyState=0). 넘긴 seekTo가 있으면 그것을 시작 위치로 본다 —
        // 안 그러면 첫 timeupdate 전까지 진행바가 0으로 튄다.
        const startPos = videoEl.currentTime > 0 ? videoEl.currentTime : (options?.seekTo ?? 0)
        positionRef.current = startPos
        setPosition(startPos)
        // 백그라운드(핸드오프 중 자동다음 등)면 <video> 대신 오디오로 튼다. 아니면 핸드오프용 오디오를 미리 준비한다.
        if (audioHandoff.onVideoLoaded(video.id, startPos, autoPlay)) {
          // 안 내리면 뒤늦은 <video> canplay(onVideoCanPlay)가 백그라운드에서 <video>를 같이 튼다.
          pendingAutoPlayRef.current = false
          setIsLoading(false)
          return
        }
        if (!autoPlay) {
          setIsLoading(false)
          return
        }
        if (pendingAutoPlayRef.current) {
          pendingAutoPlayRef.current = false
          try {
            setLastPlayAttempt({ phase: 'dash', el: videoEl, error: null, primed, pending: true })
            await videoEl.play()
            setLastPlayAttempt({ phase: 'dash', el: videoEl, error: null, primed })
          } catch (e) {
            setLastPlayAttempt({ phase: 'dash', el: videoEl, error: e, primed })
            setIsLoading(false)
          }
        }
      } catch (e) {
        // 새 load가 이전 load를 대체하며 나는 취소는 사용자 에러가 아니다.
        if (isDashAbortError(e)) return
        if (local && currentVideoIdRef.current === video.id) {
          _forceStreamThisSession.add(localKey)
          void playVideoRef.current?.(video, { ...options, autoPlay, skipRecentAdd: true, resume: true })
          return
        }
        // 네트워크 매니페스트로 load()가 실패했다(세그먼트 URL 만료 등) → `fresh`로 1회 재시도.
        // 이미 재시도가 떠 있으면(shaka error가 먼저 왔다) 배너 없이 이 시도만 폐기한다.
        if (!options?.fresh && isFreshRetrying()) return
        if (currentVideoIdRef.current === video.id && tryFreshRetry()) return
        setError('스트림을 불러올 수 없습니다.')
        setIsLoading(false)
      }
      return
    }

    // 오디오 모드. 여기 도달 = 위 캐시 히트 블록의 미스(미저장/미지원/force-stream) → 스트림 직행.
    // 스트림 URL은 Invidious/CDN이 직접 반환하고 <audio>가 그 URL로 바로 재생한다(백엔드 미경유).
    try {
      const { data } = await api.get<{ url: string; bitrate: number; encoding?: string; duration?: number | null; fallback?: boolean }>(
        `/audios/${video.id}/stream`,
        { params: { quality: qualityRef.current, ...freshParams } },
      )
      // 네트워크 대기 중 트랙이 바뀌었으면(다른 곡 재생/정지) 이 결과는 폐기한다.
      if (currentVideoIdRef.current !== video.id) return
      freshRetryIdRef.current = options?.fresh ? null : { id: video.id, seekTo: options?.seekTo ?? null }

      const streamDurationVal = normalizeDbDuration(data.duration)
      if (streamDurationVal != null) {
        hasAuthoritativeDurationRef.current = true
        setDuration(streamDurationVal)
      }
      // 폴백(latest_version)이면 저장 없이 스트리밍만 하고 seek을 연다. 백엔드 플래그가 기본이고,
      // 플래그가 빠진 구버전 응답도 URL로 한 번 더 잡는다.
      const isFallback = data.fallback === true || data.url.includes('/latest_version')
      setIsStreamFallback(isFallback)
      setLastPlayback({ id: video.id, type: 'audio', source: 'stream', src: data.url })
      localPlaybackRef.current = null
      const audio = audioRef.current
      if (!audio) return
      // DASH 폴백으로 여기 왔거나 직전 곡이 DASH였으면 shaka가 이 <audio>를 물고 있다.
      // src를 쓰기 전에 반드시 뗀다(await 뒤라 트랙 교체 재확인 필요).
      await releaseAudioFromDash()
      if (currentVideoIdRef.current !== video.id) return
      audio.src = data.url
      audio.volume = volume
      applyPlaybackRate(audio)
      pendingAutoPlayRef.current = autoPlay
      // 스트림도 seek이 열려 있으므로 타입과 무관하게 요청 위치(이어듣기 등)를 복원한다.
      if (options?.seekTo != null) pendingSeekRef.current = options.seekTo
      if (!autoPlay) {
        audio.load()
        setIsLoading(false)
        return
      }
      try {
        // Android Chrome/iOS WebKit 모두 동적 src 교체 후 명시적 load가 없으면
        // play promise가 pending인 채 백그라운드 복귀 때까지 멈추는 사례가 있다.
        audio.load()
        setLastPlayAttempt({ phase: 'stream', el: audio, error: null, primed, pending: true })
        await audio.play()
        setLastPlayAttempt({ phase: 'stream', el: audio, error: null, primed })
      } catch (e) {
        setLastPlayAttempt({ phase: 'stream', el: audio, error: e, primed })
        setIsLoading(false)
      }
    } catch {
      setError('스트림을 불러올 수 없습니다.')
      setIsLoading(false)
    }
  }, [audioHandoff, cancelAutoNext, volume, applyPlaybackRate, armCacheWatchdog, clearCacheWatchdog, handleDashError, isVideoPlayback, isFreshRetrying, releaseAudioFromDash, tryFreshRetry])

  useEffect(() => {
    playVideoRef.current = playVideo
  }, [playVideo])

  useEffect(() => {
    const handleMediaDownloaded = (event: Event) => {
      const detail = (event as CustomEvent<MediaDownloadedDetail>).detail
      const activeVideo = currentVideoDataRef.current
      if (!detail || !activeVideo) return
      // 백그라운드 오디오 핸드오프 중엔 재생을 갈아끼우지 않는다(복귀 시 <video>로 돌아간다).
      if (audioHandoffActiveRef.current) return
      const corrupt = pendingCorruptReplayRef.current
      const isCorruptReplay = !!corrupt && corrupt.id === detail.id && corrupt.type === detail.type
      // SERMON 자동 이어재생 외에, 손상→재다운로드 복구 시에도(찬송 포함) 재생을 재개한다.
      if (activeVideo.type !== 'SERMON' && !isCorruptReplay) return
      if (activeVideo.id !== detail.id) return

      const activeMediaType = isVideoPlayback() ? 'video' : 'audio'
      if (detail.type !== activeMediaType) return

      // 이미 DASH로 재생 중이면 로컬 파일로 갈아타지 않는다.
      // 이 경로는 원래 "progressive 스트림은 seek이 안 되고 느리니, 다운로드가 끝나면
      // 저장 파일로 바꿔 끊김 없이 이어듣게 한다"였다. DASH는 그 두 문제가 이미 없다
      // (즉시 시작 + seek 가능). 반대로 갈아타려면 shaka를 내리고 <audio src>를 새로 물려야
      // 해서 그 순간 소리가 끊기고 위치가 흔들린다 — 얻는 것 없이 잃기만 한다.
      // 다운로드는 3초쯤에 끝나므로 이 재진입은 **재생 도중 한복판에서** 발생한다
      // (비디오도 같은 상황이라 바로 아래에서 같은 이유로 건너뛴다).
      // 파일은 저장돼 있으니 손해는 없다 — 다음 재생부터 캐시 경로(131ms)로 들어간다.
      // 손상 복구 재생(isCorruptReplay)은 저장 파일 재생에서만 발생하므로 여기 걸리지 않지만,
      // 만약 걸린다면 재생을 살리는 쪽이 맞으니 예외로 통과시킨다.
      if (dashOnAudioRef.current && !isCorruptReplay) return
      // 비디오도 같다: 다운로드 중에도 재생은 DASH 스트림(<video>)이었다. 다음 재생부터 로컬 DASH로 들어간다.
      if (detail.type === 'video' && !isCorruptReplay) return

      if (isCorruptReplay) pendingCorruptReplayRef.current = null
      void playVideo(activeVideo, {
        autoPlay: isCorruptReplay ? true : isPlayingRef.current,
        skipRecentAdd: true,
        seekTo: positionRef.current,
        resume: true,
      })
    }

    window.addEventListener(MEDIA_DOWNLOADED_EVENT, handleMediaDownloaded)
    return () => window.removeEventListener(MEDIA_DOWNLOADED_EVENT, handleMediaDownloaded)
  }, [playVideo])

  const stop = useCallback(() => {
    // 핸드오프 오디오를 멈추고 플래그를 내린다 → 아래 분기가 <video>(shaka)를 정리한다.
    audioHandoff.reset()
    cancelAutoNext()
    clearCacheWatchdog()
    pendingCorruptReplayRef.current = null
    corruptHandlingRef.current = false
    pendingAutoPlayRef.current = false
    setIsStreamFallback(false)
    // 정지했으니 "DASH로 간다"는 의도도 내린다. attach 여부와 무관하게 무조건 내려야
    // isSecret/모드전환과 불변식이 같아진다(매니페스트 fetch 도중 stop이 오면 아직 attach
    // 전이라, attach된 경우에만 내리면 플래그가 true로 남는다).
    dashOnAudioRef.current = false
    if (isVideoPlayback()) {
      // shaka가 <video>의 src(MediaSource)를 소유하므로 src를 직접 비우면 안 된다.
      reactPlayerRef.current?.pause()
      void unloadDash()
    } else {
      const audio = audioRef.current
      if (audio) {
        audio.pause()
        // DASH 오디오도 같은 이유로 src를 비우면 안 된다. 다음 재생이 저장 파일일 수 있으니
        // attach를 유지하는 unload가 아니라 detach까지 하는 destroy로 완전히 놓아준다.
        if (isDashAttached(audio)) void destroyDash()
        else audio.src = ''
      }
    }
    localPlaybackRef.current = null
    localFallbackInProgressRef.current = false
    setCurrentVideo(null)
    currentVideoDataRef.current = null
    clearMediaSessionMetadata()
    currentVideoIdRef.current = null
    hasAuthoritativeDurationRef.current = false
    setIsPlaying(false)
    setIsLoading(false)
    setIsEnded(false)
    positionRef.current = 0
    setPosition(0)
    setDuration(0)
    setError(null)
  }, [audioHandoff, cancelAutoNext, clearCacheWatchdog, isVideoPlayback])

  const pause = useCallback(() => {
    pendingAutoPlayRef.current = false
    cancelAutoNext()
    audioRef.current?.pause()
    reactPlayerRef.current?.pause()
  }, [cancelAutoNext])

  const togglePlay = useCallback(() => {
    if (isVideoPlayback()) {
      const video = reactPlayerRef.current
      if (!video) return
      if (video.paused || video.ended) video.play().catch(() => {})
      else video.pause()
    } else {
      const audio = audioRef.current
      if (!audio) return
      if (audio.paused) audio.play()
      else audio.pause()
    }
  }, [isVideoPlayback])

  const seek = useCallback((seconds: number) => {
    const video = reactPlayerRef.current
    if (isVideoPlayback() && video) {
      applySeek(video, seconds)
      if (video.paused && isPlayingRef.current) {
        video.play().catch(() => {})
      }
    } else {
      const audio = audioRef.current
      if (!audio) return
      applySeek(audio, seconds)
    }
  }, [applySeek, isVideoPlayback])

  const seekBy = useCallback((delta: number) => {
    const video = reactPlayerRef.current
    if (isVideoPlayback() && video) {
      applySeek(video, positionRef.current + delta)
      if (video.paused && isPlayingRef.current) {
        video.play().catch(() => {})
      }
    } else {
      const audio = audioRef.current
      if (!audio) return
      applySeek(audio, audio.currentTime + delta)
    }
  }, [applySeek, isVideoPlayback])

  const seekFraction = useCallback((fraction: number) => {
    const media = isVideoPlayback() ? reactPlayerRef.current : audioRef.current
    if (!media) return
    const knownDuration = getKnownDuration(media.duration)
    if (!knownDuration) return
    seek(fraction * knownDuration)
  }, [seek, getKnownDuration, isVideoPlayback])

  const handleSetVolume = useCallback((v: number) => {
    if (audioRef.current) audioRef.current.volume = v
    if (reactPlayerRef.current) reactPlayerRef.current.volume = v
    setVolume(v)
  }, [])

  // 잠금화면/알림센터 미디어 컨트롤(OS Media Session) 핸들러 등록.
  // 이게 없으면 iOS/Android 잠금화면의 ▶️⏸️⏪⏩ 버튼이 no-op이라, 백그라운드에서
  // 재생이 멈췄을 때(예: iOS가 백그라운드 pause 발화) 잠금화면에서 다시 재생할 방법이 없다.
  // 핸들러를 등록해두면 OS가 미디어 세션을 더 오래 유지하고, 사용자가 잠금화면에서
  // 재생/일시정지/구간이동을 직접 제어할 수 있다.
  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    const ms = navigator.mediaSession
    const set = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try { ms.setActionHandler(action, handler) } catch { /* 미지원 액션 무시 */ }
    }
    const currentMedia = () => (isVideoPlayback() ? reactPlayerRef.current : audioRef.current)
    set('play', () => {
      currentMedia()?.play().catch(() => {})
    })
    set('pause', () => { currentMedia()?.pause() })
    set('seekbackward', (d) => seekBy(-(d.seekOffset || 15)))
    set('seekforward', (d) => seekBy(d.seekOffset || 15))
    set('seekto', (d) => { if (typeof d.seekTime === 'number') seek(d.seekTime) })
    return () => {
      ;(['play', 'pause', 'seekbackward', 'seekforward', 'seekto'] as MediaSessionAction[])
        .forEach((a) => set(a, null))
    }
  }, [seek, seekBy, isVideoPlayback])

  const onVideoPlay = useCallback(() => {
    setIsPlaying(true)
    setIsLoading(false)
  }, [])

  const onVideoPause = useCallback(() => {
    setIsPlaying(false)
  }, [])

  const onVideoWaiting = useCallback(() => setIsLoading(true), [])

  const onVideoCanPlay = useCallback(() => {
    setIsLoading(false)
    const video = reactPlayerRef.current
    if (video) {
      video.volume = volume
      applyPlaybackRate(video)
      applyPendingSeek(video)
    }
    if (pendingAutoPlayRef.current) {
      pendingAutoPlayRef.current = false
      video?.play().catch((e) => {
        setIsLoading(false)
        // 자동재생 차단(NotAllowedError)은 손상이 아니므로 watchdog 해제(오삭제 방지).
        if ((e as DOMException)?.name === 'NotAllowedError' && localPlaybackRef.current) clearCacheWatchdog()
      })
    }
  }, [applyPendingSeek, volume, applyPlaybackRate, clearCacheWatchdog])

  const onVideoTimeUpdate = useCallback((e: SyntheticEvent<HTMLVideoElement>) => {
    syncPosition(e.currentTarget)
  }, [syncPosition])

  const onVideoLoadedMetadata = useCallback((e: SyntheticEvent<HTMLVideoElement>) => {
    updateActualDuration(e.currentTarget.duration)
    applyPendingSeek(e.currentTarget)
  }, [applyPendingSeek, updateActualDuration])

  const onVideoDurationChange = useCallback((e: SyntheticEvent<HTMLVideoElement>) => {
    updateActualDuration(e.currentTarget.duration)
    applyPendingSeek(e.currentTarget)
  }, [applyPendingSeek, updateActualDuration])

  const onVideoEnded = useCallback(() => {
    setIsPlaying(false)
    setIsEnded(true)
    const v = currentVideoDataRef.current
    if (v?.type === 'SERMON') clearSermonResume(v.id)
  }, [])

  // 비디오 저장분도 shaka(로컬 DASH)로 재생하고 DASH 브랜치가 localPlaybackRef를 명시적으로
  // null로 둔다. 그래서 여기엔 <audio> 쪽 같은 로컬 파일 폴백/삭제 분기가 없다 — 로컬 DASH 실패는
  // load() catch(스트림 재시도)와 handleDashError가 맡는다.
  const onVideoError = useCallback(() => {
    if (cacheWatchdogRef.current) { clearTimeout(cacheWatchdogRef.current); cacheWatchdogRef.current = null }
    if (corruptHandlingRef.current) { setIsLoading(false); return }
    const video = reactPlayerRef.current
    // <audio> 핸들러와 대칭인 가드: 붙어 있는 미디어가 없을 때 나는 error는 재생 실패가 아니라
    // 정리 과정(shaka unload/destroy, 모드 전환)의 부산물이다. 사용자 배너로 올리면
    // 정지/트랙전환마다 "재생 오류"가 뜬다.
    //
    // 판정 기준은 `src` 속성이 아니라 **`currentSrc`**다. shaka 5.x는 MediaSource를 `src`
    // 속성이 아니라 `<source>` 자식으로 붙이므로, 정상 재생 중에도 `getAttribute('src')`는
    // null이다(실측: 1280x720 재생 중 attr=null, currentSrc='blob:...'). 속성으로 걸렀다면
    // 진짜 재생 오류까지 전부 삼켜 회색 화면만 남았을 것이다.
    // `currentSrc`는 재생 중 blob URL, 정리 후(emptied) 빈 문자열이라 둘을 정확히 가른다.
    if (video && !video.currentSrc) return
    setLastPlaybackError({
      code: video?.error?.code ?? null,
      networkState: video?.networkState ?? null,
      readyState: video?.readyState ?? null,
      src: video?.src || null,
      preservedFile: true,
    })
    setError('비디오 재생 오류가 발생했습니다.')
    setIsLoading(false)
  }, [])

  const restartCurrentMedia = useCallback(() => {
    const video = reactPlayerRef.current
    if (isVideoPlayback() && video) {
      applySeek(video, 0)
      video.play().catch(() => {})
      return
    }
    const audio = audioRef.current
    if (!audio) return
    applySeek(audio, 0)
    audio.play().catch(() => {})
  }, [applySeek, isVideoPlayback])

  const playQueuedVideo = useCallback(async (targetId: string, targetIndex: number) => {
    // 같은 곡이면 백엔드 요청 없이 처음부터 재생
    if (targetId === currentVideoIdRef.current) {
      setIsEnded(false)
      positionRef.current = 0
      pendingSeekRef.current = null
      setPosition(0)
      setQueue(queueIds, targetIndex)
      restartCurrentMedia()
      return
    }
    try {
      // 1) 동기 reset 먼저 (isEnded=false를 보장)
      setIsEnded(false)
      positionRef.current = 0
      pendingSeekRef.current = null
      setPosition(0)
      setIsLoading(true)

      // 2) async 작업
      const targetMeta = useQueueStore.getState().videos[targetIndex]
      const { data } = await api.get<VideoDetail>(`/videos/${targetId}`)

      // 비공개 영상은 자동재생 스킵 (무한루프 방지: 그냥 멈춤)
      if (data.isSecret || isLiveVideo(targetMeta?.isLive ?? data.isLive)) {
        setIsLoading(false)
        setIsEnded(false)
        return
      }

      const dbDuration = normalizeDbDuration(data.duration)
      hasAuthoritativeDurationRef.current = dbDuration != null
      setDuration(dbDuration ?? 0)

      // 3) setQueue 및 playVideo (이미 isEnded=false가 committed)
      setQueue(queueIds, targetIndex)
      await playVideo({
        id: data.id,
        youtubeId: targetMeta?.youtubeId ?? data.youtubeId ?? null,
        title: data.title,
        thumbnail: data.thumbnail,
        tag: data.tag,
        type: targetMeta?.type ?? data.type ?? null,
        hymnTitle: targetMeta?.hymnTitle ?? data.lyric?.hymnTitle ?? data.hymnTitle,
        duration: data.duration ?? targetMeta?.duration ?? null,
        chapter: data.chapter ?? targetMeta?.chapter ?? null,
        playerPath: targetMeta?.playerPath ?? data.playerPath ?? undefined,
        isLive: targetMeta?.isLive ?? data.isLive ?? null,
        categoryId: targetMeta?.categoryId ?? undefined,
        categoryTitle: targetMeta?.categoryTitle ?? undefined,
      }, { autoPlay: true })
    } catch {
      setError('다음 곡을 불러올 수 없습니다.')
    }
  }, [playVideo, queueIds, restartCurrentMedia, setQueue])

  useEffect(() => {
    if (!isEnded) {
      cancelAutoNext()
      return
    }
    if (autoNextDelay === 'off' || playMode === 'single') return

    let targetId: string | null = null
    let targetIndex = -1
    if (playMode === 'loop') {
      targetId = currentVideo?.id ?? null
      targetIndex = queueIndex
    } else if (queueIds.length) {
      const currentIndex = queueIndex >= 0 ? queueIndex : queueIds.indexOf(currentVideo?.id ?? '')
      const nextIndex = currentIndex + 1
      if (nextIndex < queueIds.length) {
        targetIndex = nextIndex
        targetId = queueIds[nextIndex]
      } else if (playMode === 'repeat') {
        targetIndex = 0
        targetId = queueIds[0]
      }
    }
    if (!targetId) return

    const advance = () => {
      cancelAutoNext()
      if (playMode === 'loop') {
        restartCurrentMedia()
      } else {
        void playQueuedVideo(targetId, targetIndex)
      }
    }

    if (autoNextDelay === 'immediate') {
      advance()
      return
    }

    const delayMs = autoNextDelay === '3s' ? 3000 : 5000
    const steps = 100
    const intervalMs = delayMs / steps
    let step = 0
    setAutoNextProgress(0)
    autoNextTimerRef.current = setInterval(() => {
      step += 1
      setAutoNextProgress(step / steps)
      if (step >= steps) advance()
    }, intervalMs)

    return cancelAutoNext
  }, [
    autoNextDelay,
    cancelAutoNext,
    currentVideo?.id,
    isEnded,
    playMode,
    playQueuedVideo,
    queueIds,
    queueIndex,
    restartCurrentMedia,
  ])

  // position은 의도적으로 deps/객체에서 제외한다 — position만 바뀌는 렌더에서 value가 재사용돼야
  // AudioCtx 소비자(13개 컴포넌트)가 초당 수회 리렌더되지 않는다. position은 별도 PositionCtx로 공급.
  const value = useMemo<AudioContextValue>(() => ({
    currentVideo, isPlaying, isLoading, isEnded, duration: effectiveDuration, autoNextProgress, error, volume,
    isStreamFallback, isVideoPlayback, reactPlayerRef, videoSlotRef,
    playVideo, stop, togglePlay, pause, seek, seekBy, seekFraction, cancelAutoNext, setVolume: handleSetVolume,
    onVideoPlay, onVideoPause, onVideoWaiting, onVideoCanPlay,
    onVideoTimeUpdate, onVideoLoadedMetadata, onVideoDurationChange, onVideoEnded, onVideoError,
  }), [
    currentVideo, isPlaying, isLoading, isEnded, effectiveDuration, autoNextProgress, error, volume,
    isStreamFallback, isVideoPlayback, reactPlayerRef, videoSlotRef,
    playVideo, stop, togglePlay, pause, seek, seekBy, seekFraction, cancelAutoNext, handleSetVolume,
    onVideoPlay, onVideoPause, onVideoWaiting, onVideoCanPlay,
    onVideoTimeUpdate, onVideoLoadedMetadata, onVideoDurationChange, onVideoEnded, onVideoError,
  ])

  return (
    <AudioCtx.Provider value={value}>
      <PositionCtx.Provider value={position}>
        {/* 모바일 브라우저는 DOM에 붙지 않은 new Audio()의 초기 네트워크 로드/자동재생을
            보류할 수 있다. 비디오와 동일하게 실제 DOM 미디어 엘리먼트를 계속 유지한다. */}
        <audio
          ref={audioRef}
          preload="metadata"
          aria-hidden="true"
          tabIndex={-1}
          style={{
            position: 'fixed',
            left: -9999,
            top: 0,
            width: 1,
            height: 1,
            pointerEvents: 'none',
          }}
        />
        {children}
      </PositionCtx.Provider>
    </AudioCtx.Provider>
  )
}

export function useAudio() {
  const ctx = useContext(AudioCtx)
  if (!ctx) throw new Error('useAudio must be used within AudioProvider')
  return ctx
}

export function usePosition() {
  return useContext(PositionCtx)
}
