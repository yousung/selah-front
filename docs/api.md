# API Layer

파일: `src/lib/`

## api.ts — 공개 API

```ts
export const api = axios.create({
  baseURL: VITE_API_BASE_URL || 'https://e41cinm9d8.execute-api.ap-northeast-2.amazonaws.com/prod',
  timeout: 10000,
})
```

인증 없음. 사용자 앱 전용.

## adminApi.ts — 관리자 API

```ts
export const adminApi = axios.create({
  baseURL: 같은 VITE_API_BASE_URL,
  timeout: 15000,
  withCredentials: true,  // refresh cookie
})
```

**Request 인터셉터**: localStorage `admin-auth` 에서 `state.accessToken` 읽어 `Authorization: Bearer <token>` 주입.

**Response 인터셉터 (401 처리)**:
1. `/admin/thelc/auth/` URL → 즉시 login 리디렉션
2. 그 외 401 → `POST /admin/thelc/auth/refresh` (httpOnly cookie 사용)
3. 성공 시 새 token을 localStorage 업데이트 후 원 요청 재시도
4. 여러 동시 요청: `failedQueue` 패턴으로 한 번만 refresh
5. refresh 실패 → `admin-auth` 제거 + login 리디렉션

## 미디어 재생 엔드포인트 소비

백엔드는 미디어 바이트를 절대 프록시하지 않는다 — 항상 작은 JSON만 준다.
실제 바이트는 클라이언트가 그 CDN/Invidious URL로 직접 받는다.

| 엔드포인트 | 응답 | 소비처 |
|-----------|------|--------|
| `GET /audios/:id/stream?quality=` | `{ url, bitrate, encoding?, duration?, fallback? }` (`fallback: true` = Invidious JSON 실패로 `latest_version` URL — 저장·다운로드 없이 스트리밍만, seek 개방) | `AudioContext` → `<audio>.src` |
| `GET /audios/:id/download?quality=high` | `{ url, bitrate?, duration?, mimeType? }` | `PlayerPage.handleDownload` → `downloadMedia()` |
| `GET /videos/:id/manifest` | `{ manifest, duration, mimeType }` | `AudioContext` → `dashPlayer.loadDash()` |
| `GET /videos/:id/download?quality=360p\|720p` | `{ video, audio, duration }` 각 트랙 `{ url, itag, mimeType, init, index, bitrate, clen, width?, height? }` | `PlayerPage.handleDownload`·`useBulkDownload`(비디오 모드) → `downloadVideoWithAudio()` |

**`fresh=1` 1회 재요청** — 백엔드가 Invidious 응답을 URL 만료까지 캐시하므로(정책: `backend/docs/routes.md` "Invidious 응답 캐시와 `?fresh=1`"), 캐시된 URL이 일찍 죽으면 같은 요청으로는 같은 URL을 또 받는다. 그래서 실패 시 **같은 항목당 한 번만** `fresh=1`을 붙여 다시 받는다:
- 재생(`AudioContext`): 네트워크 스트림으로 연 곡만 `freshRetryIdRef`에 올리고, `<audio>` error(스트림 경로) · shaka CRITICAL 에러 중 `isStaleUrlDashError`(BAD_HTTP_STATUS 403/410, 상태를 못 읽는 HTTP_ERROR 1002) · 비디오 DASH `loadDash()` 실패 시 `tryFreshRetry()`가 현재 위치로 `playVideo(…, { fresh: true })`를 1회 다시 부른다. 저장 파일(blob/SW/로컬 DASH) 재생과 fresh 재요청 자신은 대상이 아니다. shaka severity 게이트는 그대로이고(RECOVERABLE은 콜백 전에 걸러짐) 재시도가 나가면 에러 배너를 띄우지 않는다.
- 다운로드(`PlayerPage.handleDownload`·`useBulkDownload`): 기존 재시도 루프 안에서 `isStaleMediaUrlError`(fetch 403/410 또는 CORS로 상태가 가려진 `TypeError`)이면 다음 시도 한 번만 `fresh=1`. 그 요청이 백엔드 캐시를 덮어쓰므로 이후 일반 재시도도 새 URL을 받는다.
- `useBackgroundAudioHandoff`의 `/audios/:id/stream`(백그라운드 핸드오프 준비)은 fresh 재시도를 하지 않는다.

