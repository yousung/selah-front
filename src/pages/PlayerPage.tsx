import React, { useEffect, useCallback, useState, useMemo, useRef } from 'react'
import { useParams, useNavigate, useSearchParams, useLocation } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { clearSelahMenu } from '@/lib/selahMenu'
import { useAudio, usePosition } from '@/contexts/AudioContext'
import { usePlaylistStore } from '@/store/playlistStore'
import PlaylistBottomSheet from '@/components/PlaylistBottomSheet'
import ShareSheet from '@/components/ShareSheet'
import { useSettingsStore } from '@/store/settingsStore'
import type { PlayMode } from '@/store/settingsStore'
import { useRecentStore } from '@/store/recentStore'
import { useQueueStore } from '@/store/queueStore'
import TagBadge from '@/components/TagBadge'
import Thumb from '@/components/Thumb'
import LiveThumb from '@/components/LiveThumb'
import SecretThumbPlaceholder from '@/components/SecretThumbPlaceholder'
import { getSermonResume, clearSermonResume, type SermonResumeData } from '@/lib/sermonResume'
import { downloadMedia, downloadVideoWithAudio, isMediaCached, isOfflineMediaSupported, isStaleMediaUrlError, cancelDownload, MEDIA_CORRUPT_EVENT } from '@/lib/mediaStore'
import type { VideoDownloadInfo } from '@/lib/mediaStore'
import type { MediaCorruptDetail } from '@/lib/mediaStore'
import { useCachedMediaStore } from '@/store/cachedMediaStore'
import { fs } from '@/lib/fontScale'
import { shareSongToKakao, shareSermonToKakao, shareYoutubeToKakao, isShareableYoutubeId } from '@/lib/kakaoShare'
import { isPlayableInQueue, openLiveVideo } from '@/lib/liveVideo'
import { loadYouTubeIframeApi, type YTPlayer } from '@/lib/youtubeIframeApi'

interface Video {
  id: string
  youtubeId?: string | null
  title: string
  thumbnail: string | null
  tag: string | null
  type?: string | null
  duration?: number | null
  chapter?: number | null
  hymnTitle?: string | null
  playlist?: { id: string; title: string }
  lyric?: Lyric | null
  description?: string | null
  isSecret?: boolean | null
  isTemp?: boolean | string | null
  isLive?: boolean | string | null
}

interface Lyric {
  chapter?: number | null
  reference?: string | null
  hymnTitle?: string | null
  verseCount?: number | null
  verse1?: string | null
  verse2?: string | null
  verse3?: string | null
  verse4?: string | null
  verse5?: string | null
  verse6?: string | null
  verse7?: string | null
  verse8?: string | null
  verse9?: string | null
  verse10?: string | null
  verse11?: string | null
  verse12?: string | null
}

type DownloadStatus = 'idle' | 'downloading' | 'done'
const MAX_DOWNLOAD_RETRIES = 5

function isTempVideo(isTemp?: boolean | string | null) {
  return isTemp === true || isTemp === 'true'
}

function isLiveVideo(isLive?: boolean | string | null) {
  return isLive === true || isLive === 'true'
}

function TempArtworkPlaceholder() {
  return (
    <div
      className="w-full h-full flex items-center justify-center"
      style={{
        background: 'linear-gradient(135deg, var(--surface-2) 0%, rgba(61,107,68,0.22) 52%, rgba(201,168,76,0.24) 100%)',
      }}
    >
      <span className="text-xl font-bold select-none" style={{ color: 'var(--primary-800)', letterSpacing: '0.08em' }}>
        임시
      </span>
    </div>
  )
}

function fmtTime(s: number) {
  if (!isFinite(s) || s < 0) return '0:00'
  const total = Math.floor(s)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const sec = total % 60
  if (h > 0) {
    return `${h}:${m.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`
  }
  return `${m}:${sec.toString().padStart(2, '0')}`
}


const AdjacentNavCard = React.memo(({ video, label, align, onNav }: { video: AdjacentVideo; label: string; align: 'left' | 'right'; onNav: (target: AdjacentVideo) => void }) => (
  <button
    onClick={() => onNav(video)}
    className="flex items-center gap-2.5 active:opacity-70 transition-opacity"
    style={{ textAlign: align }}
  >
    {align === 'right' && (
      <div className="flex-1 min-w-0">
        <p className="text-[10px] mb-0.5" style={{ color: 'var(--ink-3)' }}>{label}</p>
        <p className="text-xs font-medium line-clamp-2" style={{ color: 'var(--ink-1)' }}>{video.title}</p>
      </div>
    )}
    <div className="relative flex-shrink-0 rounded-[6px] overflow-hidden" style={{ width: 72, aspectRatio: '16/9', background: 'var(--surface-2)' }}>
      <Thumb
        src={video.thumbnail}
        className="w-full h-full object-cover"
        fallback={<div className="w-full h-full flex items-center justify-center text-lg">🎵</div>}
      />
    </div>
    {align === 'left' && (
      <div className="flex-1 min-w-0 text-left">
        <p className="text-[10px] mb-0.5" style={{ color: 'var(--ink-3)' }}>{label}</p>
        <p className="text-xs font-medium line-clamp-2" style={{ color: 'var(--ink-1)' }}>{video.title}</p>
      </div>
    )}
  </button>
))

function AdjacentNav({
  adjacent, hasCtx, onNav,
}: {
  adjacent: Adjacent | undefined
  hasCtx: boolean
  onNav: (target: AdjacentVideo) => void
}) {
  if (!hasCtx || (!adjacent?.prev && !adjacent?.next)) return null

  return (
    <section className="mt-6 pt-5 flex flex-col gap-2" style={{ borderTop: '1px solid var(--divider)' }}>
      {adjacent?.prev && <AdjacentNavCard video={adjacent.prev} label="← 이전곡" align="left" onNav={onNav} />}
      {adjacent?.next && <AdjacentNavCard video={adjacent.next} label="다음곡 →" align="right" onNav={onNav} />}
    </section>
  )
}

function LyricsSection({ lyric, isInTab = false }: { lyric?: Lyric | null; isInTab?: boolean }) {
  if (!lyric) return null
  const verses = [
    lyric.verse1, lyric.verse2, lyric.verse3, lyric.verse4,
    lyric.verse5, lyric.verse6, lyric.verse7, lyric.verse8,
    lyric.verse9, lyric.verse10, lyric.verse11, lyric.verse12,
  ].filter(Boolean) as string[]
  if (verses.length === 0) return null

  return (
    <div className={!isInTab ? "mt-8 pt-5" : ""} style={!isInTab ? { borderTop: '1px solid var(--divider)' } : {}}>
      {lyric.hymnTitle && (
        <p className="text-sm font-semibold mb-4 text-center" style={{ color: 'var(--ink-1)' }}>{lyric.hymnTitle}</p>
      )}
      {lyric.reference && (
        <p className="text-xs mb-4 text-center" style={{ color: 'var(--ink-2)' }}>{lyric.reference}</p>
      )}
      <div className="space-y-5">
        {verses.map((v, i) => (
          <div key={i}>
            <p className="text-[11px] font-semibold mb-1 text-center" style={{ color: 'var(--ink-3)' }}>{i + 1}절</p>
            <p className="text-sm leading-[1.9] whitespace-pre-line text-center" style={{ color: 'var(--ink-1)' }}>{v}</p>
          </div>
        ))}
      </div>
    </div>
  )
}

function DescriptionSection({ description }: { description?: string | null }) {
  if (!description || description.trim().length === 0) {
    return (
      <div className="mx-auto" style={{ maxWidth: '640px' }}>
        <p className="text-sm leading-[1.9] text-center" style={{ color: 'var(--ink-3)' }}>준비중입니다.</p>
      </div>
    )
  }

  return (
    <div className="mx-auto" style={{ maxWidth: '640px' }}>
      <p className="text-sm leading-[1.9] whitespace-pre-line" style={{ color: 'var(--ink-1)' }}>{description}</p>
    </div>
  )
}