## 시편찬양제 엔드포인트 소비

| 엔드포인트 | 응답 | 소비처 |
|-----------|------|--------|
| `GET /festivals` (`getFestivals`) | `FestivalSummary[]` (year DESC) | `useFestivals` → HymnPage 시편찬양제 섹션, `FestivalPage` 연도 칩 |
| `GET /festivals/:year` (`getFestival`) | `FestivalDetail` (`videos[]`에 `festivalTeam`/`festivalOrder`, 미존재 연도 404) | `useFestival` → HymnPage 섹션, `FestivalPage` |
| `GET /reading/categories` (`getReadingCategories`) | `ReadingCategorySummary[]` | `useReadingCategories` (`['reading','categories']`, `web/src/lib/reading.ts`) |
| `GET /reading/categories/:id` (`getReadingCategory`) | `ReadingCategoryDetail` (`videos[]` readingOrder순, secret/temp 포함 → `isPlayableInQueue`로 필터) | `useReadingCategory` (`['reading','category',id]`) |
| `GET /reading/latest?limit&days` (`getReadingLatest`) | `ReadingLatestVideo[]` (`readingCategory:{id,title}`) | `useReadingLatest` (`['reading','latest']`, limit 1·days 7) |

시편찬양제 영상은 `GET /videos` 기본 응답에서 제외되므로 이 엔드포인트로만 노출된다.

## 주간 양식·기도문 엔드포인트 소비

| 엔드포인트 | 응답 | 소비처 |
|-----------|------|--------|
| `GET /memory-verses/current` | `MemoryVerse[]` | `MemorizePage` 이번 주 양식 탭 |
| `GET /memory-verses/previous` | `WeeklyFormSummary[]` | `MemorizePage` 이전 자료 유무 확인, `WeeklyFormArchivePage` |
| `GET /memory-verses/week/:startDate` | `MemoryVerse[]` | `WeeklyFormDetailPage` |
| `GET /prayers/current?category=<category>` | `Prayer[]` | `PrayerContent` 기도문 탭 |
| `GET /prayers/archive?category=<category>` | `Prayer[]` | `PrayerContent` 주제별 이전 자료 유무 확인/제목 목록/선택 기간 상세 |

`Prayer.category`는 `daily`(일상기도), `topics`(기도제목), `pastoral`(목회기도), `representative`(대표기도) 중 하나다.
`/prayers/current`는 선택한 카테고리에서 최신 등록 기간의 항목을 `itemOrder` 표시 순서로 소비한다.
`/prayers/archive`는 선택한 카테고리에서 최신 등록 기간을 제외한 이전 기도문을 최근 기간부터 소비한다.
`Prayer.meeting`(`{ id, title, meetingDate: 'YYYY-MM-DD' } | null`, 선택 필드)은 대표기도의 기도회(PrayerMeeting) 참조다. 대표기도만 non-null이며 `startDate=endDate=meetingDate`. `PrayerContent`는 `meeting`이 있으면 이전 목록을 `meeting.id`로 묶어 `meeting.title`·기도문 수를 표시하고, 현재/선택 상세 상단에 `meeting.title`을 표시한다. 필드가 없거나 null이면(백엔드 배포 전 응답 포함) 기존처럼 `startDate:endDate` 기간으로 묶고 첫 기도문 제목을 라벨로 쓴다.
본문은 HTML로 렌더하지 않고 `white-space: pre-line`으로 줄바꿈만 보존한다.

`/videos/:id/manifest`는 DASH MPD **전문**을 문자열로 준다(`Cache-Control: no-store`).
모든 `<BaseURL>`이 백엔드에서 이미 절대 URL(`https://youtube.lovizu.com:443/videoplayback?...`)로
치환돼 있으므로 **프론트에서 추가 치환하지 않는다.** blob URL로 만들어 shaka에 넘긴다.

`/videos/:id/stream`(단일 progressive URL)은 더 이상 재생에 쓰지 않는다 — YouTube가 muxed
포맷 제공을 끊어 오디오 폴백만 오기 때문(화면이 회색). `/videos/:id/download`는 비디오 모드
저장용 두 트랙 JSON이다(아래 mediaStore 절).

## mediaStore.ts — 비디오 모드 저장/재생 (로컬 DASH)

```ts
downloadVideoWithAudio(id, info: VideoDownloadInfo, { onProgress? }): Promise<void> // 짝 오디오 → 영상 순
buildLocalDashManifest(id): Promise<{ manifest, duration } | null>                  // 두 파일 다 있을 때만
getMediaFile(cacheKey): Promise<File | null>                                        // OPFS 저장 파일
deleteMedia(id, type?, { purge? })                                                  // 소유권 기반 삭제
isMediaCached(id, 'video')                                                          // -video + 짝 -audio 모두 있어야 true
LOCAL_MEDIA_SCHEME = 'selah-file'                                                   // BaseURL selah-file://media/<cacheKey>
```

- 저장: `/videos/:id/download` 응답으로 짝 오디오(`<id>-audio`, `ownedBy:['video']`)를 받고 영상(`<id>-video`)을 받는다.
  오디오 모드가 이미 저장한 `audio/mp4`가 있으면 재다운로드하지 않고 `'video'` 소유와 `track`만 더한다
  (크기가 `clen`과 다르면 파일의 ftyp/moov/sidx 박스를 읽어 범위를 구한다). 실패·취소 시 `deleteMedia(id,'video')`.
  `cancelDownload(id,'video')`는 짝 오디오 단계까지 취소한다. MEDIA_DOWNLOADED(type `video`)는 영상(마지막)이 끝나야 나간다.
- 재생: `AudioContext` 비디오 분기가 `buildLocalDashManifest`로 정적 MPD(오디오/비디오 AdaptationSet, `SegmentBase indexRange` +
  `Initialization range`, BaseURL `selah-file://media/<cacheKey>`)를 만들어 `loadDash()`에 넘긴다. `dashPlayer`가 `loadShaka()` 때
  `shaka.net.NetworkingEngine.registerScheme('selah-file', …)`로 등록한 플러그인이 shaka의 `Range` 헤더(`bytes=a-b`, b 포함)대로
  `File.slice()`해 돌려준다 → 네트워크·SW 없이 `<video>` 하나로 소리·화면·seek. 로컬 로드가 실패하면 이번 세션은 그 영상을 스트림으로 튼다(파일은 보존).
- 삭제 소유권: `deleteMedia(id,'video')` = 영상 삭제 + 짝 오디오의 `'video'` 소유 해제(남은 소유자 없으면 파일 삭제).
  `deleteMedia(id,'audio')` = `'audio'` 소유 해제. 손상 파일(캐시 watchdog/DECODE 에러)은 `{ purge: true }`로 소유와 무관하게 지운다.
- 용량 정책(`enforceStoragePolicy`)은 비디오 저장(영상 + 비디오 전용 짝 오디오)을 한 단위로 지우고, `excludeKey`의 영상 id 전체를 보호한다.

`/videos/:id/manifest`는 **비디오 모드 전용이 아니다.** Safari 계열은 오디오 모드에서도 이걸
받아 `<audio>`에 DASH로 로드한다(fragmented MP4를 progressive로 못 읽는 문제 — `audio.md`).

## dashPlayer.ts — shaka 래퍼

```ts
checkDashSupport(): Promise<DashSupport>                             // 'supported' | 'unsupported' | 'load-failed'
ensureDashPlayer(el: HTMLMediaElement, onError: (code, httpStatus) => void): Promise<void>  // 싱글턴 Player를 el에 attach. httpStatus는 BAD_HTTP_STATUS(1001)일 때만
isStaleUrlDashError(code, httpStatus): boolean  // 403/410 또는 상태 가려진 HTTP_ERROR(1002) → fresh 재시도 대상
loadDash(manifest: string, mimeType: string, startTime?): Promise<void>
unloadDash(): Promise<void>                                          // 재생만 내림(attach 유지)
destroyDash(): Promise<void>                                         // detach + Player 파괴
isDashAttached(el: HTMLMediaElement | null | undefined): boolean
isDashAbortError(err): boolean                                       // 7000/7001 = 정상 흐름
setDashVideoHeight(height: number): void                             // 비디오 화질 고정(360/720), 재생 중 변경 즉시 적용
```