function LyricsDescriptionTabs({ lyric, description, heading = '해설' }: { lyric?: Lyric | null; description?: string | null; heading?: string }) {
  const hasLyrics = lyric && [
    lyric.verse1, lyric.verse2, lyric.verse3, lyric.verse4,
    lyric.verse5, lyric.verse6, lyric.verse7, lyric.verse8,
    lyric.verse9, lyric.verse10, lyric.verse11, lyric.verse12,
  ].some(Boolean)

  const hasDescription = true

  // If neither, render nothing
  if (!hasLyrics && !hasDescription) return null

  // If only lyrics, render just lyrics without tab bar
  if (hasLyrics && !hasDescription) {
    return (
      <LyricsSection lyric={lyric} isInTab={false} />
    )
  }

  // If only description, render just description without tab bar
  if (!hasLyrics && hasDescription) {
    return (
      <section className="mt-8 pt-5" style={{ borderTop: '1px solid var(--divider)' }}>
        <div className="mx-auto" style={{ maxWidth: '640px' }}>
          <p className="text-sm font-semibold mb-4 text-center" style={{ color: 'var(--ink-1)' }}>{heading}</p>
          <DescriptionSection description={description} />
        </div>
      </section>
    )
  }

  // Both exist: render tab bar + content
  const [activeTab, setActiveTab] = React.useState<'lyrics' | 'description'>('lyrics')

  return (
    <section className="mt-8 pt-5" style={{ borderTop: '1px solid var(--divider)' }}>
      {/* Tab bar */}
      <div
        role="tablist"
        className="flex items-center justify-center gap-8 mb-6"
        style={{ borderBottom: '1px solid var(--divider)', paddingBottom: 12 }}
      >
        <button
          role="tab"
          aria-selected={activeTab === 'lyrics'}
          onClick={() => setActiveTab('lyrics')}
          className="text-sm font-medium transition-colors"
          style={{
            color: activeTab === 'lyrics' ? 'var(--ink-0)' : 'var(--ink-2)',
            borderBottom: activeTab === 'lyrics' ? '2px solid var(--primary-700)' : 'none',
            paddingBottom: 12,
            cursor: 'pointer',
          }}
        >
          가사
        </button>
        <button
          role="tab"
          aria-selected={activeTab === 'description'}
          onClick={() => setActiveTab('description')}
          className="text-sm font-medium transition-colors"
          style={{
            color: activeTab === 'description' ? 'var(--ink-0)' : 'var(--ink-2)',
            borderBottom: activeTab === 'description' ? '2px solid var(--primary-700)' : 'none',
            paddingBottom: 12,
            cursor: 'pointer',
          }}
        >
          해설
        </button>
      </div>

      {/* Content */}
      {activeTab === 'lyrics' && (
        <div role="tabpanel" aria-labelledby="tab-lyrics" className="pt-5">
          <LyricsSection lyric={lyric} isInTab={true} />
        </div>
      )}
      {activeTab === 'description' && (
        <div role="tabpanel" aria-labelledby="tab-description" className="pt-5">
          <div className="mx-auto" style={{ maxWidth: '640px' }}>
            <DescriptionSection description={description} />
          </div>
        </div>
      )}
    </section>
  )
}

interface AdjacentVideo {
  id: string
  youtubeId?: string | null
  title: string
  thumbnail: string | null
  tag: string | null
  chapter: number
  hymnTitle?: string | null
  duration?: number | null
  isSecret?: boolean | null
  isLive?: boolean | string | null
}

interface Adjacent {
  prev: AdjacentVideo | null
  next: AdjacentVideo | null
  first?: AdjacentVideo | null
}

// 기본 플레이어가 YouTube여도 이 곡은 iframe을 자동으로 열지 않는다(사용자가 셀라로 전환했거나 '한 곡' 종료로 닫힘).
// 미니 플레이어로 다시 들어와도(재마운트) 유지되도록 모듈 변수로 둔다.
let ytDismissedId: string | null = null

function PlayModeIcon({ mode }: { mode: PlayMode }) {
  if (mode === 'single') {
    return (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
        <path d="M5 12h12"/><polyline points="13 8 17 12 13 16"/><line x1="20" y1="8" x2="20" y2="16"/>
      </svg>
    )
  }
  if (mode === 'playlist') {
    return (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
        <line x1="3" y1="6" x2="14" y2="6"/><line x1="3" y1="12" x2="14" y2="12"/><line x1="3" y1="18" x2="9" y2="18"/>
        <polyline points="14 15 18 18 14 21"/>
      </svg>
    )
  }
  if (mode === 'loop') {
    // 한곡 반복: repeat 아이콘 + 중앙 "1"
    return (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
        <polyline points="17 1 21 5 17 9"/>
        <path d="M3 11V9a4 4 0 0 1 4-4h14"/>
        <polyline points="7 23 3 19 7 15"/>
        <path d="M21 13v2a4 4 0 0 1-4 4H3"/>
        <text x="12" y="14" textAnchor="middle" fontSize="7" fontWeight="bold" stroke="none" fill="currentColor">1</text>
      </svg>
    )
  }
  // repeat all
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <polyline points="17 1 21 5 17 9"/>
      <path d="M3 11V9a4 4 0 0 1 4-4h14"/>
      <polyline points="7 23 3 19 7 15"/>
      <path d="M21 13v2a4 4 0 0 1-4 4H3"/>
    </svg>
  )
}

function extractChapter(title: string): number {
  const m = /시편찬송\s*(\d+)장/.exec(title)
  return m ? parseInt(m[1]) : 0
}