- 화질은 `abr.restrictions`(soft)의 min=max height로 고정한다(상한만 걸면 ABR이 720↔360을 오감). 만족하는 variant가 없으면 shaka가 최저 variant로
  재생하므로 저장분(variant 1개) 재생이 깨지지 않는다. 최상위 `restrictions`로 걸면 4012로 죽는다.
  `AudioContext`가 `settingsStore.videoDownloadQuality`를 구독해 호출한다.

- `el`은 `<video>`와 `<audio>` **둘 다** 받는다. 싱글턴이 두 엘리먼트 사이를 오갈 수 있으므로
  `ensureDashPlayer`는 다른 엘리먼트에 붙어 있으면 먼저 `detach()`한다. detach가 이전
  엘리먼트의 MediaSource·`<source>` 자식·`disableRemotePlayback`을 정리하기 때문에,
  그 엘리먼트에 다시 `src`를 쓰는 progressive 경로가 살아난다.
- attach 직후 `configure({ manifest: { disableVideo: el.nodeName === 'AUDIO' } })`로
  오디오 전용을 명시한다(실측: 오디오 재생 중 네트워크 요청은 `itag=140`뿐,
  video itag 136/134/160 요청 0건).
- **`checkDashSupport()`의 `unsupported`와 `load-failed`를 뭉뚱그리면 안 된다.** 전자는 기기
  능력이라 세션 래치해도 되지만, 후자는 shaka 청크 404(배포 직후 stale index.html 등)라
  일시적이다. 래치하면 그 세션 내내 Safari 오디오가 27.8초 progressive로 되돌아간다.
  ⚠️ **재시도로는 복구되지 않는다** — ES 모듈 맵이 실패한 모듈 레코드를 문서 단위로 캐시해
  `import()`가 네트워크를 다시 타지 않는다(실측: 재생 3회 동안 청크 요청 1건, 서버에 파일을
  되돌려 놔도 마찬가지). 그래서 `reloadOnceForShakaChunk()`로 **세션당 1회 리로드**한다:
  `sessionStorage['selah-shaka-reload']` 가드 + SW `registration.update()` 후 `location.reload()`.
  HashRouter라 리로드 후 같은 페이지로 돌아온다. 리로드 후에도 실패하면 가드 때문에 다시
  리로드하지 않고 조용히 progressive로 정착한다(청크가 정말 없는 경우의 올바른 최종 상태).
  **트리거는 정상 배포 그 자체다** — 앱을 열어둔 사용자의 문서가 가리키는 옛 해시 청크가
  배포로 사라진다. 진단은 `mediaDiag`의 `dashSupport`/`dashLoadFailures`/`shakaChunkReloadTried`.
- **`isDashAttached(el)`는 정리(teardown) 진행 중도 참이다.** `destroyDash()`가 비동기이고
  그 과정에서 shaka가 엘리먼트의 `src`를 지우고 `load()`를 부르기 때문이다. 예전처럼
  플래그를 동기로 지우면 그 창에서 호출부가 물린 `src`를 뒤늦은 teardown이 빼앗아
  `play()`가 AbortError → 캐시 watchdog이 손상으로 오판 → **멀쩡한 저장 파일 삭제**.
  `destroyDash()`는 idempotent라 중복 호출은 같은 Promise를 돌려준다.
- **`isDashAttached(el)`가 참이면 밖에서 `el.src`를 쓰면 안 된다.** `unload()`는 src를 비우되
  attach는 유지하므로 src 유무로는 판별할 수 없다. `<audio>`에서 progressive로 돌아가려면
  `destroyDash()`까지 해야 한다.

## mediaUnlock.ts — iOS 제스처 언락

```ts
primeMediaElement(el: HTMLMediaElement | null | undefined): void
```

iOS WebKit은 **엘리먼트마다** "사용자 제스처 처리 중 `play()`가 한 번 호출됐는가"를 요구한다.
`AudioContext.playVideo()`는 스트림 URL/매니페스트를 `await`로 받은 **뒤에** `play()`를 부르므로
그 시점엔 제스처 태스크 밖이라 `NotAllowedError`로 막힌다(첫 탭 무음 → 두 번째 탭부터 재생).

`playVideo()`의 **첫 `await` 이전**(= 아직 제스처 태스크 안)에서 무음 WAV로 `play()`를 한 번 불러
미리 언락한다. 곧바로 `removeAttribute('src')` + `load()`로 되돌리는데, `load()`가 큐잉된
`play`/`loadedmetadata`/`durationchange` 태스크까지 취소하므로 무음 WAV의 길이가 앱 상태에
새어들지 않는다(실측 — Chrome·WebKit 모두 `emptied` 이벤트만 발생, 엘리먼트는 EMPTY로 복귀).

- `isIOS()`(`platform.ts`)로 게이트한다 — Android/데스크탑 크롬은 기존 경로 그대로.
- 옛 `src`를 무음으로 덮으므로 트랙 전환 시 이전 곡이 새어나오지 않는다.
- shaka가 소유(attach)한 엘리먼트는 건드리면 MediaSource가 깨지므로
  `dashPlayer.isDashAttached(el)`로 걸러낸다. attach 상태면 이미 앞선 재생으로 언락돼 있다.
  **`<audio>`에도 같은 가드가 필요하다** — Safari 오디오는 DASH로 재생하므로 가드가 없으면
  두 번째 곡부터 shaka가 붙은 `<audio>`에 무음 WAV를 써서 재생이 죽는다.

⚠️ **이 프라이머가 실기기 증상의 원인을 고친다는 확증은 없다.** iOS 26.5 시뮬레이터 실측에서는
프라이머 없이도 await 후 `play()`가 성공했다(WebKit 16.4+의 transient activation은 약 5초 창이라
수백 ms 갭으로 안 끊긴다). 시뮬레이터가 엘리먼트별 제약을 강제하지 않아 재현이 안 되는 것인지
원인이 딴 데 있는지는 미결이며, 판정은 아래 `PlayAttempt` 실기기 데이터로 한다.

## useBackgroundAudioHandoff.ts — 비디오 모드 백그라운드 오디오 핸드오프