export default function PlayerPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const location = useLocation()
  // /reading/player 는 설교와 같은 장문 오디오 동작(이어듣기·배속·seek 제한)을 쓰되 경로·큐 복원 출처만 독서(책)로 분리한다.
  const isReadingPlayer = location.pathname.startsWith('/reading/player/')
  const playerBase = isReadingPlayer ? '/reading/player' : location.pathname.startsWith('/sermon/player/') ? '/sermon/player' : '/player'
  const isSermonPlayer = playerBase !== '/player'
  const handleBack = () => {
    clearSelahMenu()
    // 히스토리에 돌아갈 곳이 있으면 이전 페이지로(카테고리 등), 없으면(직접 진입/공유링크) 소속 목록(설교/찬송)으로.
    const canGoBack = (window.history.state?.idx ?? 0) > 0
    if (canGoBack) navigate(-1)
    else navigate(isReadingPlayer ? '/reading' : isSermonPlayer ? '/sermon' : '/hymn')
  }
  const [searchParams] = useSearchParams()
  const isInAnyPlaylist = usePlaylistStore((s) => s.isInAnyPlaylist)
  const [playlistSheetOpen, setPlaylistSheetOpen] = useState(false)
  const [shareSheetOpen, setShareSheetOpen] = useState(false)
  const autoPlayOnDetail = useSettingsStore((s) => s.autoPlayOnDetail)
  const playMode = useSettingsStore((s) => s.playMode)
  const ytAutoNextDelay = useSettingsStore((s) => s.autoNextDelay)
  const defaultPlayer = useSettingsStore((s) => s.defaultPlayer)
  const setPlayMode = useSettingsStore((s) => s.setPlayMode)
  const mediaMode = useSettingsStore((s) => s.mediaMode)
  const offlineStorageMode = useSettingsStore((s) => s.offlineStorageMode)
  const videoDownloadQuality = useSettingsStore((s) => s.videoDownloadQuality)
  const mediaType = mediaMode === 'video' ? 'video' : 'audio'
  const mediaCacheKey = id ? `${id}-${mediaType}` : null
  const isCachedInStore = useCachedMediaStore((s) => !!mediaCacheKey && s.cachedIds.has(mediaCacheKey))
  const {
    currentVideo, isPlaying, isLoading, duration, autoNextProgress, error, isStreamFallback,
    playVideo, stop, togglePlay, seekBy, seekFraction, cancelAutoNext, videoSlotRef,
  } = useAudio()
  const [ytEmbedId, setYtEmbedId] = useState<string | null>(null)
  // 같은 곡을 셀라↔YouTube로 전환할 때 이어 재생할 위치(초). 1초 미만·끝 2초 이내면 처음부터(0).
  const [ytStartSec, setYtStartSec] = useState(0)
  const position = usePosition()
  const [dragValue, setDragValue] = useState<number | null>(null)
  const [dlState, setDlState] = useState<{ key: string | null; status: DownloadStatus }>({ key: null, status: 'idle' })
  const [dlProgress, setDlProgress] = useState(0)
  // 저장 파일 손상 감지 시 표시할 cacheKey(메시지 + 재다운로드 진행 중). null이면 숨김.
  const [corruptKey, setCorruptKey] = useState<string | null>(null)
  const downloadingRef = useRef(false)
  const dlStatus = dlState.key === mediaCacheKey ? dlState.status : 'idle'
  const isDownloaded = isCachedInStore || dlStatus === 'done'
  // 폴백 스트림(latest_version)은 다운로드 엔드포인트가 503이라 수동 다운로드 버튼을 숨긴다.
  const streamOnly = isStreamFallback && !!id && currentVideo?.id === id
  // 비디오 모드도 저장한다: 영상(video-only) + 소리(audio-only) 두 파일 → 재생은 로컬 DASH.
  const offlineMediaOk = isOfflineMediaSupported()
  const isDraggingRef = useRef(false)
  const dragValueRef = useRef<number | null>(null)
  const hasPlayedRef = useRef(false)
  // 특정 설교 직접 진입 시 "이어서/처음부터" 팝업 상태. pending이 true면 자동재생을 보류한다.
  const [sermonResumeChoice, setSermonResumeChoice] = useState<SermonResumeData | null>(null)
  const sermonResumePendingRef = useRef(false)

  useEffect(() => {
    setDragValue(null)
    hasPlayedRef.current = false
    // 다른 설교로 이동 시 이전 팝업/보류 상태를 초기화(스테일 방지).
    sermonResumePendingRef.current = false
    setSermonResumeChoice(null)
  }, [id])

  useEffect(() => {
    setDlProgress(0)
    setDlState({ key: mediaCacheKey, status: 'idle' })
    setCorruptKey(null)
  }, [mediaCacheKey])

  useEffect(() => {
    let cancelled = false
    setDlState({ key: mediaCacheKey, status: 'idle' })
    if (!id || !offlineMediaOk) return
    // 모드 전환 시 이전 모드의 비동기 결과가 'done'을 덮어쓰지 않도록 취소 플래그 사용
    isMediaCached(id, mediaType).then((cached) => {
      if (!cancelled && cached) setDlState({ key: mediaCacheKey, status: 'done' })
    })
    return () => { cancelled = true }
  }, [id, mediaCacheKey, mediaType, offlineMediaOk])

  useEffect(() => {
    if (isCachedInStore) setDlState({ key: mediaCacheKey, status: 'done' })
  }, [isCachedInStore, mediaCacheKey])

  const [showModeTooltip, setShowModeTooltip] = useState(false)
  const modeTooltipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const recentItems = useRecentStore((s) => s.items)
  const recentMap = useMemo(() => new Map(recentItems.map(i => [i.id, i])), [recentItems])

  const { data: video } = useQuery({
    queryKey: ['video', id],
    queryFn: async () => {
      const { data } = await api.get<Video>(`/videos/${id}`)
      return data
    },
    enabled: !!id,
  })

  const lyric = video?.type === 'SERMON' ? null : (video?.lyric ?? null)

  const recentMode = searchParams.get('recentMode') === '1'

  const queueIds = useQueueStore((s) => s.ids)
  const queueIndex = useQueueStore((s) => s.index)
  const setQueue = useQueueStore((s) => s.setQueue)

  useEffect(() => {
    if (!recentMode || !id || !recentItems.length) return
    const ids = recentItems.map(i => i.id)
    const idx = ids.indexOf(id)
    if (idx === -1) return
    setQueue(ids, idx)
  }, [recentMode, id, recentItems])

  // id(URL)가 바뀔 때만 실행 — queueIds 변경(auto-next 등)에는 반응하지 않음
  useEffect(() => {
    if (recentMode || !id) return
    const { ids, index, setQueue: sq } = useQueueStore.getState()
    if (!ids.length) return
    const idx = ids.indexOf(id)
    if (idx !== -1 && idx !== index) sq(ids, idx)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, recentMode])

  // auto-advance URL 동기화: 다음 곡이 재생되면 URL도 해당 곡으로 이동
  useEffect(() => {
    if (recentMode || !currentVideo?.id || currentVideo.id === id) return
    const { ids, index } = useQueueStore.getState()
    // queueStore.index가 현재 재생 중인 곡을 가리킬 때만 navigate (queue-driven)
    if (index < 0 || ids[index] !== currentVideo.id) return
    navigate(`${playerBase}/${currentVideo.id}`, { replace: true })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentVideo?.id])

  // 포그라운드 복귀 동기화: 잠금화면/백그라운드에서 곡이 넘어가면 위 in-flow effect가
  // 백그라운드 중엔 navigate를 못 해 화면이 이전 곡에 멈춘다. 다시 보이게 될 때
  // 재생 중인 곡과 URL이 다르면 현재 곡으로 맞춘다.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      if (recentMode || !currentVideo?.id || currentVideo.id === id) return
      navigate(`${playerBase}/${currentVideo.id}`, { replace: true })
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [recentMode, id, currentVideo?.id, navigate, playerBase])

  const prevId = queueIndex > 0 ? queueIds[queueIndex - 1] : undefined
  const nextId = queueIndex >= 0 && queueIndex < queueIds.length - 1 ? queueIds[queueIndex + 1] : undefined
  const firstId = queueIds.length > 1 ? queueIds[0] : undefined

  const { data: prevPreview } = useQuery<AdjacentVideo>({
    queryKey: ['preview', prevId],
    queryFn: async () => { const { data } = await api.get<AdjacentVideo>(`/videos/${prevId}/preview`); return data },
    enabled: !!prevId && !recentMode,
  })

  const { data: nextPreview } = useQuery<AdjacentVideo>({
    queryKey: ['preview', nextId],
    queryFn: async () => { const { data } = await api.get<AdjacentVideo>(`/videos/${nextId}/preview`); return data },
    enabled: !!nextId && !recentMode,
  })

  const { data: firstPreview } = useQuery<AdjacentVideo>({
    queryKey: ['preview', firstId],
    queryFn: async () => { const { data } = await api.get<AdjacentVideo>(`/videos/${firstId}/preview`); return data },
    enabled: playMode === 'repeat' && !nextId && !!firstId && firstId !== id && !recentMode,
  })

  const toRecentAdj = useCallback((itemId: string | undefined): AdjacentVideo | null => {
    if (!itemId) return null
    const item = recentMap.get(itemId)
    return item ? { id: item.id, youtubeId: item.youtubeId ?? null, title: item.title, thumbnail: item.thumbnail, tag: item.tag, chapter: extractChapter(item.title), hymnTitle: item.hymnTitle ?? null, duration: item.duration, isLive: item.isLive ?? null } : null
  }, [recentMap])

  const playlistId = video?.playlist?.id

  useEffect(() => {
    if (recentMode || !id || !playlistId || (queueIds.length > 0 && queueIds.includes(id))) return
    api.get<{ playlists: { id: string; youtubeId?: string | null; title: string; thumbnail: string | null; tag: string | null; duration?: number | null; isSecret?: boolean | string | null; isLive?: boolean | string | null }[] }>(`/playlists/${playlistId}/videos?page=1&limit=500&sort=chapterAsc`)
      .then(({ data }) => {
        if (data.playlists.length > 0) {
          const playable = data.playlists.filter(isPlayableInQueue)
          const ids = playable.map(p => p.id)
          const idx = ids.indexOf(id)
          const metas = playable.map(p => ({ id: p.id, youtubeId: p.youtubeId ?? null, title: p.title, thumbnail: p.thumbnail, tag: p.tag, hymnTitle: null, duration: p.duration, isSecret: p.isSecret ?? null, isLive: p.isLive ?? null }))
          setQueue(ids, idx !== -1 ? idx : 0, metas)
        }
      })
      .catch(() => {})
  }, [recentMode, id, playlistId, queueIds])

  const queueAdjacent = useMemo<Adjacent | undefined>(() => {
    if (!queueIds.length) return undefined
    const prev = recentMode ? toRecentAdj(prevId) : (prevPreview ?? null)
    const next = recentMode ? toRecentAdj(nextId) : (nextPreview ?? null)
    const first = recentMode ? toRecentAdj(firstId) : (firstPreview ?? null)
    return { prev, next, first }
  }, [prevPreview, nextPreview, firstPreview, queueIds.length, recentMode, prevId, nextId, firstId, toRecentAdj])

  const adjacent = queueAdjacent
  const hasAdjacentCtx = recentMode || queueIds.length > 0

  const sermonStateCategoryId = (location.state as { categoryId?: string } | null)?.categoryId
  const sermonStateCategoryTitle = (location.state as { categoryTitle?: string } | null)?.categoryTitle

  const handleAdjacentNav = useCallback((target: AdjacentVideo) => {
    if (openLiveVideo(target)) return
    const idx = queueIds.indexOf(target.id)
    if (idx !== -1) setQueue(queueIds, idx)
    // 기본 플레이어가 YouTube면 셀라 엔진을 건너뛴다 — 다음 화면의 자동재생 effect가 iframe을 연다.
    if (defaultPlayer === 'youtube' && isShareableYoutubeId(target.youtubeId) && !target.isSecret && !isLiveVideo(target.isLive)) stop()
    else playVideo(
      {
        id: target.id,
        youtubeId: target.youtubeId ?? null,
        title: target.title,
        thumbnail: target.thumbnail,
        tag: target.tag,
        type: isSermonPlayer ? 'SERMON' : null,
        hymnTitle: isSermonPlayer ? target.title : target.hymnTitle,
        duration: target.duration,
        chapter: target.chapter,
        playerPath: isSermonPlayer ? `${playerBase}/${target.id}` : undefined,
        isSecret: target.isSecret,
        isLive: target.isLive,
        categoryId: isSermonPlayer ? sermonStateCategoryId : undefined,
        categoryTitle: isSermonPlayer ? sermonStateCategoryTitle : undefined,
      },
      { autoPlay: true, skipRecentAdd: recentMode },
    )
    navigate(`${playerBase}/${target.id}${recentMode ? '?recentMode=1' : ''}`)
  }, [isSermonPlayer, playerBase, queueIds, setQueue, recentMode, navigate, playVideo, stop, defaultPlayer, sermonStateCategoryId, sermonStateCategoryTitle])

  const sermonSeek = (location.state as { sermonSeek?: number } | null)?.sermonSeek
  const canEmbedYoutube = !!video && isShareableYoutubeId(video.youtubeId) && !video.isSecret && !isLiveVideo(video.isLive) && !isTempVideo(video.isTemp)
  const autoEmbed = defaultPlayer === 'youtube' && canEmbedYoutube

  // ── sermon resume: 저장 위치 있으면 "이어서/처음부터" 팝업(자동재생 보류) ──
  // play effect보다 먼저 선언되어, 같은 커밋에서 pending ref를 먼저 세팅한다.
  // (C 팝업이 sermonSeek를 넘기는 경우는 이미 선택된 것이므로 팝업을 띄우지 않는다.)
  useEffect(() => {
    if (!isSermonPlayer || !video || video.isSecret || sermonSeek != null) return
    if (autoEmbed && ytDismissedId !== video.id) return
    if (currentVideo?.id === video.id) return
    const saved = getSermonResume(video.id)
    if (saved && saved.position > 0) {
      sermonResumePendingRef.current = true
      setSermonResumeChoice(saved)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSermonPlayer, video?.id, sermonSeek])

  useEffect(() => {
    if (!video) return
    if (video.isSecret) return
    if (hasPlayedRef.current) return
    // 기본 플레이어 YouTube: 셀라 엔진은 멈추고(목록 등에서 이미 시작했을 수 있음) iframe으로 연다.
    if (autoEmbed && ytDismissedId !== video.id) {
      hasPlayedRef.current = true
      stop()
      setYtStartSec(0)
      setYtEmbedId(video.id)
      return
    }
    if (sermonResumePendingRef.current) return
    if (currentVideo?.id === video.id) {
      hasPlayedRef.current = true
      return
    }
    hasPlayedRef.current = true
    playVideo(
      {
        id: video.id,
        youtubeId: video.youtubeId ?? null,
        title: video.title,
        thumbnail: video.thumbnail,
        tag: video.tag,
        type: isSermonPlayer ? 'SERMON' : video.type ?? null,
        hymnTitle: isSermonPlayer ? video.title : video.lyric?.hymnTitle,
        duration: video.duration,
        chapter: video.chapter,
        playerPath: isSermonPlayer ? `${playerBase}/${video.id}` : undefined,
        isSecret: video.isSecret,
        isLive: video.isLive,
        categoryId: isSermonPlayer ? sermonStateCategoryId : undefined,
        categoryTitle: isSermonPlayer ? sermonStateCategoryTitle : undefined,
      },
      // sermonSeek는 설교 탭 이어듣기 팝업이 넘긴 위치다 → resume으로 표시해야 progressive
      // 분기가 seekTo를 버리지 않는다(위 handleSermonResumeContinue와 같은 이유).
      { autoPlay: autoPlayOnDetail, seekTo: sermonSeek, resume: sermonSeek != null },
    )
  }, [autoPlayOnDetail, autoEmbed, currentVideo?.id, isSermonPlayer, playerBase, playVideo, stop, video, sermonSeek, sermonStateCategoryId, sermonStateCategoryTitle])

  const handleSermonResumeContinue = useCallback(() => {
    if (!video || !sermonResumeChoice) return
    if (openLiveVideo(video)) return
    sermonResumePendingRef.current = false
    hasPlayedRef.current = true
    playVideo(
      {
        id: video.id, youtubeId: video.youtubeId ?? null, title: video.title, thumbnail: video.thumbnail, tag: video.tag,
        type: 'SERMON', hymnTitle: video.title,
        duration: video.duration, chapter: video.chapter,
        playerPath: `${playerBase}/${video.id}`, isSecret: video.isSecret, isLive: video.isLive,
        categoryId: sermonResumeChoice.categoryId ?? sermonStateCategoryId,
        categoryTitle: sermonResumeChoice.categoryTitle ?? sermonStateCategoryTitle,
      },
      { autoPlay: true, seekTo: sermonResumeChoice.position, resume: true },
    )
    setSermonResumeChoice(null)
  }, [video, sermonResumeChoice, sermonStateCategoryId, sermonStateCategoryTitle, playVideo, playerBase])

  const handleSermonResumeRestart = useCallback(() => {
    if (!video) return
    if (openLiveVideo(video)) return
    clearSermonResume(video.id)
    sermonResumePendingRef.current = false
    hasPlayedRef.current = true
    playVideo(
      {
        id: video.id, youtubeId: video.youtubeId ?? null, title: video.title, thumbnail: video.thumbnail, tag: video.tag,
        type: 'SERMON', hymnTitle: video.title,
        duration: video.duration, chapter: video.chapter,
        playerPath: `${playerBase}/${video.id}`, isSecret: video.isSecret, isLive: video.isLive,
        categoryId: sermonResumeChoice?.categoryId ?? sermonStateCategoryId,
        categoryTitle: sermonResumeChoice?.categoryTitle ?? sermonStateCategoryTitle,
      },
      { autoPlay: true, seekTo: 0 },
    )
    setSermonResumeChoice(null)
  }, [video, sermonResumeChoice, sermonStateCategoryId, sermonStateCategoryTitle, playVideo, playerBase])

  // ── sermon resume: 큐 복원 ───────────────────────────────────
  useEffect(() => {
    if (recentMode || !id || !sermonStateCategoryId) return
    if (queueIds.includes(id)) return
    api.get<{ videos: { id: string; youtubeId?: string | null; title: string; thumbnail: string | null; tag: string | null; duration?: number | null; isSecret?: boolean | string | null; isLive?: boolean | string | null }[] }>(
      isReadingPlayer ? `/reading/categories/${sermonStateCategoryId}` : `/sermon-categories/${sermonStateCategoryId}/videos?page=1&limit=500`,
    ).then(({ data }) => {
      if (data.videos.length > 0) {
        const playable = data.videos.filter(isPlayableInQueue)
        const ids = playable.map((v) => v.id)
        const idx = ids.indexOf(id)
        const metas = playable.map((v) => ({
          id: v.id, youtubeId: v.youtubeId ?? null, title: v.title, thumbnail: v.thumbnail,
          tag: v.tag, type: 'SERMON', hymnTitle: v.title,
          duration: v.duration ?? null,
          isSecret: v.isSecret ?? null,
          isLive: v.isLive ?? null,
          playerPath: `${playerBase}/${v.id}`,
          categoryId: sermonStateCategoryId,
          categoryTitle: sermonStateCategoryTitle,
        }))
        setQueue(ids, idx !== -1 ? idx : 0, metas)
      }
    }).catch(() => {})
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recentMode, id, sermonStateCategoryId])

  // 유튜브 공유는 공개 영상만 — 비공개(isSecret)는 원본 주소가 새면 안 된다.
  const canShareYoutube = !!video && !video.isSecret && isShareableYoutubeId(video.youtubeId)
  const ytEmbedActive = !!video && ytEmbedId === video.id && isShareableYoutubeId(video.youtubeId)
  const ytLabel = ytEmbedActive ? '셀라 플레이어로 재생' : 'YouTube로 재생'
  const ytIframeRef = useRef<HTMLIFrameElement>(null)
  const ytPlayerRef = useRef<YTPlayer | null>(null)
  // YouTube 재생 종료 → AudioContext의 자동 다음 재생 규칙(playMode)을 따른다. 카운트다운 지연(3s/5s)은 생략.
  // loop = iframe에서 처음부터 다시, playlist/repeat = 다음 곡(기본 플레이어에 따라 iframe/셀라),
  // 'off'·'single'·다음 곡 없음 = iframe을 내리고 썸네일로(셀라 엔진은 재생하지 않음).
  const onYtEndedRef = useRef<() => void>(() => {})
  onYtEndedRef.current = () => {
    const autoNext = ytAutoNextDelay !== 'off' && playMode !== 'single'
    if (autoNext && playMode === 'loop') {
      ytPlayerRef.current?.seekTo(0, true)
      ytPlayerRef.current?.playVideo()
      return
    }
    const target = autoNext ? adjacent?.next ?? (playMode === 'repeat' ? adjacent?.first : null) : null
    setYtEmbedId(null)
    if (target) handleAdjacentNav(target)
    else ytDismissedId = video?.id ?? null
  }

  // YouTube 재생이 끝나면 iframe을 내린다 — 끝 화면의 추천 영상으로 이어 재생되는 것을 막는다.
  useEffect(() => {
    if (!ytEmbedActive) return
    let cancelled = false
    void loadYouTubeIframeApi().then((YT) => {
      if (cancelled || !ytIframeRef.current) return
      // destroy()는 iframe DOM을 지워 React 언마운트와 충돌하므로 호출하지 않는다(cancelled 플래그로 무시).
      ytPlayerRef.current = new YT.Player(ytIframeRef.current, {
        events: { onStateChange: (e: { data: number }) => { if (!cancelled && e.data === YT.PlayerState.ENDED) onYtEndedRef.current() } },
      })
    }).catch(() => {})
    return () => { cancelled = true; ytPlayerRef.current = null }
  }, [ytEmbedActive, video?.id])
  const shareSelah = () => {
    if (!id || !video) return
    if (isSermonPlayer) shareSermonToKakao({ id, title: video.title, thumbnail: video.thumbnail, description: video.description ?? undefined, playerBase })
    else shareSongToKakao({ id, title: video.title, thumbnail: video.thumbnail, description: video.description ?? undefined })
  }

  const handleDownload = useCallback(async () => {
    if (!id || !video) return
    if (video.isSecret) return
    if (!offlineMediaOk) return
    if (streamOnly) return
    // 수동 다운로드 버튼과 재생 시작 후 자동 다운로드(아래 effect)가 같이 쓴다. 재생은 스트림으로 계속되고,
    // 다운로드가 끝나면 AudioContext가 현재 위치를 유지한 채 로컬 파일로 전환한다.
    // 동기 in-flight 가드: 연타/자동 중복 발화 시 두 번째 호출을 즉시 차단. dlStatus(상태)는 비동기 지연이 있어 가드로 부적합.
    if (downloadingRef.current) return
    downloadingRef.current = true
    try {
      const alreadyCached = await isMediaCached(id, mediaType)
      if (alreadyCached) {
        setDlState({ key: mediaCacheKey, status: 'done' })
        return
      }
      setDlProgress(0)
      setDlState({ key: mediaCacheKey, status: 'downloading' })
      let retries = 0
      // 받은 미디어 URL이 죽어 있으면(403/410) 다음 시도 한 번만 `fresh=1`로 새 URL을 받는다(isStaleMediaUrlError).
      // 그 요청이 백엔드 캐시를 덮어쓰므로 이후 일반 재시도도 새 URL을 받는다.
      let freshUsed = false
      let freshNext = false
      while (true) {
        const freshParams = freshNext ? { fresh: 1 } : {}
        freshNext = false
        try {
          if (mediaType === 'video') {
            const { data } = await api.get<VideoDownloadInfo>(
              `/videos/${id}/download`,
              { params: { quality: videoDownloadQuality, ...freshParams } },
            )
            await downloadVideoWithAudio(id, data, { onProgress: (p) => setDlProgress(p) })
            break
          }
          const { data } = await api.get<{ url: string; bitrate?: number; duration?: number | null; mimeType?: string }>(
            `/audios/${id}/download`,
            { params: { quality: 'high', ...freshParams } },
          )
          // 총 크기를 헤더로 알 수 없어(CDN CORS) bitrate×duration으로 추정해 진행률 표시
          const durSec = data.duration ?? video.duration ?? 0
          const estimatedSize = data.bitrate && durSec ? (data.bitrate * durSec) / 8 : undefined
          await downloadMedia(id, data.url, {
            type: mediaType,
            estimatedSize,
            mimeType: data.mimeType,
            onProgress: (p) => setDlProgress(p),
          })
          break
        } catch (error) {
          // 503 = 백엔드가 Invidious 스트림 정보를 못 받음(latest_version 폴백) — 지금 재시도해도 같은 결과라 바로 포기
          const status = (error as { response?: { status?: number } })?.response?.status
          if ((error as DOMException)?.name === 'AbortError' || status === 503 || retries >= MAX_DOWNLOAD_RETRIES) throw error
          if (!freshUsed && isStaleMediaUrlError(error)) {
            freshUsed = true
            freshNext = true
          }
          retries += 1
          setDlProgress(0)
        }
      }
      const success = await isMediaCached(id, mediaType)
      setDlState({ key: mediaCacheKey, status: success ? 'done' : 'idle' })
      if (success) useCachedMediaStore.getState().refresh()
    } catch {
      setDlState({ key: mediaCacheKey, status: 'idle' })
    } finally {
      downloadingRef.current = false
    }
  }, [id, video, offlineMediaOk, streamOnly, offlineStorageMode, mediaMode, mediaType, mediaCacheKey, videoDownloadQuality])

  // ── 자동 다운로드: 재생이 실제로 시작된 뒤 현재 모드 파일을 저장한다 ──
  // 오디오 모드 = `-audio`, 비디오 모드 = `-video` + `-audio`(handleDownload → downloadVideoWithAudio).
  // seek은 다운로드 여부와 무관하게 항상 열려 있다(게이트 없음).
  // 같은 키(id+모드)는 한 번만 시도한다 — 실패 후 일시정지→재생마다 다시 받는 반복 재시도를 막는다.
  const autoDlTriedRef = useRef<string | null>(null)
  const autoDlAllowed = !!video && !!mediaCacheKey && currentVideo?.id === video.id
    && offlineMediaOk && offlineStorageMode !== 'thrift' && !streamOnly && !isDownloaded
    && !video.isSecret && !isLiveVideo(video.isLive) && !isTempVideo(video.isTemp)
    && autoDlTriedRef.current !== mediaCacheKey

  useEffect(() => {
    // 스트림이 실제 재생된 뒤 시작한다. 같은 Invidious 호스트에 스트림과 전체 다운로드를
    // 동시에 열면 모바일 브라우저에서 다운로드가 연결/대역폭을 선점해 재생이 무한 로딩된다.
    if (!isPlaying || !autoDlAllowed) return
    autoDlTriedRef.current = mediaCacheKey
    void handleDownload()
  // video?.id로 의존: 백그라운드 refetch(같은 id, 새 ref)로 재발화하지 않도록
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video?.id, mediaCacheKey, isPlaying, autoDlAllowed])

  useEffect(() => {
    // 복구 경로: 재생을 요청했는데 8초 넘게 로딩에서 못 벗어나면(스트림이 미디어 초기화에서 멈춤)
    // 다운로드를 시작해 저장 파일 재생으로 살린다. 재생 요청 없이 열어만 둔 화면에서는 받지 않는다.
    if (isPlaying || !isLoading || !autoDlAllowed) return
    const timer = window.setTimeout(() => {
      autoDlTriedRef.current = mediaCacheKey
      void handleDownload()
    }, 8000)
    return () => window.clearTimeout(timer)
  }, [isPlaying, isLoading, autoDlAllowed, mediaCacheKey, handleDownload])

  // 영상에서 벗어날 때(id 변경/언마운트) 진행 중이던 다운로드 취소.
  // 특히 비공개 영상으로 넘어갈 때, 이전 곡 다운로드가 완료되면 그 완료 이벤트로
  // 이전 곡이 다시 재생되던 버그(currentVideo가 비공개로 안 바뀌어 발생)를 막는다.
  useEffect(() => {
    return () => {
      if (downloadingRef.current && id) cancelDownload(id, mediaType)
    }
  }, [id, mediaType])

  const handleRetry = useCallback((seekTo?: number) => {
    setYtEmbedId(null)
    if (video) {
      if (openLiveVideo(video)) return
      playVideo({
        id: video.id,
        youtubeId: video.youtubeId ?? null,
        title: video.title,
        thumbnail: video.thumbnail,
        tag: video.tag,
        type: isSermonPlayer ? 'SERMON' : video.type ?? null,
        hymnTitle: isSermonPlayer ? video.title : video.lyric?.hymnTitle,
        duration: video.duration,
        chapter: video.chapter,
        playerPath: isSermonPlayer ? `${playerBase}/${video.id}` : undefined,
        isSecret: video.isSecret,
        isLive: video.isLive,
        categoryId: isSermonPlayer ? sermonStateCategoryId : undefined,
        categoryTitle: isSermonPlayer ? sermonStateCategoryTitle : undefined,
      }, seekTo ? { seekTo, resume: true } : undefined)
    }
  }, [isSermonPlayer, playerBase, playVideo, video, sermonStateCategoryId, sermonStateCategoryTitle])

  const carryOverSec = (t: number, d: number) => (t >= 1 && !(d > 0 && t > d - 2) ? Math.floor(t) : 0)
  const openYtEmbed = (vid: { id: string }) => {
    setYtStartSec(currentVideo?.id === vid.id ? carryOverSec(position, duration) : 0)
    stop()
    setYtEmbedId(vid.id)
  }
  const switchToSelah = (vid: { id: string }) => {
    const p = ytPlayerRef.current
    ytDismissedId = vid.id
    handleRetry(carryOverSec(p?.getCurrentTime?.() ?? 0, p?.getDuration?.() ?? 0))
  }

  // 저장 파일 손상 감지(캐시 재생 후 3초 무진행). AudioContext가 손상 파일을 삭제한 뒤
  // MEDIA_CORRUPT_EVENT를 쏜다 → 메시지 표시 + 재다운로드. 완료 시 AudioContext가 자동 재생,
  // 실패 시 스트림으로 폴백(handleRetry). 어느 경우든 메시지는 해제한다.
  useEffect(() => {
    const onCorrupt = (e: Event) => {
      const detail = (e as CustomEvent<MediaCorruptDetail>).detail
      if (!detail || detail.id !== id || detail.type !== mediaType) return
      setCorruptKey(`${detail.id}-${detail.type}`)
      void (async () => {
        try {
          await handleDownload()
        } finally {
          setCorruptKey(null)
          const ok = await isMediaCached(detail.id, detail.type)
          if (!ok) handleRetry()
        }
      })()
    }
    window.addEventListener(MEDIA_CORRUPT_EVENT, onCorrupt)
    return () => window.removeEventListener(MEDIA_CORRUPT_EVENT, onCorrupt)
  }, [id, mediaType, handleDownload, handleRetry])

  const progress = dragValue !== null ? dragValue : (duration > 0 ? position / duration : 0)
  const isFav = id ? isInAnyPlaylist(id) : false
  const artworkDuration = video?.duration ? fmtTime(video.duration) : null

  /* ── Shared sub-components ── */
  const Artwork = (
    <div
      className="rounded-[20px] overflow-hidden shadow-sm"
      style={{
        position: 'relative',
        aspectRatio: '16/9',
        width: '100%',
        maxWidth: 480,
        margin: '0 auto',
        background: 'var(--surface-2)',
        border: '1px solid var(--divider)',
      }}
    >
      {ytEmbedActive && video ? (
        <iframe
          ref={ytIframeRef}
          src={`https://www.youtube-nocookie.com/embed/${video.youtubeId}?autoplay=1&playsinline=1&rel=0&enablejsapi=1${ytStartSec ? `&start=${ytStartSec}` : ''}&origin=${encodeURIComponent(window.location.origin)}`}
          title={video.title}
          allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
          allowFullScreen
          style={{ width: '100%', height: '100%', border: 0 }}
        />
      ) : video?.isSecret ? (
        <SecretThumbPlaceholder />
      ) : isLiveVideo(video?.isLive) ? (
        <LiveThumb thumbnail={video?.thumbnail} youtubeId={video?.youtubeId} />
      ) : video && isTempVideo(video.isTemp) ? (
        <>
          <TempArtworkPlaceholder />
          {video.chapter != null && (
            <span
              className="absolute top-2 left-2 text-white text-xs font-bold px-2 rounded"
              style={{ background: 'rgba(40,40,40,0.82)', lineHeight: fs(22), letterSpacing: '0.02em' }}
            >
              {video.type === 'SERMON' ? (video.chapter === 0 ? '서론' : video.chapter) : `${video.chapter}장`}
            </span>
          )}
          {artworkDuration && (
            <span
              className="absolute bottom-2 right-2 text-white font-semibold rounded"
              style={{ fontSize: fs(12), background: 'rgba(0,0,0,0.78)', padding: '2px 7px', lineHeight: fs(20) }}
            >
              {artworkDuration}
            </span>
          )}
        </>
      ) : mediaMode === 'video' ? (
        <div ref={videoSlotRef as React.RefObject<HTMLDivElement>} style={{ display: 'block', width: '100%', height: '100%' }} />
      ) : (
        <Thumb
          src={video?.thumbnail}
          className="w-full h-full object-cover"
          fallback={<div className="w-full h-full flex items-center justify-center text-5xl" style={{ color: 'var(--ink-3)' }}>🎵</div>}
        />
      )}
    </div>
  )

  const Controls = (
    <div className="flex flex-col">
      {/* Title + Tag */}
      <div className="mb-6">
        {video ? (
          <>
            <h1 className="serif text-xl font-medium leading-[1.5] text-center mb-1" style={{ color: 'var(--ink-0)' }}>
              {video.title}
            </h1>
            {video.hymnTitle && (
              <p className="text-sm text-center mb-2" style={{ color: 'var(--ink-2)' }}>{video.hymnTitle}</p>
            )}
            <div className="flex items-center justify-center gap-2">
              {video.tag && <TagBadge tag={video.tag} size="md" />}
              {video.playlist && (
                <span className="text-xs" style={{ color: 'var(--ink-2)' }}>{video.playlist.title}</span>
              )}
            </div>
          </>
        ) : (
          <div className="space-y-2">
            <div className="h-6 rounded mx-auto" style={{ background: 'var(--surface-2)', width: '70%' }} />
            <div className="h-4 rounded mx-auto" style={{ background: 'var(--surface-2)', width: '40%' }} />
          </div>
        )}
      </div>

      {video?.isSecret && (
        <div className="mb-6 py-4 px-4 rounded-xl text-center" style={{ background: 'var(--surface-2)', border: '1px solid var(--divider)' }}>
          <p className="text-sm font-medium" style={{ color: 'var(--ink-1)' }}>비공개 영상입니다</p>
          <p className="text-xs mt-1" style={{ color: 'var(--ink-3)' }}>재생할 수 없습니다</p>
        </div>
      )}

      {error && !video?.isSecret && (
        <div className="mb-4 text-center">
          {error && <p className="text-sm" style={{ color: 'var(--error)' }}>{error}</p>}
          <button className="text-sm mt-2 underline" style={{ color: 'var(--primary-700)' }} onClick={() => handleRetry()}>다시 시도</button>
          {video && isShareableYoutubeId(video.youtubeId) && (
            <button className="text-sm mt-2 ml-4 underline" style={{ color: 'var(--primary-700)' }} onClick={() => openYtEmbed(video)}>YouTube로 재생</button>
          )}
        </div>
      )}

      {/* Seek bar + Play controls + Playback mode — 비공개 영상은 숨김 */}
      {!video?.isSecret && <>
      {!ytEmbedActive && <>
      <div className="mb-2">
        <input
          type="range" min={0} max={1} step={0.001} value={progress}
          onMouseDown={() => { isDraggingRef.current = true }}
          onTouchStart={() => { isDraggingRef.current = true }}
          onChange={(e) => { const v = Number(e.target.value); setDragValue(v); dragValueRef.current = v }}
          onMouseUp={(e) => { isDraggingRef.current = false; seekFraction(dragValueRef.current ?? (e.target as HTMLInputElement).valueAsNumber); dragValueRef.current = null; setTimeout(() => setDragValue(null), 300) }}
          onTouchEnd={(e) => { isDraggingRef.current = false; seekFraction(dragValueRef.current ?? (e.target as HTMLInputElement).valueAsNumber); dragValueRef.current = null; setTimeout(() => setDragValue(null), 300) }}
          className="w-full"
          style={{ height: 3, accentColor: 'var(--primary-700)', cursor: 'pointer',
            background: `linear-gradient(to right, var(--primary-700) ${progress * 100}%, var(--divider) ${progress * 100}%)` }}
        />
        <div className="flex justify-between mt-1">
          <span className="text-[11px]" style={{ color: 'var(--ink-2)' }}>{fmtTime(position)}</span>
          <span className="text-[11px]" style={{ color: 'var(--ink-2)' }}>{fmtTime(duration)}</span>
        </div>
      </div>
      </>}

      {/* Play controls — YouTube 재생 중에는 이전/다음곡만(재생·탐색은 iframe 자체 컨트롤) */}
      <div className={`flex items-center justify-center mt-4 ${ytEmbedActive ? 'gap-16' : 'gap-5'}`}>
        {/* 이전곡 */}
        <button
          onClick={() => adjacent?.prev && handleAdjacentNav(adjacent.prev)}
          disabled={!adjacent?.prev}
          className="flex items-center justify-center transition-opacity active:scale-95"
          style={{ color: adjacent?.prev ? 'var(--ink-1)' : 'var(--ink-3)', opacity: adjacent?.prev ? 1 : 0.3, width: 36, height: 36 }}
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
            <path d="M6 6h2v12H6zm3.5 6 8.5 6V6z" />
          </svg>
        </button>

        {!ytEmbedActive && <>
        {/* -15s */}
        <button
          onClick={() => seekBy(-15)}
          className="transition-opacity hover:opacity-60 active:scale-95"
        >
          <div className="relative flex items-center justify-center" style={{ width: 40, height: 40 }}>
            <svg width="40" height="40" viewBox="0 0 44 44" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" style={{ color: 'var(--ink-1)' }}>
              <path d="M22 8 A14 14 0 1 0 36 22" />
              <polyline points="17,4 22,8 18,13" />
            </svg>
            <span className="absolute text-[10px] font-bold" style={{ color: 'var(--ink-1)', letterSpacing: '-0.5px' }}>15</span>
          </div>
        </button>

        {/* Play/Pause */}
        <button
          onClick={togglePlay} disabled={isLoading && !currentVideo}
          className="flex items-center justify-center rounded-full transition-all active:scale-95"
          style={{ width: 68, height: 68, background: 'var(--primary-700)', color: 'var(--white)', boxShadow: '0 4px 20px rgba(61,107,68,0.30)' }}
        >
          {isLoading ? (
            <svg className="animate-spin w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
              <circle cx="12" cy="12" r="10" strokeOpacity={0.25} /><path d="M12 2a10 10 0 0 1 10 10" />
            </svg>
          ) : isPlaying ? (
            <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
              <rect x="6" y="4" width="4" height="16" rx="1.5" /><rect x="14" y="4" width="4" height="16" rx="1.5" />
            </svg>
          ) : (
            <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><path d="M9 5v14l11-7L9 5z" /></svg>
          )}
        </button>

        {/* +15s */}
        <button
          onClick={() => seekBy(15)}
          className="transition-opacity hover:opacity-60 active:scale-95"
        >
          <div className="relative flex items-center justify-center" style={{ width: 40, height: 40 }}>
            <svg width="40" height="40" viewBox="0 0 44 44" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" style={{ color: 'var(--ink-1)' }}>
              <path d="M22 8 A14 14 0 1 1 8 22" />
              <polyline points="27,4 22,8 26,13" />
            </svg>
            <span className="absolute text-[10px] font-bold" style={{ color: 'var(--ink-1)', letterSpacing: '-0.5px' }}>15</span>
          </div>
        </button>
        </>}

        {/* 다음곡 */}
        <button
          onClick={() => {
            const target = adjacent?.next ?? (playMode === 'repeat' ? adjacent?.first : null)
            if (target) handleAdjacentNav(target)
          }}
          disabled={!adjacent?.next && !(playMode === 'repeat' && adjacent?.first)}
          className="flex items-center justify-center transition-opacity active:scale-95"
          style={{
            color: (adjacent?.next || (playMode === 'repeat' && adjacent?.first)) ? 'var(--ink-1)' : 'var(--ink-3)',
            opacity: (adjacent?.next || (playMode === 'repeat' && adjacent?.first)) ? 1 : 0.3,
            width: 36, height: 36,
          }}
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
            <path d="M6 18l8.5-6L6 6v12zm2-8.14L11.03 12 8 14.14V9.86zM16 6h2v12h-2z" />
          </svg>
        </button>
      </div>

      {/* 재생 모드 */}
      <div className="relative flex justify-between items-center mt-5">
        {video && canEmbedYoutube && (
          <div className="relative">
            <button
              onClick={() => {
                if (ytEmbedActive) switchToSelah(video); else openYtEmbed(video)
              }}
              aria-label={ytLabel} title={ytLabel}
              className="flex items-center gap-1.5 rounded-full transition-opacity hover:opacity-80 active:scale-95"
              style={{
                padding: '6px 12px',
                fontSize: fs(13),
                fontWeight: 700,
                lineHeight: fs(16),
                whiteSpace: 'nowrap',
                ...(ytEmbedActive
                  ? { background: 'rgba(61,107,68,0.12)', border: '1px solid rgba(61,107,68,0.22)', color: 'var(--primary-700)' }
                  : { background: 'var(--surface-2)', border: '1px solid var(--divider)', color: 'var(--ink-1)' }),
              }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round">
                <rect x="2.5" y="5" width="19" height="14" rx="4" />
                <path d="M10 9.5v5l4.5-2.5z" fill="currentColor" />
              </svg>
              {ytEmbedActive ? '셀라 플레이어' : 'YouTube'}
            </button>
          </div>
        )}
        {showModeTooltip && (
          <div
            className="absolute bottom-full right-0 mb-2 px-2.5 py-1.5 rounded-[6px] text-xs font-medium whitespace-nowrap pointer-events-none"
            style={{ background: 'var(--ink-0)', color: 'var(--surface-0)', zIndex: 10 }}
          >
            {playMode === 'single' ? '1곡 재생' : playMode === 'playlist' ? '플레이리스트 1회' : playMode === 'loop' ? '한곡 반복' : '플레이리스트 반복'}
          </div>
        )}
        <button
          onClick={() => {
            const modes: PlayMode[] = ['single', 'playlist', 'loop', 'repeat']
            setPlayMode(modes[(modes.indexOf(playMode) + 1) % modes.length])
            setShowModeTooltip(true)
            if (modeTooltipTimerRef.current) clearTimeout(modeTooltipTimerRef.current)
            modeTooltipTimerRef.current = setTimeout(() => setShowModeTooltip(false), 1500)
          }}
          className="p-2 rounded-full transition-opacity hover:opacity-70 active:scale-95"
          style={{ color: playMode !== 'single' ? 'var(--primary-700)' : 'var(--ink-3)' }}
        >
          <PlayModeIcon mode={playMode} />
        </button>
      </div>
      </>}
    </div>
  )

  return (
    <div className="flex flex-col min-h-dvh animate-fade-in" style={{ background: 'var(--surface-0)' }}>
      {/* Auto-next progress bar */}
      {autoNextProgress !== null && (
        <div
          className="fixed top-0 left-0 right-0 z-[100] cursor-pointer"
          style={{ height: 3, background: 'var(--divider)' }}
          onClick={cancelAutoNext}
          title="탭하여 취소"
        >
          <div style={{
            height: '100%',
            width: `${autoNextProgress * 100}%`,
            background: 'var(--primary-700)',
            transition: 'width 28ms linear',
          }} />
        </div>
      )}
      {/* AppBar */}
      <header
        className="flex items-center justify-between px-2 safe-top"
        style={{ minHeight: 56, background: 'var(--surface-0)', borderBottom: '1px solid var(--divider)' }}
      >
        <button
          onClick={handleBack}
          className="p-2 flex items-center gap-1"
          style={{ color: 'var(--ink-2)', fontSize: fs(13) }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
            <path d="M19 12H5M12 5l-7 7 7 7" />
          </svg>
          돌아가기
        </button>
        <div className="flex items-center gap-2">
          {isDownloaded && !video?.isSecret && (
            <span
              className="flex items-center gap-1 rounded-full"
              style={{
                padding: '5px 8px',
                background: 'rgba(61,107,68,0.12)',
                border: '1px solid rgba(61,107,68,0.22)',
                color: 'var(--primary-700)',
                fontSize: fs(12),
                fontWeight: 700,
                lineHeight: fs(16),
                whiteSpace: 'nowrap',
              }}
              title="저장됨"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 3v12M8 11l4 4 4-4" />
                <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
              </svg>
              저장됨
            </span>
          )}
          {/* 수동 다운로드 트리거 — 미저장(idle) 상태에서만. 진행은 하단 가로 바로 표시 */}
          {id && offlineMediaOk && !streamOnly && offlineStorageMode !== 'thrift' && !isDownloaded && dlStatus === 'idle' && !video?.isSecret && (
            <button
              onClick={handleDownload}
              className="transition-opacity active:opacity-60 flex items-center p-2"
              style={{ color: 'var(--ink-3)' }}
              title="오프라인 저장"
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 3v12M8 11l4 4 4-4" />
                <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
              </svg>
            </button>
          )}
          {id && video && (
            <button
              // 비공개 영상·YouTube ID 없는 영상은 유튜브 공유 없이 바로 셀라 공유(기존 동작)
              onClick={() => canShareYoutube ? setShareSheetOpen(true) : shareSelah()}
              className="p-2 transition-transform hover:scale-110"
              style={{ color: 'var(--ink-3)' }}
              aria-label="카카오톡 공유"
              title="카카오톡 공유"
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M12 3C6.99 3 3 6.13 3 9.99c0 2.46 1.63 4.62 4.08 5.84-.18.63-.65 2.28-.74 2.64-.12.45.16.45.34.33.14-.1 2.27-1.54 3.19-2.17.36.05.74.08 1.13.08 5.01 0 9-3.13 9-6.99S17.01 3 12 3z"/>
              </svg>
            </button>
          )}
          {id && (
            <button onClick={() => setPlaylistSheetOpen(true)} className="p-2 transition-transform hover:scale-110"
              style={{ fontSize: 20, color: isFav ? 'var(--accent-500)' : 'var(--ink-3)' }}>
              {isFav ? '★' : '☆'}
            </button>
          )}
        </div>
      </header>

      {/* 저장 파일 손상 안내 — 재다운로드 진행은 아래 진행 바로 표시 */}
      {corruptKey === mediaCacheKey && (
        <div style={{ background: 'var(--surface-2)', borderBottom: '1px solid var(--divider)' }}>
          <div className="flex items-center px-4" style={{ minHeight: 30 }}>
            <span style={{ fontSize: fs(12), fontWeight: 600, color: 'var(--error)', lineHeight: 1.4 }}>
              파일이 손상되어 재 다운로드합니다
            </span>
          </div>
        </div>
      )}

      {/* 다운로드 진행 바 — 다운로드 중일 때 전체폭으로 명확히 표시 */}
      {dlStatus === 'downloading' && (
        <div style={{ background: 'var(--primary-50)', borderBottom: '1px solid var(--divider)' }}>
          <div className="flex items-center justify-between px-4" style={{ minHeight: 30 }}>
            <span style={{ fontSize: fs(12), fontWeight: 600, color: 'var(--primary-700)' }}>
              {mediaMode === 'video' ? '영상' : '음원'} 저장 중…
            </span>
            <span style={{ fontSize: fs(12), fontWeight: 700, color: 'var(--primary-700)' }}>
              {dlProgress < 0.01 ? '' : `${Math.round(dlProgress * 100)}%`}
            </span>
          </div>
          <div style={{ height: 3, background: 'var(--divider)' }}>
            <div style={{
              height: '100%',
              width: dlProgress < 0.01 ? '15%' : `${Math.min(100, dlProgress * 100)}%`,
              background: 'var(--primary-700)',
              transition: 'width 0.25s linear',
              animation: dlProgress < 0.01 ? 'pulse 1.2s ease-in-out infinite' : 'none',
            }} />
          </div>
        </div>
      )}

      {/* Unified layout: single column on mobile, two columns on desktop */}
      <div className="flex-1 px-6 pt-6 pb-8 lg:px-16 lg:py-12" style={{ maxWidth: 1000, margin: '0 auto', width: '100%' }}>
        <div className="flex flex-col lg:flex-row lg:items-center lg:gap-12">
          <div className="w-full lg:flex-1 mb-8 lg:mb-0">{Artwork}</div>
          <div className="w-full lg:flex-1">{Controls}</div>
        </div>
        <LyricsDescriptionTabs lyric={lyric} description={video?.description} heading={isReadingPlayer ? '요약본' : '해설'} />
        <AdjacentNav adjacent={adjacent} hasCtx={hasAdjacentCtx} onNav={handleAdjacentNav} />
      </div>
      {shareSheetOpen && video && canShareYoutube && (
        <ShareSheet
          onClose={() => setShareSheetOpen(false)}
          onShareSelah={shareSelah}
          onShareYoutube={() => shareYoutubeToKakao({ youtubeId: video.youtubeId as string, title: video.title })}
        />
      )}
      {playlistSheetOpen && id && (
        <PlaylistBottomSheet
          videoId={id}
          videoYoutubeId={video?.youtubeId ?? null}
          videoTitle={video?.title ?? ''}
          videoThumbnail={video?.thumbnail ?? null}
          videoTag={video?.tag ?? null}
          videoHymnTitle={video?.lyric?.hymnTitle ?? null}
          videoDuration={video?.duration ?? null}
          videoIsLive={video?.isLive ?? null}
          onClose={() => setPlaylistSheetOpen(false)}
        />
      )}

      {/* 설교 직접 진입 시 "이어서 / 처음부터" 선택 팝업 — 배경 탭으로 닫히지 않음(선택 강제) */}
      {sermonResumeChoice && (
        <div
          style={{
            position: 'fixed', inset: 0, zIndex: 200,
            background: 'rgba(0,0,0,0.45)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: '0 24px',
          }}
        >
          <div
            style={{
              width: '100%',
              maxWidth: 400,
              background: 'var(--white)',
              borderRadius: 20,
              padding: '28px 24px 24px',
            }}
          >
            <p style={{ fontSize: fs(13), fontWeight: 600, color: 'var(--primary-700)', marginBottom: 4 }}>이어서 듣기</p>
            <p style={{ fontSize: fs(15), fontWeight: 700, color: 'var(--ink-0)', marginBottom: 4, overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>
              {sermonResumeChoice.videoTitle}
            </p>
            <p style={{ fontSize: fs(13), color: 'var(--ink-3)', marginBottom: 22 }}>
              {fmtTime(Math.floor(sermonResumeChoice.position))}까지 들으셨어요
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <button
                onClick={handleSermonResumeContinue}
                style={{
                  width: '100%', padding: '14px',
                  background: 'var(--primary-700)', color: 'var(--white)',
                  borderRadius: 12, fontSize: fs(15), fontWeight: 700,
                  border: 'none', cursor: 'pointer',
                }}
              >
                이어서 듣기
              </button>
              <button
                onClick={handleSermonResumeRestart}
                style={{
                  width: '100%', padding: '14px',
                  background: 'var(--surface-1)', color: 'var(--ink-1)',
                  borderRadius: 12, fontSize: fs(15), fontWeight: 600,
                  border: 'none', cursor: 'pointer',
                }}
              >
                처음부터 다시 듣기
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