AudioContext 전용 훅. 비디오 모드에서 숨김/잠금 시 `<audio>`로 이어 듣고 복귀 시 `<video>`로 되돌린다.
반환: `onVideoLoaded(id, startPos, autoPlay): boolean`(true면 호출자는 `<video>`를 재생하지 않는다),
`discardPrepared()`, `reset()`. 동작·불변식은 [`audio.md` 백그라운드 오디오 핸드오프](./audio.md#비디오-모드-백그라운드-오디오-핸드오프).

## mediaDiag.ts — `PlayAttempt` (첫 play() 시도 기록)

`setLastPlayAttempt()`가 `playVideo()`의 세 재생 경로(`cache`/`stream`/`dash`)에서
**호출 직전(pending) + settle 후(결과)** 두 번 기록한다. `MediaDebugOverlay`(`?debug=1` 또는
`localStorage['selah-debug']='1'`)와 `toText()` 리포트에 노출된다.

`ok` 3-상태가 핵심이다 — 이걸 구분 못 하면 원인을 못 좁힌다:

| `ok` | 의미 | 다음에 볼 것 |
|---|---|---|
| `false` + `errorName='NotAllowedError'` | 자동재생/제스처 정책에 막힘 | `userActivation`, `primed` |
| **`null` (pending)** | promise가 안 끝남 = **재생이 시작조차 못 함**(정책 문제 아님) | `readyState`, `networkState` |
| `true` | play() 통과. 그래도 무음이면 정책 문제가 아니다 | 출력/버퍼링 쪽 |

`play()`의 promise는 실제 재생이 시작돼야 resolve되므로, 버퍼링에 걸리면 **영원히 pending**이다.
같이 남기는 값: `readyState` `networkState` `mediaErrorCode` `userActivation` `primed`
`isPwa` `iosStandalone`(`navigator.standalone`) `iosVersion`(`platform.iosVersion()` — 진단 전용,
**분기 판정에 쓰지 말 것**).

## selahMenu.ts — 세션 유틸

```ts
// sessionStorage 키: 'selah-menu'
setSelahMenu(path: string)
getSelahMenu(): string | null
clearSelahMenu()
```

현재 메뉴 경로를 세션 스토리지에 임시 저장하는 유틸.

## hymnPlaylists.ts — 찬송 플레이리스트 조회·재생 훅

`HymnPage`와 홈 `HomeHymnTile`이 공유한다 (같은 queryKey → 같은 React Query 캐시).

```ts
useGridLimit(): number                                   // 화면 폭별 4/6/8 (resize 추적)
usePlaylists(limit, excludeTemp)                         // GET /playlists, queryKey ['playlists', limit, excludeTemp]
useRecentPlaylist(limit, excludeTemp)                    // GET /playlists/recent, queryKey ['playlists-recent', limit, excludeTemp]
usePlayHymn(): (v: HymnVideo, playlist?: HymnPlaylist) => void
useFestivals()                                           // GET /festivals, queryKey ['festivals']
useFestival(year?)                                       // GET /festivals/:year, queryKey ['festivals', year]
toFestivalPlaylist(festival): HymnPlaylist               // id 'festival-{year}', 큐 = 그해 전체(응답 순서)
type HymnVideo, HymnPlaylist
```

- 두 조회 훅은 localStorage(`home-playlists-cache-v2-{our-church|all}`, `home-recent-playlist-cache-v2-{our-church|all}`)에 마지막 응답을 저장해 `initialData`로 쓰고, 오프라인/요청 실패 시 그 값으로 fallback한다.
- `usePlayHymn`: 라이브 → 앱 안 유튜브 IFrame 오버레이(`openLiveVideo`) / `setSelahMenu('/hymn')` / 이미 재생 중이면 `/player/:id` 이동만 / `playlist`를 넘기면 재생 가능 항목으로 큐 교체(`id === 'recent'`면 보이는 영상만) 후 `playVideo(autoPlay: autoPlayOnDetail)` → `/player/:id`. `playlist` 생략(검색 결과)은 큐를 건드리지 않는다.
- `toFestivalPlaylist`: 카드 표시용 `videos`는 `hymnTitle = festivalTeam`, `title = "{year} 시편찬양제"`로 바꾸고, 큐용 `playlists`는 원본 영상(원 제목) 그대로.

## kakaoShare.ts — 카카오톡 공유

카카오 JS SDK(`index.html` 스크립트) + `VITE_KAKAO_JS_KEY`. 카카오는 콘솔 등록 도메인 링크만 허용 → 모든 링크는 `https://selah.day` 기준.

- `shareSongToKakao` / `shareSermonToKakao`: **셀라 공유** — `selah.day/#/player/:id`(설교·독서는 `playerBase`) feed 템플릿.
- `shareYoutubeToKakao({ youtubeId, title })`: **유튜브 공유** — 링크는 `selah.day/yt.html?v=<id>`(정적 리다이렉트 페이지, `public/yt.html`) → `youtube.com/watch?v=<id>`. 설명에 `youtu.be/<id>` 표시.
- `isShareableYoutubeId`: 11자 YouTube ID 형식 검사. `PlayerPage`는 `!isSecret && isShareableYoutubeId(youtubeId)`일 때만 `ShareSheet`(셀라/유튜브 택일)를 띄우고, 아니면 바로 셀라 공유.

## currentPrayer.ts — 지금의 기도

일상 기도문(`daily`)에서 현재 시각·직업에 맞는 **한 단락만** 고른다. 기도문 전체를 보여주지 않는다.

```ts
type PrayerSlot = { title: string; body: string; section: number }  // section = 일상기도 번호(1~5), 홈 링크가 ?open=<section>으로 사용
selectCurrentPrayer(content: string, now: Date, occupation: Occupation | null): PrayerSlot | null  // 순수 함수
useCurrentPrayer(): { slot: PrayerSlot | null; isLoading: boolean }
```

- 훅은 `getCurrentPrayers('daily')`, queryKey `['prayers','current','daily']`(PrayerContent·홈 `HomeNowPrayer`와 같은 캐시)를 쓰고, 같은 정렬(startDate desc → endDate desc → itemOrder)의 첫 항목을 고른다. 60초 간격 + 탭 복귀(`visibilitychange`) 시 재평가하고 `occupation` 변경에 반응한다.
- 파싱: `^\d+\.\s+제목` 줄이 섹션, 줄 전체가 괄호인 줄(`(식사후)` 등)이 하위 라벨. 섹션은 제목 키워드(공백 무시) 우선, 없으면 번호로 찾고, 라벨도 공백 무시로 비교한다.
- 출력: `title` = 번호·괄호 제거한 섹션 제목, `body` = 선택 단락에서 괄호 구간을 정규식(`/\s*[(（][^()（）]*[)）]/g`, 중첩은 반복)으로 모두 지운 뒤 줄 trim·빈 줄 연속 축약.
- 폴백: 하위 라벨을 못 찾으면 섹션 전체, 섹션을 못 찾으면 `null`(호출부가 숨김).

시간 규칙 (기기 로컬 시각, 분 단위):

| 구간 | 섹션 / 하위 |
|------|-------------|
| 일 00:00–16:59 | 5 주일을 위한 기도 / 주일을 시작하는 기도 |
| 일 17:00 – 월 03:59 | 5 주일을 위한 기도 / 주일을 마치는 기도 (17:00 정각부터 마치는 기도) |
| 그 외 04:00–07:00 | 1 하루를 시작하는 기도 |
| 07:01–12:00, 14:01–19:00 | 3 일과를 시작하는 기도 / 직업(미설정=직장인) |
| 12:01–14:00 | 2 식사 기도 / 간단한 기도만 |
| 19:01–03:59 | 4 하루를 마치는 기도 (토요일 밤 포함) |

검증: `node scripts/verify-current-prayer.mjs` (로컬 백엔드 `GET /prayers/current?category=daily` 실데이터 + vite `ssrLoadModule`로 TS 로드, 경계 시각 × 직업).

## liveVideo.ts — 방송중(`isLive`) 영상

- `isLiveVideo(isLive)`, `isSecretVideo`, `isPlayableInQueue`(방송중·비공개는 큐 재생 제외), `youtubeWatchUrl(id)`.
- `openLiveVideo(video)`: 방송중이면 `liveVideoStore.open()` → `LiveVideoOverlay`가 유튜브 공식 IFrame 플레이어로 띄우고 true. 아니면 false(호출부가 평소대로 재생). 예전 `openLiveVideoInNewTab`(유튜브 새 탭)을 대체. 목록·검색·최근·큐·미니플레이어·플레이어 이전/다음 등 모든 재생 진입점이 이걸 먼저 부른다.

## youtubeIframeApi.ts — 유튜브 IFrame Player API 로더

- `loadYouTubeIframeApi()`: `https://www.youtube.com/iframe_api`를 한 번만 넣고 `onYouTubeIframeAPIReady` 뒤 `window.YT` resolve. 스크립트 실패 시 reject(다음 호출에서 재시도). 최소 타입(`YTNamespace`, `YTPlayer`) 포함.
- 참고: https://developers.google.com/youtube/iframe_api_reference

## 주의

- `VITE_API_BASE_URL` 미설정 시 두 클라이언트 모두 동일한 AWS 엔드포인트 사용
- 로컬 개발: Vite proxy `/api` → `http://localhost:3000` (인증 없는 api.ts는 proxy 통해 호출 가능)
- adminApi는 `withCredentials: true` 필수 (refresh token이 httpOnly cookie)
