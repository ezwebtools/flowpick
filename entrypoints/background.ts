import { detectMediaFromUrl, detectMediaFromContentType, detectMedia, detectDoc, type MediaCategory } from '../utils/detect'
import { loadAllTabData, saveTabList, deleteTabList, loadPageSessions, savePageSessions, type MediaEntry } from '../utils/storage'
import { loadSettings, saveSettings, isFormatAllowed, isSizeAllowed, isDomainExcluded, getFormatGroup, type Settings, createDefaultSettings } from '../utils/settings'
import { parseM3U8Manifest, parseDashManifest } from '../utils/stream-parser'
import type { MetadataBatchItem, MetadataBatchRequest, MetadataBatchResult } from './popup/types'
import type { PlatformMediaTask } from '../utils/platform-media'
import { PageSessions, pageIdentity, type PageContext } from '../utils/page-session'
import { removeResourceDownloads } from '../utils/download-job'
import { removeImageZipJob } from '../utils/image-zip'
import { waitForNativeDownload } from '../utils/native-download'
import { isFirefoxFamily } from '../utils/recording-support'
import { createRecordingSessionStore } from '../utils/recording-session-store'
import { SITE_ORIGIN } from '../utils/site'
import { openDownloadQueue, readDownloadQueue, removeDownloadQueue } from '../utils/download-queue'
import { mayCaptureRequestHeaders } from '../utils/privacy'
import { containerProbeFormat, probeContainerHeader, HEADER_WINDOW_BYTES, TAIL_WINDOW_BYTES, MAX_FOLLOW_UP_BYTES, type HeaderMetadata } from '../utils/media-header'
import { ProxyContextGate } from '../utils/proxy-context-gate'
import { allowsSiteRuntimeMessage, proxyRequestKey } from '../utils/site-bridge'
import { createMediaPlayerTabs } from '../utils/media-player-tabs'
import { normalizeInstagramMediaUrl } from '../utils/instagram-media'
import { isAllowedInstagramMediaUrl, instagramTrackIdentity } from '../utils/instagram-player'
import { createSniffControl, normalIconPath, pageMenuLabelFor, pausedIconPath, globalMenuLabelKey } from '../utils/sniff-control'

const metadataBatchControllers = new Map<string, AbortController>()
const proxyContexts = new ProxyContextGate()

// Signed stream URLs are refreshed frequently while still identifying the
// same manifest. Keep stable query parameters (quality, language, etc.) but
// ignore authentication material so an expired URL cannot remain as a second
// card beside its refreshed replacement.
const VOLATILE_STREAM_QUERY_KEYS = new Set([
  'authkey', 'token', 'accesstoken', 'hdnts', 'hdnea',
  'expires', 'expire', 'expiration', 'exp',
  'signature', 'sig', 'sign', 'wssecret', 'wstime',
  'txsecret', 'txtime', 'policy', 'keypairid', 'gda',
])

function getStreamResourceIdentity(url: string, format: string): string | null {
  const normalizedFormat = format.toLowerCase()
  if (normalizedFormat !== 'm3u8' && normalizedFormat !== 'mpd') return null
  try {
    const parsed = new URL(url)
    parsed.hash = ''
    const volatileNames = [...parsed.searchParams.keys()].filter((name) => {
      const normalized = name.toLowerCase().replace(/[-_]/g, '')
      return VOLATILE_STREAM_QUERY_KEYS.has(normalized) || normalized.startsWith('xamz')
    })
    for (const name of volatileNames) parsed.searchParams.delete(name)
    parsed.searchParams.sort()
    return `${normalizedFormat}:${parsed.toString()}`
  } catch {
    return null
  }
}

async function fetchContentLength(url: string, requestHeaders?: Record<string, string>, signal?: AbortSignal): Promise<{ ok: boolean; size: number | null; error?: string }> {
  const headers: Record<string, string> = {}
  if (requestHeaders && typeof requestHeaders === 'object') {
    for (const [key, value] of Object.entries(requestHeaders)) {
      const normalized = key.toLowerCase()
      if (normalized === 'referer' || normalized === 'origin' || normalized === 'cookie' || normalized === 'user-agent') {
        headers[key] = value
      }
    }
  }
  const parseContentRange = (value: string | null): number | null => {
    if (!value) return null
    const match = value.match(/\/(\d+)$/)
    return match ? parseInt(match[1], 10) : null
  }
  try {
    const headResponse = await fetch(url, { method: 'HEAD', headers, credentials: 'omit', cache: 'no-store', signal })
    if (headResponse.ok) {
      const contentLength = headResponse.headers.get('content-length')
      if (contentLength) return { ok: true, size: parseInt(contentLength, 10) }
      const contentRange = parseContentRange(headResponse.headers.get('content-range'))
      if (contentRange) return { ok: true, size: contentRange }
    }
    const rangeResponse = await fetch(url, {
      method: 'GET',
      headers: { ...headers, Range: 'bytes=0-0' },
      credentials: 'omit',
      cache: 'no-store',
      signal,
    })
    if (rangeResponse.status === 206) {
      const contentRange = parseContentRange(rangeResponse.headers.get('content-range'))
      if (contentRange) return { ok: true, size: contentRange }
    }
    const contentLength = rangeResponse.headers.get('content-length')
    if (contentLength && rangeResponse.status === 200) {
      return { ok: true, size: parseInt(contentLength, 10) }
    }
    try { await rangeResponse.body?.cancel() } catch {}
    return { ok: true, size: null }
  } catch (error) {
    return { ok: false, size: null, error: (error as Error).message }
  }
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await worker(items[index])
    }
  }))
  return results
}

/** Only these headers matter for a container read; credentials never go out. */
function headerProbeHeaders(requestHeaders?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {}
  if (!requestHeaders || typeof requestHeaders !== 'object') return headers
  for (const [key, value] of Object.entries(requestHeaders)) {
    const normalized = key.toLowerCase()
    if (normalized === 'referer' || normalized === 'origin' || normalized === 'cookie' || normalized === 'user-agent') {
      headers[key] = value
    }
  }
  return headers
}

/**
 * Fetch one byte window without downloading the file.
 *
 * Servers that ignore `Range` answer 200 with the whole body, so the caller is
 * handed the response and decides how much to read; `arrayBuffer()` on such a
 * response would pull the entire clip.
 */
async function fetchByteWindow(
  url: string,
  start: number,
  end: number,
  requestHeaders: Record<string, string>,
  signal: AbortSignal,
): Promise<{ ok: boolean; bytes?: Uint8Array; totalSize?: number; error?: string }> {
  try {
    const response = await fetch(url, {
      headers: { ...requestHeaders, Range: `bytes=${start}-${end}` },
      credentials: 'omit',
      cache: 'no-store',
      signal,
    })
    if (!response.ok && response.status !== 206) {
      try { await response.body?.cancel() } catch {}
      return { ok: false, error: `HTTP ${response.status}` }
    }
    // A 200 means the range was ignored; bail out before reading a whole movie.
    if (response.status !== 206) {
      try { await response.body?.cancel() } catch {}
      return { ok: false, error: 'range-unsupported' }
    }
    const totalSize = (() => {
      const match = (response.headers.get('content-range') || '').match(/\/(\d+)\s*$/)
      return match ? parseInt(match[1]!, 10) : undefined
    })()
    const buffer = await response.arrayBuffer()
    if (signal.aborted) return { ok: false, error: 'aborted' }
    return { ok: true, bytes: new Uint8Array(buffer), totalSize }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}

/**
 * Read duration and dimensions straight out of the container header.
 *
 * This replaces the renderer-side `<video preload="metadata">` probe for the
 * formats that encode the answer in the file itself. It costs 128 KiB instead of
 * a media pipeline, needs no DOM, and — unlike a card in the panel — survives
 * the panel closing.
 *
 * The ranged response also reports the file's total length, so one request can
 * fill in `size` as well when the sniffer missed the original headers.
 */
async function probeMediaHeader(
  url: string,
  format: string,
  requestHeaders: Record<string, string>,
  signal: AbortSignal,
): Promise<{ metadata: HeaderMetadata; totalSize?: number } | null> {
  const kind = containerProbeFormat(format)
  if (!kind) return null

  const head = await fetchByteWindow(url, 0, HEADER_WINDOW_BYTES - 1, requestHeaders, signal)
  if (!head.ok || !head.bytes) return null
  let verdict = probeContainerHeader(head.bytes, format, 0, 'head')
  if (verdict.kind === 'found') {
    return hasValues(verdict.metadata) ? { metadata: verdict.metadata, totalSize: head.totalSize } : null
  }

  // `moov` before `mdat` but larger than the first window: fetch just that box.
  if (verdict.kind === 'need-range') {
    const length = Math.min(verdict.end - verdict.start, MAX_FOLLOW_UP_BYTES)
    if (length <= 0) return null
    const span = await fetchByteWindow(url, verdict.start, verdict.start + length - 1, requestHeaders, signal)
    if (!span.ok || !span.bytes) return null
    const spanVerdict = probeContainerHeader(span.bytes, format, verdict.start, 'head')
    if (spanVerdict.kind !== 'found' || !hasValues(spanVerdict.metadata)) return null
    return { metadata: spanVerdict.metadata, totalSize: head.totalSize ?? span.totalSize }
  }

  // `moov` sits after `mdat`: jump to the tail and look for it there.
  if (verdict.kind === 'need-tail' && kind === 'iso-bmff') {
    const total = head.totalSize
    if (!total) return null
    // A file smaller than the window is already fully in hand — rescanning the
    // same bytes as a tail costs nothing and saves a pointless second request.
    if (total <= HEADER_WINDOW_BYTES && head.bytes.length >= total) {
      const wholeVerdict = probeContainerHeader(head.bytes, format, 0, 'tail')
      if (wholeVerdict.kind !== 'found' || !hasValues(wholeVerdict.metadata)) return null
      return { metadata: wholeVerdict.metadata, totalSize: total }
    }
    const tailStart = Math.max(0, total - TAIL_WINDOW_BYTES)
    const tail = await fetchByteWindow(url, tailStart, total - 1, requestHeaders, signal)
    if (!tail.ok || !tail.bytes) return null
    const tailVerdict = probeContainerHeader(tail.bytes, format, tailStart, 'tail')
    if (tailVerdict.kind !== 'found' || !hasValues(tailVerdict.metadata)) return null
    return { metadata: tailVerdict.metadata, totalSize: total }
  }
  return null
}

function hasValues(metadata: HeaderMetadata): boolean {
  return metadata.duration !== undefined || (metadata.width !== undefined && metadata.height !== undefined)
}

export default defineBackground(() => {
  const mediaPlayerTabs = createMediaPlayerTabs(browser)
  browser.tabs.onRemoved.addListener(tabId => { void mediaPlayerTabs.remove(tabId).catch(() => {}) })
  const chromeGlobal = (globalThis as any).chrome
  const nativeBrowser = (globalThis as any).browser
  const isFirefox = !!(nativeBrowser?.sidebarAction)
  const userAgent = (globalThis as any).navigator?.userAgent ?? ''
  const isMobileBrowser = /Android|iPhone|iPad|iPod/i.test(userAgent)
  // Firefox only accepts requestHeaders for onSendHeaders; Chromium also
  // supports extraHeaders.
  const sendHeadersExtraInfo = isFirefox
    ? ['requestHeaders']
    : ['requestHeaders', 'extraHeaders']
  // Chromium desktop uses Side Panel; browsers without a complete API retain
  // the popup fallback below.
  const supportsChromeSidepanel =
    !isFirefox &&
    !isMobileBrowser &&
    !!chromeGlobal?.sidePanel &&
    typeof chromeGlobal.sidePanel.setOptions === 'function' &&
    typeof chromeGlobal.sidePanel.open === 'function'
  const supportsFirefoxSidebar = isFirefox && !isMobileBrowser

  // Track open sidepanel ports per tab: tabId → Port（外层声明，供 isUiListening 等共用）
  const sidePanelPorts = new Map<number, any>()

  if (supportsChromeSidepanel) {
    const canOpenSidepanel = typeof chromeGlobal.sidePanel.open === 'function'
    const canSetOptions = typeof chromeGlobal.sidePanel.setOptions === 'function'

    if (canOpenSidepanel) {
      if (canSetOptions) {
        try { chromeGlobal.sidePanel.setOptions({ path: 'sidepanel.html', enabled: false }) } catch {}
      }
      chromeGlobal.action.setPopup({ popup: '' })

      // Track whether the sidepanel has confirmed it opened (via SIDEPANEL_OPENED message)
      let sidePanelReady = false

      browser.runtime.onConnect.addListener((port) => {
        if (port.name !== 'sidepanel') return
        let registeredTabId: number | undefined

        port.onMessage.addListener((msg: any) => {
          if (msg?.type === 'SIDEPANEL_TAB_ID' && typeof msg.tabId === 'number') {
            registeredTabId = msg.tabId
            sidePanelPorts.set(msg.tabId, port)
          }
        })

        port.onDisconnect.addListener(() => {
          if (registeredTabId !== undefined) {
            sidePanelPorts.delete(registeredTabId)
          }
        })
      })

      browser.runtime.onMessage.addListener((msg: any) => {
        if (msg.type === 'SIDEPANEL_OPENED') {
          sidePanelReady = true
        }
      })

      browser.action.onClicked.addListener((tab) => {
        if (tab.id !== undefined) {
          const existingPort = sidePanelPorts.get(tab.id)
          if (existingPort) {
            // A Chromium Side Panel is not a popup window: window.close() in
            // the panel document does not reliably hide it. Disable it for
            // this tab through the owning API so a second toolbar click is a
            // genuine toggle.
            sidebarClosedTabs.add(tab.id)
            sidePanelPorts.delete(tab.id)
            if (canSetOptions) {
              try { chromeGlobal.sidePanel.setOptions({ tabId: tab.id, enabled: false }).catch(() => {}) } catch {}
            }
            return
          }

          sidebarClosedTabs.delete(tab.id)
          sidePanelReady = false
          if (canSetOptions) {
            // Do not await here: sidePanel.open must stay on the synchronous
            // action-click user-gesture stack in Chromium.
            try { chromeGlobal.sidePanel.setOptions({ tabId: tab.id, path: 'sidepanel.html', enabled: true }).catch(() => {}) } catch {}
          }

          let fellBack = false
          const fallbackToPopup = async () => {
            if (fellBack) return
            fellBack = true
            if (typeof chromeGlobal.action.openPopup === 'function') {
              // Wait until the popup is configured; opening it immediately
              // after setPopup can still target the old empty popup.
              try {
                await chromeGlobal.action.setPopup({ popup: 'popup.html' })
                await chromeGlobal.action.openPopup()
              } catch {}
            } else {
              try { await chromeGlobal.action.setPopup({ popup: 'popup.html' }) } catch {}
            }
          }

          try {
            const result = chromeGlobal.sidePanel.open({ tabId: tab.id })
            if (result && typeof result.then === 'function') {
              result.catch((e: any) => {
                console.warn('Failed to open sidepanel:', e)
                fallbackToPopup()
              })
              // Timeout: if sidepanel hasn't confirmed it loaded within 2s, fall back
              setTimeout(() => {
                if (!sidePanelReady && !fellBack) {
                  fallbackToPopup()
                }
              }, 2000)
            } else {
              // open() didn't return a promise — sidepanel not truly supported
              fallbackToPopup()
            }
          } catch (e) {
            console.warn('Failed to open sidepanel:', e)
            fallbackToPopup()
          }
        }
      })
    } else {
      chromeGlobal.action.setPopup({ popup: 'popup.html' })
    }
  } else if (supportsFirefoxSidebar) {
    const browserAction = nativeBrowser.browserAction || nativeBrowser.action
    browserAction.setPopup({ popup: '' })

    let firefoxSidebarOpen = false

    browser.runtime.onConnect.addListener((port) => {
      if (port.name !== 'sidepanel') return
      firefoxSidebarOpen = true
      port.onMessage.addListener((msg: any) => {
        if (msg?.type === 'SIDEPANEL_CLOSE_REQUEST') firefoxSidebarOpen = false
      })
      port.onDisconnect.addListener(() => {
        firefoxSidebarOpen = false
      })
    })

    browserAction.onClicked.addListener(async () => {
      try {
        if (firefoxSidebarOpen) {
          await nativeBrowser.sidebarAction.close()
        } else {
          await nativeBrowser.sidebarAction.open()
        }
      } catch (e) {
        console.warn('Failed to toggle sidebar:', e)
      }
    })
  } else {
    if (chromeGlobal?.action?.setPopup) {
      chromeGlobal.action.setPopup({ popup: 'popup.html' })
    }
    if (isFirefox && nativeBrowser?.browserAction?.setPopup) {
      nativeBrowser.browserAction.setPopup({ popup: 'popup.html' }).catch?.(() => {})
    }
  }

  browser.runtime.onInstalled.addListener((details) => {
    if (details.reason === 'install' || details.reason === 'update') {
      const welcomeUrl = browser.runtime.getURL('/welcome.html' as any)
      browser.tabs.create({ url: welcomeUrl })
    }
    // Menus are re-created on update as well as install: an update that adds a
    // menu would otherwise leave existing profiles without it.
    ensureSniffMenus()
  })

  browser.runtime.onStartup.addListener(() => {
    ensureSniffMenus()
  })

  // Both menus are also wired up here, outside any lifecycle event. A menu only
  // created in `onInstalled` vanishes when the profile is loaded without one
  // (dev reload, Firefox restart), which would silently remove the feature.
  const menuSubscriber = (onClick: (info: any) => void) => {
    const menus = (browser as any).menus || (browser as any).contextMenus
    if (typeof menus?.onClicked?.addListener === 'function') menus.onClicked.addListener(onClick)
    return menus
  }
  menuSubscriber((info: any) => { void handleSniffMenuClick(info) })
  browser.tabs.onActivated.addListener(({ tabId }) => { void syncSniffMenus(tabId) })
  browser.windows.onFocusChanged.addListener(() => { void syncSniffMenus() })

  // Uninstall feedback points at this project, not at the upstream fork the
  // extension was originally forked from.
  browser.runtime.setUninstallURL('https://github.com/ezwebtools/flowpick/discussions')

  const tabMap = new Map<number, Map<string, MediaEntry>>()
  function removeLegacyTwitterVirtualGroups(mediaMap: Map<string, MediaEntry>): boolean {
    let changed = false
    for (const [url, entry] of mediaMap) {
      if (url.startsWith('vid_grp_twitter_') || entry.groupMasterId?.startsWith('vid_grp_twitter_')) {
        mediaMap.delete(url)
        changed = true
      }
    }
    return changed
  }
  // Bilibili DASH URLs are handled by a virtual task; generic request sniffing
  // must not later turn its fMP4 tracks back into standalone cards.
  const bilibiliManagedUrls = new Map<number, Set<string>>()
  // Provider adapters can replace noisy network-level entries with a curated
  // set of variants without becoming coupled to the generic sniffer.
  const platformManagedUrls = new Map<number, Set<string>>()
  const platformTaskPriorities = new Map<number, Map<string, number>>()
  const douyinMediaMetadata = new Map<number, Map<string, { title?: string; coverUrl?: string; duration?: number }>>()
  // Native <video> preloads do not pass through the page's fetch/XHR hook.
  // Keep their short-lived playback-token relation in the background too.
  const douyinNativeTracks = new Map<number, Map<string, Array<{ url: string; role: 'video' | 'audio'; at: number }>>>()
  const tabPageUrls = new Map<number, string>()
  // Each top-level navigation gets a new session. Results from an older page
  // must never be allowed to repopulate the current page's media list.
  // 跟踪每个 tab 当前的网页标题（用于资源嗅探时记录"当时"的标题）
  const tabPageTitles = new Map<number, string>()

  // ts/.m4s 分片关联 master 用的前缀索引（按 tab 分桶）。
  // 把原来 addMedia 中对整个 mediaMap 的 O(N) 线性扫描替换为 O(1) Map 查找。
  // 结构：tabId → (prefix → masterUrl)，prefix = masterUrl 截到最后一个 '/' 的前缀。
  // 用版本号做失效：mediaMap 重建（如清空、tab 关闭）时 bump 版本，索引作废重建。
  const masterPrefixIndex = new Map<number, { version: number; map: Map<string, string[]> }>()
  // Per-tab "stop detecting" switch, plus a global one above it. They are kept
  // apart on purpose: resuming everything must not quietly resume a tab the user
  // paused deliberately, and resuming one tab must not switch the extension back
  // on everywhere. utils/sniff-control.ts owns the truth; this file only wires
  // it to storage, the toolbar and the context menus.
  const sniffControl = createSniffControl()
  // Deliberately its own storage key rather than a field in Settings: the
  // settings screen has a "reset" button, and resetting preferences must not
  // silently re-enable detection that the user switched off from the toolbar.
  const GLOBAL_PAUSE_KEY = 'ext_globalPaused'
  let sniffMenuPageId: string | number | undefined
  let sniffMenuActionId: string | number | undefined

  // Entries the user removed by hand. Without this, the very next response
  // header for the same URL would put the row straight back and the delete
  // would look broken. Cleared when the page navigates, since a fresh document
  // is a fresh set of resources the user has not judged yet.
  const dismissedMedia = new Map<number, Set<string>>()

  // ── Container-header metadata queue ─────────────────────────────────
  // Duration and dimensions for a plain MP4/WebM live in the first (or last)
  // 128 KiB of the file, so the worker can read them without a DOM. This queue
  // is deliberately conservative: it only ever touches formats it can parse,
  // it stops after a single failed probe per URL, and it drains at 2 at a time
  // so a page that just dumped 80 clips does not turn into a burst of requests.
  const headerProbeQueue: Array<{ tabId: number; url: string }> = []
  const headerProbeQueued = new Map<number, Set<string>>()
  const headerProbeDone = new Map<number, Set<string>>()
  const headerProbeFailed = new Map<number, Set<string>>()
  const headerProbeControllers = new Map<number, AbortController>()
  const HEADER_PROBE_CONCURRENCY = 2
  const HEADER_PROBE_PER_TAB_MAX = 120
  let headerProbeActive = 0
  const tabMediaVersion = new Map<number, number>()
  function bumpTabVersion(tabId: number) {
    tabMediaVersion.set(tabId, (tabMediaVersion.get(tabId) ?? 0) + 1)
  }
  // 构建指定 tab 的 master 前缀索引（懒构建，版本号变化时重建）
  function getMasterPrefixIndex(tabId: number, mediaMap: Map<string, MediaEntry>): Map<string, string[]> {
    const curVersion = tabMediaVersion.get(tabId) ?? 0
    let entry = masterPrefixIndex.get(tabId)
    if (!entry || entry.version !== curVersion) {
      // 重建：扫描一次 mediaMap，按 prefix 分桶
      const map = new Map<string, string[]>()
      for (const [mUrl, mEntry] of mediaMap) {
        if (mEntry.format === 'm3u8' && (mEntry.groupRole === 'master' || !mEntry.groupRole)) {
          const prefix = mUrl.substring(0, mUrl.lastIndexOf('/') + 1)
          if (!prefix) continue
          let arr = map.get(prefix)
          if (!arr) { arr = []; map.set(prefix, arr) }
          arr.push(mUrl)
        }
      }
      entry = { version: curVersion, map }
      masterPrefixIndex.set(tabId, entry)
    }
    return entry.map
  }
  // 给定分片 url，在索引中找前缀最长匹配的 master。
  // 从 segUrl 自身目录逐级向上回退，第一个命中的即为最长前缀匹配（O(路径深度) ≈ O(1)）
  function findMasterBySegmentUrl(tabId: number, mediaMap: Map<string, MediaEntry>, segUrl: string): string | undefined {
    const index = getMasterPrefixIndex(tabId, mediaMap)
    if (index.size === 0) return undefined
    let probe = segUrl.substring(0, segUrl.lastIndexOf('/') + 1)
    while (probe) {
      const arr = index.get(probe)
      if (arr && arr.length > 0) return arr[0]
      // 向上一级目录
      const idx = probe.lastIndexOf('/', probe.length - 2)
      if (idx < 0) break
      probe = probe.substring(0, idx + 1)
    }
    return undefined
  }
  const sidebarClosedTabs = new Set<number>()
  let isDataLoaded = false
  const pendingMessages: Array<{msg: any, sender: any, sendResponse: (response?: any) => void}> = []

  // 跟踪哪些 tab 有 UI（popup/sidepanel）在监听。popup 关闭时无显式通知，
  // 用 GET_LIST 请求的时间戳判定：90s 内有请求视为活跃。sidepanel 由
  // sidePanelPorts 显式跟踪。broadcastDebounced 仅在 UI 活跃时才序列化
  // 全量 list，避免后台嗅探（popup 未开）时的高频无意义序列化开销。
  const uiListeningTabs = new Map<number, number>()
  const UI_LISTENING_TTL = 90_000
  function isUiListening(tabId: number): boolean {
    if (sidePanelPorts.has(tabId)) return true
    const ts = uiListeningTabs.get(tabId)
    if (ts === undefined) return false
    if (Date.now() - ts > UI_LISTENING_TTL) {
      uiListeningTabs.delete(tabId)
      return false
    }
    return true
  }

  interface DownloadSession {
    url: string
    format: string
    filename: string
    sourceUrl: string
    requestHeaders?: Record<string, string>
    audioUrl?: string
  }
  const pendingDownloads = new Map<number, DownloadSession>()

  // ── Download completion tracking ────────────────────────────────────
  // `downloads.download()` resolving only means "started". Without a listener
  // the extension had no idea whether a save succeeded, so the one moment the
  // user most wants confirmation was silent. These ids are the ones this worker
  // started; anything else (a browser-initiated save) is deliberately ignored.
  const trackedDownloadIds = new Set<number>()
  const TRACKED_DOWNLOADS_MAX = 200
  function trackDownload(id: number) {
    if (!Number.isInteger(id)) return
    trackedDownloadIds.add(id)
    if (trackedDownloadIds.size > TRACKED_DOWNLOADS_MAX) {
      const oldest = trackedDownloadIds.values().next().value
      if (oldest !== undefined) trackedDownloadIds.delete(oldest)
    }
  }
  /** Is a panel currently attached, i.e. would it see an inline toast? */
  function isAnyPanelOpen(): boolean {
    if (sidePanelPorts.size > 0) return true
    const now = Date.now()
    for (const [tabId, at] of uiListeningTabs) {
      if (now - at <= UI_LISTENING_TTL) return true
      uiListeningTabs.delete(tabId)
    }
    return false
  }
  function downloadMessage(key: 'downloadCompleteTitle' | 'downloadCompleteBody' | 'downloadFailedTitle' | 'downloadFailedBody'): string {
    // These four live in public/_locales/<code>/messages.json because the worker
    // has no access to the popup's i18n bundle. A missing entry degrades to the
    // key itself rather than throwing inside a download callback.
    return browser.i18n.getMessage(key) || key
  }
  browser.downloads.onChanged.addListener(delta => {
    if (!trackedDownloadIds.has(delta.id)) return
    const state = delta.state?.current
    if (state !== 'complete' && state !== 'interrupted') return
    trackedDownloadIds.delete(delta.id as unknown as number)
    const failed = state === 'interrupted'
    // A visible panel gets an inline toast; a closed panel gets a system
    // notification. Asking which one is happening is more reliable than firing
    // both and hoping the message has no receiver.
    const panelOpen = isAnyPanelOpen()
    if (panelOpen) {
      browser.runtime.sendMessage({ type: 'DOWNLOAD_STATE_CHANGED', id: delta.id, state })
        .catch(() => undefined)
      return
    }
    browser.downloads.search({ id: delta.id }).then(([item]) => {
      const name = item?.filename ? item.filename.split(/[\\/]/).pop() : ''
      return browser.notifications.create(`flowpick-download-${delta.id}`, {
        type: 'basic',
        iconUrl: browser.runtime.getURL('/icon/128.png'),
        title: downloadMessage(failed ? 'downloadFailedTitle' : 'downloadCompleteTitle'),
        message: failed
          ? (item?.error ? String(item.error) : downloadMessage('downloadFailedBody'))
          : (name || downloadMessage('downloadCompleteBody')),
      })
    }).catch(() => undefined)
  })

  /** Last path segment, extension repaired from the detected format. */
  function filenameFromUrl(url: string, format: string): string {
    let name = ''
    try {
      name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '')
    } catch { /* opaque URLs (data:, mse://) keep the fallback name */ }
    name = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim()
    if (!name) name = `flowpick-${Date.now().toString(36)}`
    const ext = format.replace(/^\./, '').toLowerCase()
    if (ext && !name.toLowerCase().endsWith(`.${ext}`)) {
      const dot = name.lastIndexOf('.')
      if (dot > 0 && dot > name.length - 8) name = name.slice(0, dot)
      name = `${name}.${ext}`
    }
    return name
  }
  type RecordingMode = 'mse' | 'msr'
  interface RecordingSession {
    id: string
    mode: RecordingMode
    sourceTabId: number
    targetTabId: number
    sourceTitle: string
    createdAt: number
    active: boolean
    cancelled: boolean
    playingFrames: Set<number>
    playbackPlaying: boolean
    captureRegion?: {
      x: number
      y: number
      width: number
      height: number
      viewportWidth: number
      viewportHeight: number
      devicePixelRatio: number
      kind: 'video' | 'iframe'
    }
    preparePromise?: Promise<{ ok: boolean, error?: string }>
    sourcePrepared?: boolean
  }
  const recordingSessionsByTarget = new Map<number, RecordingSession>()
  const recordingTargetBySource = new Map<number, number>()
  const recordingStore = createRecordingSessionStore(recordingSessionsByTarget, recordingTargetBySource,
    browser.storage.session, async session => {
      const source = await browser.tabs.get(session.sourceTabId).catch(() => undefined)
      const target = await browser.tabs.get(session.targetTabId).catch(() => undefined)
      if (!source || !target) return false
      // Never restore ownership onto an unrelated tab after navigation.
      try {
        const url = new URL(target.url || '')
        return ['flowpick.net', 'localhost', '127.0.0.1'].includes(url.hostname)
          && /^\/(?:[^/]+\/)?recording\/?$/.test(url.pathname)
          && url.searchParams.get('session') === session.id
      } catch { return false }
    })

  function getMsrTabStreamId(sourceTabId: number, targetTabId: number): Promise<string | undefined> {
    const tabCapture = (globalThis as any).chrome?.tabCapture
    if (!tabCapture?.getMediaStreamId) return Promise.resolve(undefined)
    return new Promise((resolve) => {
      let settled = false
      const finish = (streamId?: string) => {
        if (settled) return
        settled = true
        resolve(typeof streamId === 'string' && streamId ? streamId : undefined)
      }
      try {
        const maybePromise = tabCapture.getMediaStreamId({
          targetTabId: sourceTabId,
          consumerTabId: targetTabId,
        }, (streamId?: string) => {
          const lastError = (globalThis as any).chrome?.runtime?.lastError
          if (lastError) {
            console.warn('[FlowPick] MSR tab capture unavailable:', lastError.message)
            finish()
          } else {
            finish(streamId)
          }
        })
        if (maybePromise?.then) {
          maybePromise.then((streamId: string) => finish(streamId)).catch((error: unknown) => {
            console.warn('[FlowPick] MSR tab capture unavailable:', error)
            finish()
          })
        }
      } catch (error) {
        console.warn('[FlowPick] MSR tab capture unavailable:', error)
        finish()
      }
    })
  }

  function reloadRecordingSource(tabId: number): Promise<{ ok: boolean, error?: string }> {
    return new Promise((resolve) => {
      let settled = false
      const finish = (result: { ok: boolean, error?: string }) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        browser.tabs.onUpdated.removeListener(onUpdated)
        resolve(result)
      }
      const onUpdated = (updatedTabId: number, changeInfo: { status?: string }) => {
        if (updatedTabId === tabId && changeInfo.status === 'complete') finish({ ok: true })
      }
      const timeout = setTimeout(() => finish({ ok: false, error: 'source-reload-timeout' }), 20_000)
      browser.tabs.onUpdated.addListener(onUpdated)
      browser.tabs.reload(tabId).then(async () => {
        const tab = await browser.tabs.get(tabId).catch(() => undefined)
        if (tab?.status === 'complete') finish({ ok: true })
      }).catch(error => finish({ ok: false, error: String(error) }))
    })
  }

  async function prepareRecordingSession(session: RecordingSession): Promise<{ ok: boolean, error?: string }> {
    try {
      await browser.tabs.update(session.sourceTabId, { active: true }).catch(() => undefined)
      const reloaded = await reloadRecordingSource(session.sourceTabId)
      if (!reloaded.ok) return reloaded
      if (session.cancelled) return { ok: false, error: 'recording-session-closed' }

      if (session.mode === 'mse') {
        // Accept the first media append while the new content script enables
        // the page-world hook; otherwise an immediate autoplay can win the race.
        session.active = true
        const result = await browser.tabs.sendMessage(session.sourceTabId, {
          type: 'FLOWPICK_MSE_CAPTURE_SET',
          enabled: true,
        }).catch(error => ({ ok: false, error: String(error) })) as any
        if (!result?.ok) {
          session.active = false
          return { ok: false, error: result?.error || 'mse-capture-start-failed' }
        }
      }

      if (session.cancelled) {
        if (session.mode === 'mse' && session.active) {
          await browser.tabs.sendMessage(session.sourceTabId, {
            type: 'FLOWPICK_MSE_CAPTURE_SET',
            enabled: false,
          }).catch(() => undefined)
          session.active = false
        }
        return { ok: false, error: 'recording-session-closed' }
      }

      await browser.tabs.sendMessage(session.sourceTabId, {
        type: 'FLOWPICK_MEDIA_AUTOPLAY',
      }).catch(() => undefined)
      return { ok: true }
    } finally {
      // The recorder is created in the background so the refreshed source tab
      // keeps the user activation needed by stricter autoplay policies.
      await browser.tabs.update(session.targetTabId, { active: true }).catch(() => undefined)
    }
  }

  async function closeRecordingSession(session: RecordingSession, notifyTarget = true) {
    session.cancelled = true
    recordingSessionsByTarget.delete(session.targetTabId)
    if (recordingTargetBySource.get(session.sourceTabId) === session.targetTabId) {
      recordingTargetBySource.delete(session.sourceTabId)
    }
    if (session.mode === 'mse' && session.active) {
      await browser.tabs.sendMessage(session.sourceTabId, {
        type: 'FLOWPICK_MSE_CAPTURE_SET',
        enabled: false,
      }).catch(() => undefined)
    }
    session.active = false
    await recordingStore.save()
    if (notifyTarget) {
      await browser.tabs.sendMessage(session.targetTabId, {
        type: 'FLOWPICK_RECORDING_SESSION_STATE',
        state: 'closed',
        sessionId: session.id,
      }).catch(() => undefined)
    }
  }
  // 跟踪后台正在进行的 PROXY_FETCH 代理拉取，便于在标签页关闭或页面主动取消时中止，
  // 避免"页面已关但分片仍在后台继续请求"的资源泄漏
  const pendingProxyFetches = new Map<string, { controller: AbortController, tabId?: number }>()
  const badgeUpdateTimers = new Map<number, ReturnType<typeof setTimeout>>()


  let currentSettings: Settings = createDefaultSettings()
  let captureSettingsReady = false
  let settingsSaveQueue: Promise<void> = Promise.resolve()
  loadSettings().then(s => {
    currentSettings = s
    captureSettingsReady = true
    refreshBadgesForLiveTabs()
  })

  browser.storage.local.onChanged.addListener((changes) => {
    if (changes['ext_settings']) {
      loadSettings().then(s => {
        currentSettings = s
        refreshBadgesForLiveTabs()
        browser.tabs.query({}).then(tabs => {
          for (const tab of tabs) {
            if (tab.id) {
              browser.tabs.sendMessage(tab.id, {
                type: 'FLOWPICK_SETTINGS_CHANGED',
                captureDataImages: s.captureDataImages,
                dataImageMinSizeKB: s.dataImageMinSizeKB,
              }).catch(() => {})
            }
          }
        }).catch(() => {})
      })
    }
  })

  browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.title) {
      tabPageTitles.set(tabId, changeInfo.title)
    } else if (tab.title) {
      tabPageTitles.set(tabId, tab.title)
    }
  })

  const pageSessions = new PageSessions((tabId, url) => {
    clearTabPageState(tabId, url)
    // The main reporter already owns this transition. Only surviving child
    // frames need to discard queued messages from the previous parent page.
    browser.webNavigation.getAllFrames({ tabId }).then(frames => {
      for (const frame of frames ?? []) {
        if (frame.frameId !== 0) browser.tabs.sendMessage(tabId, { type: 'FLOWPICK_SESSION_CHANGED' }, { frameId: frame.frameId }).catch(() => {})
      }
    }).catch(() => {})
  })
  let savedPageSessions = ''
  function persistPageSessions() {
    if (!isDataLoaded) return
    const snapshot = pageSessions.snapshot()
    const signature = JSON.stringify(snapshot)
    if (signature === savedPageSessions) return
    savedPageSessions = signature
    savePageSessions(snapshot).catch(() => { savedPageSessions = '' })
  }
  browser.webNavigation.onCommitted.addListener(details => {
    if ((details as any).documentLifecycle && (details as any).documentLifecycle !== 'active') return
    const previousGeneration = pageSessions.frameGeneration(details.tabId, details.frameId)
    pageSessions.commit(details.tabId, details.frameId, details.url, (details as any).documentId)
    if (details.frameId !== 0 && previousGeneration !== pageSessions.frameGeneration(details.tabId, details.frameId)) clearFrameMedia(details.tabId, details.frameId)
    persistPageSessions()
  })
  // History notifications request a fresh snapshot from the actual document.
  // They never clear state themselves: delivery can lag behind capture messages.
  const requestPageSync = (details: { tabId: number; frameId: number }) => {
    browser.tabs.sendMessage(details.tabId, { type: 'FLOWPICK_SYNC_PAGE' }, { frameId: details.frameId }).catch(() => {})
  }
  browser.webNavigation.onHistoryStateUpdated.addListener(requestPageSync)
  browser.webNavigation.onReferenceFragmentUpdated.addListener(requestPageSync)

  const recentMedia = new Map<number, Map<string, { entry: MediaEntry; at: number }>>()

  function clearFrameMedia(tabId: number, frameId: number) {
    for (const key of processedRequests) {
      if (key.startsWith(`${tabId}:${frameId}:`)) processedRequests.delete(key)
    }
    const media = tabMap.get(tabId)
    if (!media) return
    let changed = false
    for (const [url, entry] of media) {
      const owners = entry.sourceFrameIds ?? (entry.frameId === undefined ? [] : [entry.frameId])
      if (!owners.includes(frameId)) continue
      const remaining = owners.filter(id => id !== frameId)
      changed = true
      if (remaining.length) media.set(url, { ...entry, sourceFrameIds: remaining })
      else {
        media.delete(url)
        const cache = manifestCaches.get(media)
        cache?.parsed.delete(url)
        cache?.failed.delete(url)
        cache?.pending.delete(url)
        bilibiliManagedUrls.get(tabId)?.delete(url)
        platformManagedUrls.get(tabId)?.delete(url)
        platformTaskPriorities.get(tabId)?.delete(url)
      }
    }
    if (changed) {
      bumpTabVersion(tabId)
      saveTabList(tabId, media).catch(() => {})
      updateBadge(tabId)
      broadcastDebounced(tabId)
    }
  }

  function clearTabPageState(tabId: number, pageUrl?: string): void {
    // Retain metadata briefly, but restore it only after an exact URL is observed
    // again in the new session. Never migrate the previous page's entire list.
    const recent = recentMedia.get(tabId) ?? new Map()
    for (const [url, entry] of tabMap.get(tabId) ?? []) {
      if (!entry.captureId && !entry.groupRole) recent.set(url, { entry, at: Date.now() })
    }
    for (const [url, item] of recent) {
      if (Date.now() - item.at > 30_000 || recent.size > 1000) recent.delete(url)
    }
    recentMedia.set(tabId, recent)
    tabMap.delete(tabId)
    // A new document is a new set of resources; the old page's deletions must
    // not silence a URL that legitimately reappears here. processRequests is
    // cleared for the same reason a few lines below.
    dismissedMedia.delete(tabId)
    bilibiliManagedUrls.delete(tabId)
    platformManagedUrls.delete(tabId)
    platformTaskPriorities.delete(tabId)
    douyinMediaMetadata.delete(tabId)
    douyinNativeTracks.delete(tabId)
    masterPrefixIndex.delete(tabId)
    tabMediaVersion.delete(tabId)
    if (pageUrl) tabPageUrls.set(tabId, pageUrl)

    for (const key of processedRequests) {
      if (key.startsWith(`${tabId}:`)) processedRequests.delete(key)
    }
    // Keep in-flight request ownership until completion. Deleting it here
    // would make late responses appear to belong to the new page.
    for (const [requestId, request] of pendingProxyFetches) {
      if (request.tabId === tabId) {
        request.controller.abort()
        pendingProxyFetches.delete(requestId)
      }
    }
    deleteTabList(tabId).catch(() => {})
    // Clearing the in-memory list must clear the toolbar badge immediately as
    // well; otherwise it keeps the previous page's count until new media arrives.
    updateBadge(tabId)
    // tabMap has already been removed, so broadcastDebounced would return
    // without notifying the popup. Send the empty snapshot immediately so
    // the old page's resources disappear before the new page emits media.
    broadcast(tabId, [])
  }

  // The two pause layers are read before any tab data is restored, so a tab that
  // is paused at wake-up never briefly shows a fresh icon and a live count.
  const globalPauseReady = loadGlobalPause()

  Promise.all([loadAllTabData().catch(() => new Map<number, Map<string, MediaEntry>>()), loadPageSessions().catch(() => []), globalPauseReady]).then(([data, sessions]) => {
    data.forEach((mediaMap, tabId) => {
      let cleanedPersistedMedia = removeLegacyTwitterVirtualGroups(mediaMap)
      for (const [url, entry] of mediaMap) {
        if (entry.captureId || entry.format === 'mse' || url.startsWith('mse://')) {
          mediaMap.delete(url)
          cleanedPersistedMedia = true
        }
      }
      if (!pageSessions.epoch(tabId) && !tabMap.has(tabId)) {
        tabMap.set(tabId, mediaMap)
        if (cleanedPersistedMedia) saveTabList(tabId, mediaMap).catch(() => {})
      }
    })
    pageSessions.restore(sessions)
    for (const item of pageSessions.snapshot()) {
      const main = item.frames.find(([frameId]) => frameId === 0)?.[1]
      if (main && !tabPageUrls.has(item.tabId)) tabPageUrls.set(item.tabId, main.identity)
    }
    isDataLoaded = true
    persistPageSessions()
    refreshBadgesForLiveTabs()
    ensureSniffMenus()
    // Restored lists can predate the header parser, so their MP4/WebM rows may
    // still be missing duration and dimensions. Queue only those: everything the
    // manifest parser or a page hook already answered is skipped by the queue.
    tabMap.forEach((mediaMap, tabId) => {
      for (const [url, entry] of mediaMap) {
        if (entry.duration !== undefined && entry.width !== undefined && entry.height !== undefined) continue
        queueHeaderProbe(tabId, url, entry.format, entry)
      }
    })

    pendingMessages.forEach(({msg, sender, sendResponse}) => {
      handleMessage(msg, sender, sendResponse)
    })
    pendingMessages.length = 0
  })

  // 当前激活标签 ID，用于 tabId=-1 兜底
  let currentActiveTabId = -1
  browser.tabs.onActivated.addListener(({ tabId }) => { currentActiveTabId = tabId })
  browser.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
    if (tab?.id) currentActiveTabId = tab.id
  }).catch(() => {})

  // broadcast 防抖（100ms 内合并同一 tab 的多次更新，避免高并发时 popup 频繁重渲染）
  const broadcastDebounceTimers = new Map<number, ReturnType<typeof setTimeout>>()

  function broadcastDebounced(tabId: number) {
    const existing = broadcastDebounceTimers.get(tabId)
    if (existing) clearTimeout(existing)
    broadcastDebounceTimers.set(tabId, setTimeout(() => {
      broadcastDebounceTimers.delete(tabId)
      const mediaMap = tabMap.get(tabId)
      if (!mediaMap) return
      // 无 UI 监听时跳过全量序列化：后台嗅探（popup 未开）时 HLS 直播每 150ms
      // 可能积累数十条变更，全量构建 list + IPC 序列化是纯浪费。popup/sidepanel
      // 打开时会通过 GET_LIST 拉取一次全量，后续广播恢复生效。
      if (!isUiListening(tabId)) return
      const list: Array<{url: string, format: string, size?: number, width?: number, height?: number, detectedAt?: number, category?: MediaCategory, requestHeaders?: Record<string, string>, captureId?: string, frameId?: number, trackCount?: number, mseComplete?: boolean, groupId?: string, groupRole?: string, groupLabel?: string, groupMasterId?: string, variantBandwidth?: number, audioUrl?: string, audioOptions?: Array<{ url: string, label: string }>, duration?: number, coverUrl?: string, tabTitle?: string, isLiveStream?: boolean, drm?: boolean}> = []
      mediaMap.forEach((entry, url) => {
        list.push({ url, format: entry.format, size: entry.size, width: entry.width, height: entry.height, detectedAt: entry.detectedAt, category: entry.category, requestHeaders: entry.requestHeaders, captureId: entry.captureId, frameId: entry.frameId, trackCount: entry.trackCount, mseComplete: entry.mseComplete, groupId: entry.groupId, groupRole: entry.groupRole, groupLabel: entry.groupLabel, groupMasterId: entry.groupMasterId, variantBandwidth: entry.variantBandwidth, audioUrl: entry.audioUrl, audioOptions: entry.audioOptions, duration: entry.duration, coverUrl: entry.coverUrl, tabTitle: entry.tabTitle, isLiveStream: entry.isLiveStream, drm: entry.drm })
      })
      broadcast(tabId, list)
    }, 150))
  }

  const processedRequests = new Set<string>()
  const PROCESSED_REQUESTS_MAX = 10000

  // 缓存每个请求发出时的关键头（Referer、cookie、authorization 等），
  // 以 requestId 为 key，在 onHeadersReceived 时合并到媒体条目，
  // 仅供用户已有访问权限的媒体预览和下载重放，不用于绕过访问控制。
  const pendingRequestHeaders = new Map<string, Record<string, string>>()
  const pendingRequestSessions = new Map<string, { tabId: number; sessionId?: number; frameId: number; frameGeneration: number }>()

  // 需要缓存并重放的请求头名单。Referer 必须取媒体原始请求上的值，
  // 不能只依赖当前标签页 URL：部分 CDN 会校验完整播放页路径或嵌入页来源。
  const CAPTURED_REQUEST_HEADER_NAMES = new Set([
    'referer',
    'cookie', 'authorization', 'x-auth-token', 'x-access-token',
  ])

  function mergeCapturedRequestHeaders(
    existing?: Record<string, string>,
    incoming?: Record<string, string>,
  ): Record<string, string> | undefined {
    if (!incoming || Object.keys(incoming).length === 0) return existing
    if (!existing || Object.keys(existing).length === 0) return { ...incoming }

    const merged = { ...existing }
    const keysByLowerName = new Map(Object.keys(merged).map(key => [key.toLowerCase(), key]))
    let changed = false
    for (const [name, value] of Object.entries(incoming)) {
      const normalized = name.toLowerCase()
      const existingName = keysByLowerName.get(normalized)
      if (existingName) {
        if (merged[existingName] !== value) {
          merged[existingName] = value
          changed = true
        }
      } else {
        merged[name] = value
        keysByLowerName.set(normalized, name)
        changed = true
      }
    }
    return changed ? merged : existing
  }

  // URL 快速判断仅用于无法依赖响应头的 `other` 请求；覆盖 detect.ts 支持的全部独立文件格式。
  // 媒体分片（如 .ts/.m4s）仍不作为独立资源收集，避免产生大量不可直接使用的条目。
  const isPotentialMediaRequest = (url: string): boolean =>
    /\.(m3u8|m3u|mpd|mp4|m4v|webm|ogv|flv|mkv|mov|avi|3gp|3g2|mpeg|mpg|mp3|m4a|oga|weba|wav|flac|aac|gif|jpe?g|png|webp|avif|heic|heif|svg|pdf|docx?|xlsx?|pptx?|epub|csv|rtf|srt|vtt|ass|ssa|ttml)(?:[?#]|$)|(?:subtitle|caption)/i.test(url)

  // Transport fragments are implementation details of HLS/DASH downloads,
  // not user-downloadable media entries. Never place them in the sniff list.
  const isMediaSegmentRequest = (url: string): boolean =>
    /\.(m4s|m4f|m4i|cmfv|cmfa|cmft|ts)(?:[?#]|$)/i.test(url)

  const isBilibiliTab = (tabId: number): boolean => {
    try { return /(^|\.)bilibili\.com$/i.test(new URL(tabPageUrls.get(tabId) || '').hostname) } catch { return false }
  }

  // These are player metadata/catalog APIs, not caption files. Some Bilibili
  // responses advertise or are named as "subtitle", but their body is a
  // protobuf document that must never be offered as a .vtt download.
  const isBilibiliSubtitleCatalogApi = (url: string): boolean => {
    try {
      const parsed = new URL(url)
      if (!/(^|\.)bilibili\.com$/i.test(parsed.hostname)) return false
      return /\/x\/player\/(?:wbi\/)?v2(?:\/|$)|\/x\/v2\/dm\/view(?:\/|$)/i.test(parsed.pathname)
    } catch {
      return false
    }
  }

  browser.webRequest.onSendHeaders.addListener(
    (details) => {
      if (!captureSettingsReady || details.tabId <= 0) return
      if (details.type === 'other' && !isPotentialMediaRequest(details.url)) return
      pendingRequestSessions.set(details.requestId, {
        tabId: details.tabId,
        sessionId: isDataLoaded ? pageSessions.epoch(details.tabId) : undefined,
        frameId: details.frameId,
        frameGeneration: pageSessions.frameGeneration(details.tabId, details.frameId),
      })
      const pageUrl = tabPageUrls.get(details.tabId) || details.initiator || details.url
      const excluded = isDomainExcluded(pageUrl, currentSettings) || isDomainExcluded(details.url, currentSettings)
      if (!mayCaptureRequestHeaders(details.type, isPotentialMediaRequest(details.url), excluded)) return
      const capturedHeaders: Record<string, string> = {}
      for (const h of details.requestHeaders ?? []) {
        const name = h.name.toLowerCase()
        if (CAPTURED_REQUEST_HEADER_NAMES.has(name) && h.value) {
          capturedHeaders[name] = h.value
        }
      }
      if (Object.keys(capturedHeaders).length > 0) {
        pendingRequestHeaders.set(details.requestId, capturedHeaders)
      }
    },
    // 限定请求类型：媒体、xhr、sub_frame、image、other 才可能携带媒体鉴权头，
    // 排除 stylesheet/script/font/image(cross-origin 无头)/ping/beacon 等高频类型，
    // 在浏览器层减少回调触发量（替代 <all_urls> 全量监听）
    { urls: ['<all_urls>'], types: ['main_frame', 'media', 'xmlhttprequest', 'sub_frame', 'image', 'other'] },
    // Chromium needs extraHeaders to expose Cookie headers; Firefox does not support this option here.
    sendHeadersExtraInfo as any[],
  )

  browser.webRequest.onErrorOccurred.addListener(
    (details) => {
      pendingRequestHeaders.delete(details.requestId)
      pendingRequestSessions.delete(details.requestId)
    },
    { urls: ['<all_urls>'], types: ['main_frame', 'media', 'xmlhttprequest', 'sub_frame', 'image', 'other'] },
  )
  browser.webRequest.onCompleted.addListener(details => {
    pendingRequestHeaders.delete(details.requestId)
    pendingRequestSessions.delete(details.requestId)
  }, { urls: ['<all_urls>'] })

  function addProcessedRequest(key: string) {
    if (processedRequests.size >= PROCESSED_REQUESTS_MAX) {
      const first = processedRequests.values().next().value
      if (first !== undefined) processedRequests.delete(first)
    }
    processedRequests.add(key)
  }
  
  // 在接收到响应头时检测媒体格式（优先使用 Content-Type）
  browser.webRequest.onHeadersReceived.addListener(
    (details) => {
      if (details.url.startsWith('blob:') || details.url.startsWith('data:')) {
        pendingRequestHeaders.delete(details.requestId)
        pendingRequestSessions.delete(details.requestId)
        return undefined
      }
      // 没有明确所属标签页的请求不能归到当前激活标签，否则会串入其他 Tab 的列表.
      const effectiveTabId = details.tabId
      if (effectiveTabId <= 0) return undefined
      const requestSession = pendingRequestSessions.get(details.requestId)
      if (!pageSessions.matchesDocument(effectiveTabId, details.frameId, (details as any).documentId)
        || (requestSession && requestSession.sessionId !== undefined && (requestSession.sessionId !== pageSessions.epoch(effectiveTabId)
          || requestSession.frameGeneration !== pageSessions.frameGeneration(effectiveTabId, requestSession.frameId)))) {
        pendingRequestHeaders.delete(details.requestId)
        pendingRequestSessions.delete(details.requestId)
        return undefined
      }
      if (isMediaSegmentRequest(details.url)) {
        pendingRequestHeaders.delete(details.requestId)
        pendingRequestSessions.delete(details.requestId)
        return undefined
      }
      if (isBilibiliTab(effectiveTabId) && isBilibiliSubtitleCatalogApi(details.url)) {
        pendingRequestHeaders.delete(details.requestId)
        pendingRequestSessions.delete(details.requestId)
        return undefined
      }

      const mediaUrl = normalizeInstagramMediaUrl(details.url, tabPageUrls.get(effectiveTabId))
      const instagramByteRequest = mediaUrl !== details.url
      const requestKey = `${effectiveTabId}:${details.frameId}:${mediaUrl}`
      if (processedRequests.has(requestKey)) return undefined

      if (details.statusCode === 416) {
        addProcessedRequest(requestKey)
        return undefined
      }

      // 性能优化：在遍历响应头之前做廉价短路。
      // 非 media/image 且 URL 不像媒体的请求（绝大多数 API/XHR/脚本/样式），
      // 几乎不可能因 Content-Type 突然变成可下载媒体。图片必须保留到
      // Content-Type 检测，以支持 CDN 无扩展名图片。提前 return 避免逐个
      // 遍历 responseHeaders 的开销。原 B 站专属短路逻辑被此通用短路覆盖。
      // 注意：detectDoc 可能靠 Content-Disposition 识别，但 attachment 下载场景
      // 极少出现在非 media/potential 请求中，可接受此取舍。
      if (details.type === 'other' && !isPotentialMediaRequest(details.url)) {
        pendingRequestHeaders.delete(details.requestId)
        return undefined
      }

      let contentType: string | null = null
      let contentLength: number | undefined = undefined
      let contentDisposition: string | null = null
      let hasContentRange = false
      let isRangeAcceptable = false
      let rangeTotal: number | undefined = undefined

      for (const header of details.responseHeaders ?? []) {
        const name = header.name.toLowerCase()
        if (name === 'content-type' && header.value) {
          contentType = header.value
        } else if (name === 'content-length' && header.value) {
          const n = parseInt(header.value, 10)
          if (!isNaN(n)) contentLength = n
        } else if (name === 'content-disposition' && header.value) {
          contentDisposition = header.value
        } else if (name === 'content-range' && header.value) {
          hasContentRange = true
          const m = header.value.match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i)
          if (m && m[3] !== '*') {
            const start = parseInt(m[1]!, 10)
            const end   = parseInt(m[2]!, 10)
            const total = parseInt(m[3]!, 10)
            rangeTotal = total
            isRangeAcceptable = start === 0 && (end - start + 1) / total >= 0.85
          }
        }
      }

      // Range 响应时用 total 代替 Content-Length
      if (hasContentRange && rangeTotal !== undefined) {
        contentLength = rangeTotal
      }
      if (instagramByteRequest && rangeTotal === undefined) {
        // HTTP 200 here describes only bytestart..byteend, not the full file.
        contentLength = undefined
      }

      // A 206 response is normally a player preview/byte-range chunk, not an
      // independently downloadable file. Only accept it when the response
      // starts at zero and covers almost the whole resource; otherwise drop it
      // instead of turning every preview chunk into a media card.
      if (hasContentRange && !isRangeAcceptable && !instagramByteRequest) {
        pendingRequestHeaders.delete(details.requestId)
        return undefined
      }

      // type==="media"：浏览器对 <video>/<audio> 触发的请求打上 "media" 标记，
      // 这是最可靠的媒体信号，直接放行，不做 Content-Type/扩展名过滤
      let detectedFormat: string
      let category: MediaCategory = 'media'

      if (details.type === 'media') {
        // 靠 Content-Type 细化格式，若无法识别则按 mp4 兜底
        detectedFormat = (contentType ? (detectMedia(details.url, contentType, contentLength) ?? null) : null) ?? 'mp4'
        const settings = currentSettings
        const pageUrl = tabPageUrls.get(effectiveTabId)
        if (settings && pageUrl && isDomainExcluded(pageUrl, settings)) return undefined
        if (settings && !isFormatAllowed(detectedFormat, settings)) return undefined
        addMedia(mediaUrl, effectiveTabId, detectedFormat, contentLength, category, pendingRequestHeaders.get(details.requestId), { frameId: details.frameId }, contentType ?? undefined)
        addProcessedRequest(requestKey)
        pendingRequestHeaders.delete(details.requestId)
        return undefined
      }

      const mediaFmt = detectMedia(details.url, contentType, contentLength)
      if (mediaFmt) {
        detectedFormat = mediaFmt
      } else {
        const doc = detectDoc(details.url, contentType, contentDisposition)
        if (!doc) return undefined
        detectedFormat = doc.format
        category = doc.category
      }

      const settings = currentSettings
      const pageUrl = tabPageUrls.get(effectiveTabId)
      if (settings && pageUrl && isDomainExcluded(pageUrl, settings)) return undefined
      if (settings && !isFormatAllowed(detectedFormat, settings)) return undefined
      if (settings && !isSizeAllowed(detectedFormat, contentLength, settings)) return undefined

      // XHR/fetch 触发的播放器资源也要保留响应 Content-Type。抖音常把
      // 分离的 audio/video 作为 XHR 请求；缺少它会使后续的配对逻辑失效。
      addMedia(mediaUrl, effectiveTabId, detectedFormat, contentLength, category, pendingRequestHeaders.get(details.requestId), { frameId: details.frameId }, contentType ?? undefined, tabPageTitles.get(effectiveTabId))
      addProcessedRequest(requestKey)
      pendingRequestHeaders.delete(details.requestId)
      return undefined
    },
    { urls: ['<all_urls>'], types: ['main_frame', 'media', 'xmlhttprequest', 'sub_frame', 'image', 'other'] },
    ['responseHeaders'],
  )
  
  // 缓存/条件请求头名单：浏览器对命中 HTTP 缓存的 URL 会自动附加 If-None-Match /
  // If-Modified-Since 等条件头，服务端可能据此返回 206 局部响应，导致代理拿到的内容
  // 不完整而报错。在代理（PROXY_FETCH）与 webRequest / DNR 层统一剔除，并配合 cache:'no-store'。
  const CACHE_HEADER_NAMES = new Set([
    'cache-control', 'pragma', 'if-modified-since', 'if-none-match',
    'if-range', 'if-match', 'if-unmodified-since', 'warning'
  ])

  // 代理请求：注入 Referer 并移除 Origin，绕过 CDN 的 CORS/来源校验
  const proxyHeaderExtraInfoSpec = isFirefox
    ? ['blocking', 'requestHeaders']
    : ['requestHeaders']
  browser.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      const proxyHeader = details.requestHeaders?.find(h => h.name.toLowerCase() === 'x-flowpick-proxy')
      let playbackRule: { referer: string; authHeaders?: Record<string, string> } | undefined
      if (isFirefox) {
        try { playbackRule = playbackHeaderHosts.get(new URL(details.url).host) }
        catch { playbackRule = undefined }
      }
      if (!proxyHeader && !playbackRule) return {}

      const refererHeader = details.requestHeaders?.find(h => h.name.toLowerCase() === 'x-flowpick-referer')
      const newHeaders = (details.requestHeaders || [])
        .filter(h => {
          const name = h.name.toLowerCase()
          // 移除 Origin（CDN 会拒绝 chrome-extension:// 来源）
          if (name === 'origin') return false
          // 移除自定义标记头
          if (name === 'x-flowpick-proxy' || name === 'x-flowpick-referer') return false
          // 移除浏览器自动附加的缓存/条件请求头，避免代理命中缓存返回 206 局部内容
          if (CACHE_HEADER_NAMES.has(name)) return false
          return true
        })

      // 注入 Referer
      const referer = refererHeader?.value || playbackRule?.referer
      if (referer) {
        newHeaders.push({ name: 'Referer', value: referer })
      }
      if (playbackRule?.authHeaders) {
        for (const [name, value] of Object.entries(playbackRule.authHeaders)) {
          const normalized = name.toLowerCase()
          if (normalized === 'referer' || normalized === 'origin'
            || normalized === 'x-flowpick-proxy' || normalized === 'x-flowpick-referer'
            || CACHE_HEADER_NAMES.has(normalized)) continue
          const existingIndex = newHeaders.findIndex(header => header.name.toLowerCase() === normalized)
          if (existingIndex >= 0) newHeaders.splice(existingIndex, 1)
          newHeaders.push({ name, value })
        }
      }

      return { requestHeaders: newHeaders }
    },
    { urls: ['<all_urls>'] },
    proxyHeaderExtraInfoSpec as any[],
  )

  // 代理请求的 DNR session 规则缓存（按 host 去重）。流媒体 manifest
  // 常以相对 URL 引用同主机分片，因此同一播放上下文必须覆盖整个主机。
  const DNR_RULES_MAX = 5000
  const DNR_RULES_EVICT = 100
  const dnlRefererRules = new Map<string, { id: number; referer: string; headersKey: string; lastUsed: number }>()
  const playbackHeaderHosts = new Map<string, { referer: string; authHeaders?: Record<string, string> }>()
  let dnlRefererSeq = 1

  const proxyRuleUpdates = new Map<string, Promise<void>>()
  function ensureProxyHeaderRule(targetUrl: string, referer: string, authHeaders?: Record<string, string>): Promise<void> {
    let host: string
    try { host = new URL(targetUrl).host } catch { return Promise.resolve() }
    const next = (proxyRuleUpdates.get(host) || Promise.resolve()).catch(() => undefined)
      .then(() => applyProxyHeaderRule(targetUrl, referer, authHeaders))
    proxyRuleUpdates.set(host, next)
    return next.finally(() => { if (proxyRuleUpdates.get(host) === next) proxyRuleUpdates.delete(host) })
  }
  async function applyProxyHeaderRule(
    targetUrl: string,
    referer: string,
    authHeaders?: Record<string, string>,
  ): Promise<void> {
    const dnr = (browser as any).declarativeNetRequest
    let host: string
    try { host = new URL(targetUrl).host } catch { return }

    // Firefox cannot use Chromium's session DNR header rules here. Keep the
    // same per-host state for the blocking webRequest listener instead, so
    // direct <video>/<audio>/<img> requests also receive the captured headers.
    if (isFirefox || !dnr) {
      playbackHeaderHosts.set(host, { referer, authHeaders })
      return
    }

    const headersKey = JSON.stringify({ referer, ...authHeaders })
    const cached = dnlRefererRules.get(host)
    if (cached && cached.referer === referer && cached.headersKey === headersKey) {
      cached.lastUsed = Date.now()
      return
    }

    const ruleId = cached?.id ?? dnlRefererSeq++
    const removeRuleIds = cached ? [cached.id] : []

    const requestHeaders: any[] = [
      { operation: 'set', header: 'Referer', value: referer },
      { operation: 'remove', header: 'Origin' },
      { operation: 'remove', header: 'X-FlowPick-Proxy' },
      { operation: 'remove', header: 'X-FlowPick-Referer' },
      { operation: 'remove', header: 'Cache-Control' },
      { operation: 'remove', header: 'Pragma' },
      { operation: 'remove', header: 'If-Modified-Since' },
      { operation: 'remove', header: 'If-None-Match' },
      { operation: 'remove', header: 'If-Range' },
      { operation: 'remove', header: 'If-Match' },
      { operation: 'remove', header: 'If-Unmodified-Since' },
    ]

    // 注入 CORS 响应头：让 popup 中的 <video>/<audio> 能跨域加载媒体 CDN 资源
    // 国内 CDN（抖音/快手/B站等）常不返回 Access-Control-Allow-Origin，导致播放失败
    const responseHeaders: any[] = [
      { operation: 'set', header: 'Access-Control-Allow-Origin', value: '*' },
      { operation: 'set', header: 'Access-Control-Allow-Headers', value: '*' },
      { operation: 'set', header: 'Access-Control-Allow-Methods', value: 'GET,HEAD,OPTIONS' },
    ]

    // 注入认证头（Cookie 是 fetch 的禁止头，只能通过 DNR 注入）
    if (authHeaders) {
      for (const [k, v] of Object.entries(authHeaders)) {
        const normalized = k.toLowerCase()
        // Referer/Origin are handled by the dedicated operations above. Adding
        // a second operation for the same header makes Chromium reject the
        // complete DNR session rule, which silently disables hotlink bypass.
        if (normalized === 'referer' || normalized === 'origin'
          || normalized === 'x-flowpick-proxy' || normalized === 'x-flowpick-referer'
          || CACHE_HEADER_NAMES.has(normalized)) continue
        requestHeaders.push({ operation: 'set', header: k, value: v })
      }
    }

    // LRU 淘汰：超阈值时先批量 remove 最旧的 session rules，再 add 新规则，
    // 避免单次 updateSessionRules 同时 remove + add 大量规则造成抖动。
    const evictIds: number[] = []
    if (dnlRefererRules.size >= DNR_RULES_MAX && !cached) {
      const sorted = [...dnlRefererRules.entries()]
        .sort((a, b) => a[1].lastUsed - b[1].lastUsed)
        .slice(0, DNR_RULES_EVICT)
      for (const [h, v] of sorted) {
        evictIds.push(v.id)
        dnlRefererRules.delete(h)
        playbackHeaderHosts.delete(h)
      }
    }

    await dnr.updateSessionRules({
      removeRuleIds: [...removeRuleIds, ...evictIds],
      addRules: [{
        id: ruleId,
        priority: 10,
        action: {
          type: 'modifyHeaders',
          requestHeaders,
          responseHeaders,
        },
        condition: { urlFilter: `||${host}^`, initiatorDomains: [browser.runtime.id] },
      }],
    })
    dnlRefererRules.set(host, { id: ruleId, referer, headersKey, lastUsed: Date.now() })
    playbackHeaderHosts.set(host, { referer, authHeaders })
  }

  // 清理已处理的请求记录（当标签页关闭时）
  browser.tabs.onRemoved.addListener((tabId) => {
    void removeDownloadQueue(tabId).catch(() => undefined)
    void removeResourceDownloads(tabId).catch(() => {})
    void removeImageZipJob(tabId).catch(() => {})
    sniffControl.forgetTab(tabId)
    dismissedMedia.delete(tabId)
    purgeTabState(tabId)
  })

  const notifyPages = new Map<string, string>()

  // 点击系统通知：跳回对应的下载页（聚焦已有标签页或新建），并通知页面触发保存
  browser.notifications.onClicked.addListener((notificationId) => {
    handleNotificationClick(String(notificationId))
  })

  async function handleNotificationClick(tag: string) {
    if (tag !== 'download-complete' && tag !== 'download-error') return
    const target = notifyPages.get(tag) || SITE_ORIGIN
    let tabId: number | undefined
    try {
      const host = new URL(target).host
      const [existing] = await browser.tabs.query({ url: `*://${host}/*` })
      if (existing?.id) {
        tabId = existing.id
        await browser.tabs.update(tabId, { active: true })
        if (existing.windowId !== undefined) {
          await browser.windows.update(existing.windowId, { focused: true }).catch(() => {})
        }
      } else {
        const created = await browser.tabs.create({ url: target })
        tabId = created.id
      }
    } catch (e) {
      console.warn('[FlowPick] notification click failed:', e)
    }
    if (tabId !== undefined) {
      browser.tabs.sendMessage(tabId, { type: 'FLOWPICK_NOTIFY_CLICK', tag }).catch(() => {})
    }
  }

  browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'OPEN_MEDIA_PLAYER' || msg.type === 'GET_MEDIA_PLAYER') {
      const operation = msg.type === 'OPEN_MEDIA_PLAYER'
        ? mediaPlayerTabs.open(msg, sender)
        : mediaPlayerTabs.get(String(msg.sessionId || ''), sender)
      operation.then(sendResponse).catch(error => sendResponse({ ok: false, error: String(error) }))
      return true
    }
    if (msg.type === 'OPEN_RESOURCE_DOWNLOAD' || msg.type === 'SAVE_PAGE_BLOB') {
      void handleMessage(msg, sender, sendResponse)
      return true
    }
    const asyncTypes = ['OPEN_DOWNLOAD_QUEUE', 'FLOWPICK_QUEUE_READY', 'OPEN_DOWNLOAD_PAGE', 'FLOWPICK_DOWNLOAD_READY', 'OPEN_RECORDING_PAGE', 'FLOWPICK_RECORDING_PAGE_READY', 'FLOWPICK_RECORDING_SOURCE_READY', 'FLOWPICK_RECORDING_PLAYBACK_STATE', 'FLOWPICK_RECORDING_CAPTURE_REGION', 'FLOWPICK_RECORDING_STREAM_DATA', 'FLOWPICK_RECORDING_PAGE_COMMAND', 'GET_SETTINGS', 'SAVE_SETTINGS', 'CLOSE_SIDEBAR_FOR_TAB', 'PROXY_FETCH', 'PROXY_FETCH_CANCEL', 'PREPARE_MEDIA_PLAYBACK', 'FLOWPICK_NOTIFY', 'MSE_STREAM_UPDATE', 'MSE_PLAY', 'MSE_DOWNLOAD', 'UPDATE_MEDIA_META', 'GET_MEDIA_METADATA_BATCH', 'CANCEL_MEDIA_METADATA_BATCH', 'SET_SNIFFING_PAUSED', 'GET_SNIFFING_STATE', 'RESCAN_TAB', 'OPEN_SIDE_PANEL', 'DISMISS_MEDIA']
    if (asyncTypes.includes(msg.type) || msg.type === 'FLOWPICK_MSR_SOURCE_START' || msg.type === 'FLOWPICK_RECORDING_HOOK_STATE') {
      void handleMessage(msg, sender, sendResponse).catch(error => {
        sendResponse({ ok: false, sessionId: msg.sessionId, error: String(error) })
      })
      return true
    }
    if (!isDataLoaded) {
      pendingMessages.push({msg, sender, sendResponse})
      return true
    }
    handleMessage(msg, sender, sendResponse)
    return true
  })

  async function handleMessage(msg: any, sender: any, sendResponse: (response?: any) => void) {
    if (!allowsSiteRuntimeMessage(msg.type, sender, browser.runtime.id, browser.runtime.getURL('/'))) {
      sendResponse({ ok: false, error: 'untrusted-site-bridge-sender' })
      return
    }
    if (msg.type === 'OPEN_RECORDING_PAGE' || String(msg.type).startsWith('FLOWPICK_RECORDING_') || msg.type === 'FLOWPICK_MSR_SOURCE_START') {
      try { await recordingStore.ready } catch (error) {
        sendResponse({ ok: false, sessionId: msg.sessionId, error: `recording-session-restore-failed: ${String(error)}` })
        return
      }
    }
    if (msg.type === 'OPEN_RESOURCE_DOWNLOAD') {
      try {
        const sourceTab = typeof msg.sourceTabId === 'number' ? await browser.tabs.get(msg.sourceTabId) : sender.tab
        const headers = msg.requestHeaders as Record<string, string> | undefined
        const referrer = headers?.referer || headers?.Referer || sourceTab?.url || ''
        const resourceKind = msg.resourceKind || 'document'
        if (resourceKind === 'live') {
          // Route inside the worker: runtime.sendMessage excludes its sending
          // context and cannot call this same background listener reliably.
          await handleMessage({
            type: 'OPEN_DOWNLOAD_PAGE', url: msg.url, filename: msg.filename,
            format: msg.format, requestHeaders: headers,
          }, sender, sendResponse)
        } else {
          const url = String(msg.url || '')
          if (!/^https?:$/.test(new URL(url).protocol)) throw new Error('unsupported-download-url')
          // Prepare the captured Referer/authentication context, then hand the
          // original URL straight to the browser downloader. Unlike a Blob
          // owned by popup/download.html, this request survives UI teardown.
          await ensureProxyHeaderRule(url, referrer, headers)
          const id = await browser.downloads.download({ url, filename: msg.filename })
          if (!Number.isInteger(id)) throw new Error('download-not-started')
          trackDownload(id)
          sendResponse({ ok: true, id })
        }
      } catch (error) { sendResponse({ ok: false, error: String(error) }) }
      return
    }
    if (msg.type === 'SAVE_PAGE_BLOB') {
      try {
        if (!sender.tab || typeof msg.url !== 'string' || !msg.url.startsWith('blob:')) throw new Error('invalid-download')
        const id = await waitForNativeDownload(msg.url, msg.filename, msg.size)
        sendResponse({ ok: true, terminal: true, id })
      } catch (error) { sendResponse({ ok: false, terminal: true, error: String(error) }) }
      return
    }
    const captureTypes = ['MEDIA_FOUND', 'MEDIA_FOUND_BATCH', 'BILIBILI_DASH_FOUND', 'PLATFORM_MEDIA_FOUND', 'MSE_STREAM_UPDATE']
    if (msg.type === 'PAGE_SESSION_SYNC') {
      if (sender.documentLifecycle && sender.documentLifecycle !== 'active') { sendResponse({ ok: false, stale: true }); return }
      const tabId = sender.tab?.id
      const frameId = sender.frameId ?? 0
      const context = msg.pageContext as PageContext | undefined
      if (tabId === undefined || !context || typeof context.documentToken !== 'string'
        || typeof context.url !== 'string' || !Number.isSafeInteger(context.revision) || context.revision < 0) {
        sendResponse({ ok: false, stale: true }); return
      }
      if (!pageSessions.hasDocument(tabId, frameId, context, sender.documentId)) {
        try {
          const live = await browser.webNavigation.getFrame({ tabId, frameId })
          if (!live || pageIdentity(live.url) !== pageIdentity(context.url)
            || (sender.documentId && (live as any).documentId && sender.documentId !== (live as any).documentId)) {
            sendResponse({ ok: false, stale: true }); return
          }
          pageSessions.reconnect(tabId, frameId, sender.documentId)
        } catch { sendResponse({ ok: false }); return }
      }
      const previousFrameGeneration = pageSessions.frameGeneration(tabId, frameId)
      const epoch = pageSessions.sync(tabId, frameId, context, sender.documentId)
      if (frameId !== 0 && epoch !== undefined && pageSessions.frameGeneration(tabId, frameId) !== previousFrameGeneration) clearFrameMedia(tabId, frameId)
      persistPageSessions()
      if (epoch !== undefined && frameId === 0) tabPageUrls.set(tabId, context.url)
      sendResponse({ ok: epoch !== undefined, stale: epoch === undefined, sessionId: epoch })
      return
    }
    if (msg.type === 'MATCH_PAGE_MEDIA_PICK') {
      const tabId = sender.tab?.id
      const frameId = sender.frameId
      if (tabId === undefined || frameId === undefined || !msg.pageContext
        || !pageSessions.accepts(tabId, frameId, msg.pageContext, msg.sessionId, sender.documentId)) {
        sendResponse({ status: 'inactive' })
        return
      }
      if (msg.kind === 'image') {
        // Check the current rules even if the list still contains an older capture.
        if (isDomainExcluded(msg.pageContext.url, currentSettings)
          || (sender.tab?.url && isDomainExcluded(sender.tab.url, currentSettings))
          || (typeof msg.url === 'string' && isDomainExcluded(msg.url, currentSettings))) {
          sendResponse({ status: 'domainExcluded' })
          return
        }
        if (!currentSettings.sniffingRules.image.enabled) {
          sendResponse({ status: 'imageDisabled' })
          return
        }
      }
      const media = tabMap.get(tabId)
      const entry = typeof msg.url === 'string' ? media?.get(msg.url) : undefined
      const group = entry && (entry.category === 'stream' ? 'streaming' : getFormatGroup(entry.format))
      // The store merges identical URLs across frames. Its shared card may
      // carry another frame's request context, so only focus sole ownership.
      const belongsToFrame = (item: MediaEntry | undefined) => item?.sourceFrameIds?.length
        ? item.sourceFrameIds.length === 1 && item.sourceFrameIds[0] === frameId
        : item?.frameId === frameId
      const card = entry?.groupMasterId ? media?.get(entry.groupMasterId) : entry
      const matchesKind = msg.blobPlayer === true
        ? (msg.kind === 'video' || msg.kind === 'audio') && (entry?.format === 'm3u8' || entry?.format === 'mpd')
        : msg.kind === 'image' ? group === 'image'
          : msg.kind === 'audio' ? group === 'audio'
            // A native <video> can play a standalone audio file as well.
            : msg.kind === 'video' && (group === 'video' || group === 'streaming' || group === 'audio')
      if (!belongsToFrame(entry) || !belongsToFrame(card) || !matchesKind || entry?.captureId || entry?.groupRole === 'segment'
        || entry?.groupRole === 'audio' || entry?.groupRole === 'subtitle') {
        // The explicitly picked image stays in the panel only. In particular,
        // it must never be added to tabMap or broadcast as a sniffed resource.
        if (msg.kind === 'image' && msg.imageLoaded === true && typeof msg.url === 'string'
          && /^https?:\/\//i.test(msg.url)) {
          const format = detectMediaFromUrl(msg.url)
          sendResponse({ status: 'manualImage', url: msg.url, format: format && getFormatGroup(format) === 'image' ? format : '' })
          return
        }
        sendResponse({ status: msg.blobPlayer === true || frameId !== 0 ? 'unconfirmed' : 'missing' })
        return
      }
      sendResponse({ status: 'matched', url: msg.url })
      return
    }
    if (captureTypes.includes(msg.type)) {
      const tabId = sender.tab?.id
      if (tabId === undefined || !msg.pageContext
        || !pageSessions.accepts(tabId, sender.frameId ?? 0, msg.pageContext, msg.sessionId, sender.documentId)) {
        sendResponse({ ok: false, stale: true }); return
      }
    }
    // 嗅探类消息只能使用 runtime sender 所属的 Tab。消息体中的 tabId 来自页面，
    // 不能作为归属依据，否则并发页面或伪造消息可能把资源写入其他 Tab 的列表。
    if (msg.type === 'MEDIA_FOUND') {
      const tabId = sender.tab?.id
      const format = msg.format || 'm3u8'
      if (tabId !== undefined) {
        const rh = (msg.requestHeaders && typeof msg.requestHeaders === 'object')
          ? msg.requestHeaders
          : (sender.tab?.url ? { referer: sender.tab.url } : undefined)
        addMedia(msg.url, tabId, format, undefined, 'media', rh, { frameId: sender.frameId ?? 0 }, undefined, sender.tab?.title)
      }
      sendResponse({ ok: tabId !== undefined })
      return
    }

    if (msg.type === 'PAGE_NAVIGATED') {
      // Older content scripts must not reset a session owned by a new document.
      sendResponse({ ok: false, stale: true })
      return
    }

    if (msg.type === 'MEDIA_FOUND_BATCH') {
      const tabId = sender.tab?.id
      const items: Array<{ url: string; format: string }> = Array.isArray(msg.items) ? msg.items : []
      const tabTitle = sender.tab?.title
      // Page-world hooks only report URL/format. Preserve the containing page
      // as a minimum Referer context until webRequest upgrades it with the
      // original request's Cookie/Authorization headers.
      const fallbackHeaders = sender.tab?.url ? { referer: sender.tab.url } : undefined
      if (tabId !== undefined) {
        for (const item of items) {
          if (item && typeof item.url === 'string') {
            addMedia(item.url, tabId, item.format || 'm3u8', undefined, 'media', fallbackHeaders, { frameId: sender.frameId ?? 0 }, undefined, tabTitle)
          }
        }
      }
      sendResponse({ ok: tabId !== undefined })
      return
    }

    if (msg.type === 'MSE_STREAM_UPDATE') {
      // Compatibility with an already-injected older content script: accept
      // the message but never retain or display an MSE recording artifact.
      sendResponse({ ok: true, ignored: true })
      return
    }

    if (msg.type === 'BILIBILI_DASH_FOUND') {
      const tabId = sender.tab?.id
      if (tabId === undefined || !msg.task) { sendResponse({ ok: false }); return }
      upsertBilibiliDashTask(tabId, msg.task, sender.tab?.title, sender.frameId ?? 0)
      sendResponse({ ok: true })
      return
    }

    if (msg.type === 'PLATFORM_MEDIA_FOUND') {
      const tabId = sender.tab?.id
      if (tabId === undefined || !isValidPlatformTask(msg.task, sender.tab?.url)) {
        sendResponse({ ok: false })
        return
      }
      // The page adapter may suggest a referer, but the sender tab is the only
      // authoritative origin for a cross-page download session.
      upsertPlatformMediaTask(tabId, { ...msg.task, referer: sender.tab?.url }, sender.tab?.title, sender.frameId ?? 0)
      sendResponse({ ok: true })
      return
    }

    if (msg.type === 'MSE_PLAY' || msg.type === 'MSE_DOWNLOAD') {
      const tabId = msg.tabId || sender.tab?.id
      if (!tabId || !msg.captureId) {
        sendResponse({ ok: false, errorCode: 'mseCaptureInvalid' })
        return
      }
      try {
        const result = await browser.tabs.sendMessage(tabId, {
          type: msg.type === 'MSE_PLAY' ? 'MSE_PLAY_TRIGGER' : 'MSE_DOWNLOAD_TRIGGER',
          captureId: msg.captureId,
          title: msg.title,
          uiText: msg.uiText,
        }, typeof msg.frameId === 'number' ? { frameId: msg.frameId } : undefined)
        sendResponse(result || { ok: false, errorCode: 'mseNoResult' })
      } catch (error) {
        sendResponse({ ok: false, errorCode: 'msePageConnectionFailed', errorDetail: String(error) })
      }
      return
    }

    if (msg.type === 'OPEN_RECORDING_PAGE') {
      if (import.meta.env.FIREFOX || isFirefoxFamily(navigator.userAgent)) {
        sendResponse({ ok: false, error: 'Recording is not supported in Firefox. Please use the latest Microsoft Edge or Google Chrome.' })
        return
      }
      const sourceTabId = Number(msg.sourceTabId)
      const mode: RecordingMode = msg.mode === 'msr' ? 'msr' : 'mse'
      if (!Number.isSafeInteger(sourceTabId) || sourceTabId <= 0) {
        sendResponse({ ok: false, error: 'invalid-source-tab' })
        return
      }
      const previousTarget = recordingTargetBySource.get(sourceTabId)
      const previousSession = previousTarget !== undefined ? recordingSessionsByTarget.get(previousTarget) : undefined
      if (previousSession) await closeRecordingSession(previousSession)

      const languageMapping: Record<string, string> = {
        'zh-CN': 'zh-Hans', 'zh-SG': 'zh-Hans', 'zh-TW': 'zh-Hans', 'zh-HK': 'zh-Hans'
      }
      const langSuffix = languageMapping[browser.i18n.getUILanguage()]
      // 开发环境（wxt dev）指向本地 dev server，生产构建指向 flowpick.net
      const recordingPageUrl = langSuffix
        ? `${SITE_ORIGIN}/${langSuffix}/recording`
        : `${SITE_ORIGIN}/recording`
      const sessionId = typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `recording-${Date.now()}-${Math.random().toString(36).slice(2)}`
      const targetUrl = `${recordingPageUrl}?session=${encodeURIComponent(sessionId)}`
      let createdTargetId: number | undefined
      try {
        const [sourceTab, targetTab] = await Promise.all([
          browser.tabs.get(sourceTabId),
          // Register and persist ownership before any page can send READY.
          browser.tabs.create({ url: 'about:blank', active: false }),
        ])
        if (targetTab.id === undefined) throw new Error('recording-tab-not-created')
        createdTargetId = targetTab.id
        const session: RecordingSession = {
          id: sessionId,
          mode,
          sourceTabId,
          targetTabId: targetTab.id,
          sourceTitle: sourceTab.title || 'Recording',
          createdAt: Date.now(),
          active: false,
          cancelled: false,
          playingFrames: new Set(),
          playbackPlaying: false,
        }
        recordingSessionsByTarget.set(targetTab.id, session)
        recordingTargetBySource.set(sourceTabId, targetTab.id)
        await recordingStore.save()
        await browser.tabs.update(targetTab.id, { url: targetUrl })
        sendResponse({ ok: true, sessionId: session.id, targetTabId: targetTab.id })
      } catch (error) {
        if (createdTargetId !== undefined) {
          const failed = recordingSessionsByTarget.get(createdTargetId)
          if (failed) await closeRecordingSession(failed, false).catch(() => undefined)
          await browser.tabs.remove(createdTargetId).catch(() => undefined)
        }
        sendResponse({ ok: false, error: String(error) })
      }
      return
    }

    if (msg.type === 'FLOWPICK_RECORDING_PAGE_READY') {
      const targetTabId = sender.tab?.id
      const session = targetTabId !== undefined ? recordingSessionsByTarget.get(targetTabId) : undefined
      if (!session || session.cancelled || msg.sessionId !== session.id) {
        sendResponse({ ok: false, sessionId: msg.sessionId, error: 'recording-session-not-found' })
        return
      }
      if (session.mode === 'mse') {
        // Do not refresh the source until the recorder page has installed its
        // data listener. The first READY owns one shared preparation promise.
        session.preparePromise ??= session.sourcePrepared
          ? Promise.resolve({ ok: true }) : prepareRecordingSession(session)
        const prepared = await session.preparePromise
        if (!prepared?.ok) {
          sendResponse({
            ok: false,
            sessionId: session.id,
            error: prepared?.error || 'recording-source-prepare-failed',
          })
          await closeRecordingSession(session, false)
          return
        }
        session.sourcePrepared = true
        await recordingStore.save()
      } else {
        const regionResult = await browser.tabs.sendMessage(session.sourceTabId, {
          type: 'FLOWPICK_MSR_REGION_TRACKING_START',
          sessionId: session.id,
        }, { frameId: 0 }).catch(() => undefined) as any
        if (regionResult?.ok && regionResult.region) session.captureRegion = regionResult.region
        // MSR stays idle while the user adjusts the source player. Request
        // a fresh, single-use stream ID only after the manual Start command.
        // Keep the source player in front: MSR can now be started there.
      }
      sendResponse({
        ok: true,
        sessionId: session.id,
        mode: session.mode,
        sourceTitle: session.sourceTitle,
        createdAt: session.createdAt,
        playing: session.playbackPlaying,
        captureRegion: session.captureRegion,
      })
      return
    }

    if (msg.type === 'FLOWPICK_RECORDING_HOOK_STATE') {
      const sourceTabId = sender.tab?.id
      const targetTabId = sourceTabId !== undefined ? recordingTargetBySource.get(sourceTabId) : undefined
      const session = targetTabId !== undefined ? recordingSessionsByTarget.get(targetTabId) : undefined
      sendResponse({ mse: !isFirefox && !!session && !session.cancelled && session.mode === 'mse' })
      return
    }

    if (msg.type === 'FLOWPICK_RECORDING_SOURCE_READY') {
      const sourceTabId = sender.tab?.id
      const targetTabId = sourceTabId !== undefined ? recordingTargetBySource.get(sourceTabId) : undefined
      const session = targetTabId !== undefined ? recordingSessionsByTarget.get(targetTabId) : undefined
      if (!session || session.cancelled) {
        sendResponse({ ok: false, capture: false })
        return
      }
      if ((sender.frameId ?? 0) === 0) {
        session.playingFrames.clear()
        session.playbackPlaying = false
      }
      if (session.mode === 'mse') session.active = true
      await recordingStore.save()
      sendResponse({ ok: true, capture: session.mode === 'mse', mode: session.mode })
      return
    }

    if (msg.type === 'FLOWPICK_RECORDING_CAPTURE_REGION') {
      const sourceTabId = sender.tab?.id
      const targetTabId = sourceTabId !== undefined ? recordingTargetBySource.get(sourceTabId) : undefined
      const session = targetTabId !== undefined ? recordingSessionsByTarget.get(targetTabId) : undefined
      if (!session || session.cancelled || session.mode !== 'msr') {
        sendResponse({ ok: false, error: 'recording-session-not-active' })
        return
      }
      const value = msg.region
      const keys = ['x', 'y', 'width', 'height', 'viewportWidth', 'viewportHeight', 'devicePixelRatio'] as const
      const valid = value === undefined || value === null || (
        typeof value === 'object'
        && keys.every(key => Number.isFinite(value[key]))
        && value.width > 0
        && value.height > 0
        && value.viewportWidth > 0
        && value.viewportHeight > 0
        && (value.kind === 'video' || value.kind === 'iframe')
      )
      if (!valid) {
        sendResponse({ ok: false, error: 'invalid-capture-region' })
        return
      }
      session.captureRegion = value || undefined
      await recordingStore.save()
      await browser.tabs.sendMessage(session.targetTabId, {
        type: 'FLOWPICK_RECORDING_CAPTURE_REGION',
        sessionId: session.id,
        region: session.captureRegion,
      }).catch(() => undefined)
      sendResponse({ ok: true })
      return
    }

    if (msg.type === 'FLOWPICK_RECORDING_PLAYBACK_STATE') {
      const sourceTabId = sender.tab?.id
      const targetTabId = sourceTabId !== undefined ? recordingTargetBySource.get(sourceTabId) : undefined
      const session = targetTabId !== undefined ? recordingSessionsByTarget.get(targetTabId) : undefined
      if (!session || session.cancelled || (!session.active && session.mode !== 'msr')) {
        sendResponse({ ok: false, error: 'recording-session-not-active' })
        return
      }
      const frameId = sender.frameId ?? 0
      if (msg.playing === true) session.playingFrames.add(frameId)
      else session.playingFrames.delete(frameId)
      const playing = session.playingFrames.size > 0
      if (playing !== session.playbackPlaying) {
        session.playbackPlaying = playing
        await recordingStore.save()
        await browser.tabs.sendMessage(session.targetTabId, {
          type: 'FLOWPICK_RECORDING_PLAYBACK_STATE',
          playing,
          sessionId: session.id,
        }).catch(() => undefined)
        if (session.mode === 'mse') {
          // Also update the top-level source indicator when playback happens
          // in a child frame, where the outer document cannot inspect video.
          await browser.tabs.sendMessage(session.sourceTabId, {
            type: 'FLOWPICK_RECORDING_PLAYBACK_STATE', playing, sessionId: session.id,
          }, { frameId: 0 }).catch(() => undefined)
        }
      }
      sendResponse({ ok: true, playing })
      return
    }

    if (msg.type === 'FLOWPICK_RECORDING_STREAM_DATA') {
      const sourceTabId = sender.tab?.id
      const targetTabId = sourceTabId !== undefined ? recordingTargetBySource.get(sourceTabId) : undefined
      const session = targetTabId !== undefined ? recordingSessionsByTarget.get(targetTabId) : undefined
      const payload = msg.payload
      if (!session || session.mode !== 'mse' || !session.active || !payload || typeof payload !== 'object') {
        sendResponse({ ok: false, error: 'recording-session-not-active' })
        return
      }
      if (!['start', 'chunk', 'complete'].includes(payload.event)) {
        sendResponse({ ok: false, error: 'invalid-recording-event' })
        return
      }
      if (payload.event === 'chunk' && typeof payload.dataBase64 !== 'string') {
        sendResponse({ ok: false, error: 'recording-chunk-missing' })
        return
      }
      if (typeof payload.dataBase64 === 'string' && payload.dataBase64.length > 1024 * 1024) {
        sendResponse({ ok: false, error: 'recording-chunk-too-large' })
        return
      }
      try {
        await browser.tabs.sendMessage(session.targetTabId, {
          type: 'FLOWPICK_RECORDING_DELIVER',
          payload: { ...payload, sessionId: session.id },
        })
        sendResponse({ ok: true })
      } catch (error) {
        await closeRecordingSession(session, false)
        sendResponse({ ok: false, error: String(error) })
      }
      return
    }

    if (msg.type === 'FLOWPICK_MSR_SOURCE_START') {
      const sourceTabId = sender.tab?.id
      const targetTabId = sourceTabId !== undefined ? recordingTargetBySource.get(sourceTabId) : undefined
      const session = targetTabId !== undefined ? recordingSessionsByTarget.get(targetTabId) : undefined
      if (!session || session.cancelled || session.mode !== 'msr' || session.id !== msg.sessionId || session.active || (sender.frameId ?? 0) !== 0) {
        sendResponse({ ok: false, error: 'recording-session-not-ready' })
        return
      }
      const result = await browser.tabs.sendMessage(session.targetTabId, {
        type: 'FLOWPICK_RECORDING_SOURCE_START', sessionId: session.id,
      }, { frameId: 0 }).catch(error => ({ ok: false, error: String(error) }))
      sendResponse(result || { ok: false, error: 'recording-page-not-ready' })
      return
    }

    if (msg.type === 'FLOWPICK_RECORDING_PAGE_COMMAND') {
      const targetTabId = sender.tab?.id
      const session = targetTabId !== undefined ? recordingSessionsByTarget.get(targetTabId) : undefined
      if (!session || session.cancelled || msg.sessionId !== session.id) {
        sendResponse({ ok: false, error: 'recording-session-not-found' })
        return
      }
      if (msg.command === 'msr-state') {
        if (session.mode !== 'msr' || !['ready', 'starting', 'waiting', 'recording', 'error', 'picker'].includes(msg.state)) {
          sendResponse({ ok: false, error: 'invalid-msr-state' })
          return
        }
        await browser.tabs.sendMessage(session.sourceTabId, {
          type: 'FLOWPICK_MSR_CONTROL_STATE', sessionId: session.id, state: msg.state,
          label: typeof msg.label === 'string' ? msg.label.slice(0, 100) : undefined,
        }, { frameId: 0 }).catch(() => undefined)
        // getDisplayMedia cannot inherit the source page's user gesture. If
        // native tab capture is unavailable, keep the permission fallback on
        // the recorder page rather than silently failing in the background.
        if (msg.state === 'picker') {
          await browser.tabs.update(session.targetTabId, { active: true }).catch(() => undefined)
        }
        sendResponse({ ok: true })
        return
      }
      if (msg.command === 'start') {
        if (session.mode !== 'msr') {
          sendResponse({ ok: false, error: 'unsupported-recording-command' })
          return
        }
        // Do not reload or autoplay: preserve the user's quality, position,
        // playback speed and player size selected before manual recording.
        session.active = true
        await recordingStore.save()
        await browser.tabs.sendMessage(session.sourceTabId, {
          type: 'FLOWPICK_MSR_CONTROL_STATE', sessionId: session.id, state: 'starting',
        }, { frameId: 0 }).catch(() => undefined)
        await browser.tabs.sendMessage(session.sourceTabId, {
          type: 'FLOWPICK_RECORDING_PLAYBACK_SYNC',
        }).catch(() => undefined)
        const msrStreamId = await getMsrTabStreamId(session.sourceTabId, session.targetTabId)
        sendResponse({ ok: true, msrStreamId, playing: session.playbackPlaying, captureRegion: session.captureRegion })
        return
      }
      if (msg.command !== 'stop') {
        sendResponse({ ok: false, error: 'unsupported-recording-command' })
        return
      }
      if (session.mode === 'mse' && session.active) {
        const result = await browser.tabs.sendMessage(session.sourceTabId, {
          type: 'FLOWPICK_MSE_CAPTURE_SET',
          enabled: false,
        }).catch(error => ({ ok: false, error: String(error) })) as any
        if (!result?.ok) {
          sendResponse({ ok: false, error: result?.error || 'mse-capture-stop-failed' })
          return
        }
      }
      session.active = false
      recordingTargetBySource.delete(session.sourceTabId)
      await browser.tabs.sendMessage(session.targetTabId, {
        type: 'FLOWPICK_RECORDING_SESSION_STATE',
        state: 'stopped',
        sessionId: session.id,
      }).catch(() => undefined)
      await closeRecordingSession(session, false)
      sendResponse({ ok: true })
      return
    }

    if (msg.type === 'OPEN_DOWNLOAD_QUEUE') {
      try {
        const source = typeof msg.sourceTabId === 'number' ? await browser.tabs.get(msg.sourceTabId) : sender.tab
        if (!source || source.windowId === undefined || !Array.isArray(msg.items) || msg.items.length > 500) throw new Error('invalid-queue-request')
        const result = await openDownloadQueue(msg.items.map((item: any) => ({
          ...item, sourceUrl: source.url || '',
          requestHeaders: item.requestHeaders || tabMap.get(source.id!)?.get(item.url)?.requestHeaders,
        })), source.windowId, msg.activate !== false && currentSettings.queueInBackground !== true)
        sendResponse(result)
      } catch (error) { sendResponse({ ok: false, error: String(error) }) }
      return true
    }
    if (msg.type === 'FLOWPICK_QUEUE_READY') {
      sendResponse(sender.tab?.id === undefined ? { ok: false } : await readDownloadQueue(sender.tab.id, sender.tab.url))
      return true
    }
    if (msg.type === 'OPEN_DOWNLOAD_PAGE') {
      const { url, format, filename, requestHeaders } = msg
      let sourceUrl = sender.tab?.url || ''
      if (!sourceUrl) {
        const [activeTab] = await browser.tabs.query({ active: true, currentWindow: true })
        sourceUrl = activeTab?.url || ''
      }

      
      let resolvedHeaders = requestHeaders as Record<string, string> | undefined
      if (!resolvedHeaders && sender.tab?.id) {
        const tabMedia = tabMap.get(sender.tab.id)
        if (tabMedia) {
          const entry = tabMedia.get(url)
          if (entry?.requestHeaders) resolvedHeaders = entry.requestHeaders
        }
      }
      const suppliedReferer = resolvedHeaders?.referer || resolvedHeaders?.Referer
      if (typeof suppliedReferer === 'string' && suppliedReferer) sourceUrl = suppliedReferer

      let downloaderPage: string
      if (format === 'mpd') {
        downloaderPage = 'dash-downloader'
      } else if (format === 'm3u8') {
        downloaderPage = 'm3u8-downloader'
      } else if (getFormatGroup(typeof format === 'string' ? format : '') === 'audio') {
        downloaderPage = 'audio-downloader'
      } else {
        downloaderPage = 'video-downloader'
      }

      const languageMapping: Record<string, string> = {
        'zh-CN': 'zh-Hans',
        'zh-SG': 'zh-Hans',
        'zh-TW': 'zh-Hans',
        'zh-HK': 'zh-Hans'
      }

      const browserLang = browser.i18n.getUILanguage()
      const langSuffix = languageMapping[browserLang]
      // 开发环境（wxt dev）指向本地 dev server，生产构建指向 flowpick.net
      const targetUrl = langSuffix
        ? `${SITE_ORIGIN}/${langSuffix}/${downloaderPage}`
        : `${SITE_ORIGIN}/${downloaderPage}`
      const tab = await browser.tabs.create({ url: targetUrl })
      if (tab.id) {
        pendingDownloads.set(tab.id, { url, format, filename, sourceUrl, requestHeaders: resolvedHeaders, audioUrl: msg.audioUrl as string | undefined })
      }
      sendResponse({ ok: true })
      return true
    }

    if (msg.type === 'FLOWPICK_DOWNLOAD_READY') {
      const tabId = sender.tab?.id
      if (tabId && pendingDownloads.has(tabId)) {
        const session = pendingDownloads.get(tabId)!
        pendingDownloads.delete(tabId)
        sendResponse({ ok: true, url: session.url, format: session.format, filename: session.filename, sourceUrl: session.sourceUrl, requestHeaders: session.requestHeaders, audioUrl: session.audioUrl })
      } else {
        sendResponse({ ok: false })
      }
      return true
    }

    if (msg.type === 'OPEN_SIDE_PANEL') {
      // Only reachable while a popup is open, which means a real user gesture
      // just happened — the one situation where sidePanel.open() is allowed.
      const tabId = typeof msg.tabId === 'number' ? msg.tabId : sender.tab?.id
      if (tabId === undefined) { sendResponse({ ok: false }); return true }
      ;(async () => {
        try {
          if (supportsFirefoxSidebar) {
            await nativeBrowser.sidebarAction.open()
          } else if (supportsChromeSidepanel && typeof chromeGlobal.sidePanel.open === 'function') {
            await chromeGlobal.sidePanel.open({ tabId })
            sidebarClosedTabs.delete(tabId)
          } else {
            sendResponse({ ok: false })
            return
          }
          sendResponse({ ok: true })
        } catch (error) {
          console.warn('[FlowPick] open side panel refused:', error)
          sendResponse({ ok: false })
        }
      })()
      return true
    }

    if (msg.type === 'CLEAR_LIST') {
      const tabId = msg.tabId as number
      tabMap.delete(tabId)
      sniffControl.forgetTab(tabId)
      // A cleared list must also drop any queued or in-flight header reads,
      // otherwise they would repopulate a page the user just emptied.
      cancelHeaderProbes(tabId)
      bilibiliManagedUrls.delete(tabId)
      platformManagedUrls.delete(tabId)
      platformTaskPriorities.delete(tabId)
      douyinMediaMetadata.delete(tabId)
      douyinNativeTracks.delete(tabId)
      masterPrefixIndex.delete(tabId)
      tabMediaVersion.delete(tabId)
      deleteTabList(tabId)
      updateBadge(tabId)
      for (const key of processedRequests) {
        if (key.startsWith(`${tabId}:`)) {
          processedRequests.delete(key)
        }
      }
      sendResponse(true)
      return true
    }

    // Pause/resume detection for one tab. The panel asks for this every time it
    // opens so a paused tab still reads as paused after the popup closed.
    if (msg.type === 'SET_SNIFFING_PAUSED') {
      const tabId = typeof msg.tabId === 'number' ? msg.tabId : sender.tab?.id
      if (tabId === undefined) { sendResponse({ ok: false }); return true }
      if (sniffControl.setTab(tabId, msg.paused === true)) {
        // "Paused" that leaves queued header reads running is not paused: the
        // worker would keep issuing requests to the page's media servers.
        if (msg.paused === true) cancelHeaderProbes(tabId)
        applySniffState(tabId)
      }
      sendResponse({ ok: true, paused: sniffControl.isPaused(tabId), global: sniffControl.isGlobalPaused() })
      return true
    }

    // The global layer. Kept out of the per-tab message above so a resume-everything
    // can never be mistaken for a single-tab action.
    if (msg.type === 'SET_GLOBAL_SNIFFING') {
      const paused = msg.paused === true
      if (sniffControl.setGlobal(paused)) {
        if (paused) cancelAllHeaderProbes()
        void persistGlobalPause()
        void refreshSniffVisuals()
      }
      sendResponse({ ok: true, global: sniffControl.isGlobalPaused() })
      return true
    }

    if (msg.type === 'GET_SNIFFING_STATE') {
      const tabId = typeof msg.tabId === 'number' ? msg.tabId : sender.tab?.id
      sendResponse({
        ok: tabId !== undefined,
        paused: tabId !== undefined && sniffControl.isPaused(tabId),
        global: sniffControl.isGlobalPaused(),
        tabPaused: tabId !== undefined && sniffControl.isTabPaused(tabId),
        scope: tabId !== undefined ? sniffControl.scopeFor(tabId) : 'none',
      })
      return true
    }

    // Re-detect without reloading. Fanning out to every frame matters: a player
    // inside an iframe owns media the top document never sees, and a reload was
    // the only way to re-walk it before this message existed.
    if (msg.type === 'RESCAN_TAB') {
      const tabId = typeof msg.tabId === 'number' ? msg.tabId : sender.tab?.id
      if (tabId === undefined) { sendResponse({ ok: false }); return true }
      ;(async () => {
        let frames: Array<{ frameId?: number }> = []
        try {
          frames = await (browser as any).webNavigation.getAllFrames({ tabId }) ?? []
        } catch { /* a frame that cannot be listed simply has no listener */ }
        const targets = frames.length ? frames : [{ frameId: 0 }]
        await Promise.all(targets.map(frame =>
          browser.tabs.sendMessage(tabId, { type: 'FLOWPICK_RESCAN_PAGE' }, frame.frameId === undefined ? undefined : { frameId: frame.frameId })
            .catch(() => undefined),
        ))
        sendResponse({ ok: true, frames: targets.length })
      })()
      return true
    }

    if (msg.type === 'GET_LIST') {
      const tabId = msg.tabId as number
      uiListeningTabs.set(tabId, Date.now())
      const mediaMap = tabMap.get(tabId)
    const list: Array<{url: string, format: string, size?: number, width?: number, height?: number, detectedAt?: number, category?: MediaCategory, requestHeaders?: Record<string, string>, captureId?: string, frameId?: number, trackCount?: number, mseComplete?: boolean, groupId?: string, groupRole?: string, groupLabel?: string, groupMasterId?: string, variantBandwidth?: number, audioUrl?: string, audioOptions?: Array<{ url: string, label: string }>, duration?: number, coverUrl?: string, tabTitle?: string, isLiveStream?: boolean, drm?: boolean}> = []
      if (mediaMap) {
        mediaMap.forEach((entry, url) => {
      list.push({ url, format: entry.format, size: entry.size, width: entry.width, height: entry.height, detectedAt: entry.detectedAt, category: entry.category, requestHeaders: entry.requestHeaders, captureId: entry.captureId, frameId: entry.frameId, trackCount: entry.trackCount, mseComplete: entry.mseComplete, groupId: entry.groupId, groupRole: entry.groupRole, groupLabel: entry.groupLabel, groupMasterId: entry.groupMasterId, variantBandwidth: entry.variantBandwidth, audioUrl: entry.audioUrl, audioOptions: entry.audioOptions, duration: entry.duration, coverUrl: entry.coverUrl, tabTitle: entry.tabTitle, isLiveStream: entry.isLiveStream, drm: entry.drm })
        })
      }
      sendResponse(list)
      return true
    }

    if (msg.type === 'GET_CURRENT_TAB') {
      sendResponse(sender.tab)
      return true
    }

    if (msg.type === 'CANCEL_MEDIA_METADATA_BATCH') {
      const taskId = String(msg.taskId || '')
      metadataBatchControllers.get(taskId)?.abort()
      metadataBatchControllers.delete(taskId)
      sendResponse({ ok: true })
      return true
    }

    if (msg.type === 'GET_MEDIA_METADATA_BATCH') {
      const request = msg as MetadataBatchRequest
      const tabId = request.tabId
      const owner = tabMap.get(tabId)
      const taskId = request.taskId
      const items = Array.isArray(request.items) ? request.items.slice(0, 500) : []
      metadataBatchControllers.get(taskId)?.abort()
      const controller = new AbortController()
      metadataBatchControllers.set(taskId, controller)
      ;(async () => {
        try {
          const results = await mapWithConcurrency<MetadataBatchItem, MetadataBatchResult>(items, 6, async item => {
            controller.signal.throwIfAborted()
            try {
              const sizeResult = item.needSize
                ? await fetchContentLength(item.url, item.requestHeaders, controller.signal)
                : null
              controller.signal.throwIfAborted()
              return {
                key: item.key,
                url: item.url,
                size: sizeResult?.ok ? sizeResult.size : undefined,
                removed: false,
              }
            } catch (error) {
              if (controller.signal.aborted) throw error
              // Metadata is optional. A CDN can reject HEAD/Range probes while
              // the original media remains playable and downloadable, so a
              // probe failure must never delete the item.
              return {
                key: item.key,
                url: item.url,
                error: (error as Error).message,
                removed: false,
              }
            }
          })

          controller.signal.throwIfAborted()
          const mediaMap = tabMap.get(tabId)
          if (mediaMap !== owner) { sendResponse({ ok: false, stale: true, results: [] }); return }
          let changed = false
          let removedAny = false
          if (mediaMap) {
            for (const result of results) {
              const entry = mediaMap.get(result.url)
              if (!entry) continue
              const format = entry.format.toLowerCase()

              // `removed` is reserved for an explicit, authoritative removal
              // result. Optional metadata probe failures never set it.
              if (result.removed) {
                mediaMap.delete(result.url)
                changed = true
                removedAny = true
                continue
              }

              if (typeof result.size === 'number' && !['m3u8', 'mpd', 'mse'].includes(format)) {
                const group = getFormatGroup(format)
                const minKB = group ? (currentSettings.sniffingRules[group]?.minSizeKB ?? 0) : 0
                if (minKB > 0 && result.size < minKB * 1024) {
                  mediaMap.delete(result.url)
                  result.removed = true
                  changed = true
                  removedAny = true
                  continue
                }
              }
              const nextEntry = {
                ...entry,
                size: typeof result.size === 'number' ? result.size : entry.size,
              }
              if (nextEntry.size !== entry.size) {
                mediaMap.set(result.url, nextEntry)
                changed = true
              }
            }
            if (changed) await saveTabList(tabId, mediaMap)
            if (removedAny) {
              try { updateBadge(tabId) } catch {}
              broadcastDebounced(tabId)
            }
          }
          sendResponse({ ok: true, items: results })
        } catch (error) {
          if (controller.signal.aborted) sendResponse({ ok: false, cancelled: true, items: [] })
          else sendResponse({ ok: false, error: (error as Error).message, items: [] })
        } finally {
          if (metadataBatchControllers.get(taskId) === controller) metadataBatchControllers.delete(taskId)
        }
      })()
      return true
    }
    // popup 获取到 duration / width / height / size 后写回 MediaEntry 持久化（跨 popup 会话保留）
    if (msg.type === 'UPDATE_MEDIA_META') {
      const tabId = msg.tabId as number
      const url = msg.url as string
      const mediaMap = tabMap.get(tabId)
      if (!mediaMap) { sendResponse({ ok: false }); return true }
      const entry = mediaMap.get(url)
      if (!entry) { sendResponse({ ok: false }); return true }
      mediaMap.set(url, {
        ...entry,
        duration: typeof msg.duration === 'number' ? msg.duration : entry.duration,
        width: typeof msg.width === 'number' ? msg.width : entry.width,
        height: typeof msg.height === 'number' ? msg.height : entry.height,
        size: typeof msg.size === 'number' ? msg.size : entry.size,
        // Playback is the only place DRM surfaces, and it surfaces once. Persist
        // it so every later render can badge the card instead of making the user
        // rediscover the wall by clicking play again.
        drm: typeof msg.drm === 'boolean' ? msg.drm : entry.drm,
      })
      saveTabList(tabId, mediaMap).catch(() => {})
      // The list is stale after a DRM flag lands; a size-only patch is not worth
      // a full broadcast.
      if (typeof msg.drm === 'boolean') broadcastDebounced(tabId)
      sendResponse({ ok: true })
      return true
    }


    if (msg.type === 'GET_SETTINGS') {
      loadSettings().then(s => sendResponse(s))
      return true
    }

    if (msg.type === 'SAVE_SETTINGS') {
      settingsSaveQueue = settingsSaveQueue
        .catch(() => {})
        .then(() => saveSettings(msg.settings))
      try {
        await settingsSaveQueue
        sendResponse({ ok: true })
      } catch (error) {
        sendResponse({ ok: false, error: String(error) })
      }
      return true
    }

    if (msg.type === 'CLOSE_SIDEBAR_FOR_TAB') {
      const tabId = msg.tabId as number
      if (supportsFirefoxSidebar) {
        nativeBrowser.sidebarAction.close().catch(() => {})
      } else if (tabId !== undefined) {
        sidebarClosedTabs.add(tabId)
        if (supportsChromeSidepanel) {
          chromeGlobal.sidePanel.setOptions({ tabId, enabled: false }).catch(() => {})
        }
      }
      sendResponse({ ok: true })
      return true
    }

    if (msg.type === 'PREPARE_MEDIA_PLAYBACK') {
      const url = String(msg.url || '')
      const format = String(msg.format || '').toLowerCase()
      const referrer = String(msg.referrer || '')
      const authHeaders = msg.requestHeaders && typeof msg.requestHeaders === 'object'
        ? msg.requestHeaders as Record<string, string>
        : undefined
      ;(async () => {
        try {
          await ensureProxyHeaderRule(url, referrer, authHeaders)
          if (format !== 'mpd') {
            sendResponse({ ok: true, drm: false })
            return
          }

          const headers: Record<string, string> = { 'X-FlowPick-Proxy': '1' }
          if (referrer) headers['X-FlowPick-Referer'] = referrer
          if (authHeaders) {
            for (const [name, value] of Object.entries(authHeaders)) {
              const normalized = name.toLowerCase()
              if (normalized === 'referer' || normalized === 'origin'
                || normalized === 'cookie' || normalized === 'user-agent') continue
              headers[name] = value
            }
          }
          const response = await fetch(url, { headers, cache: 'no-store' })
          if (!response.ok) {
            sendResponse({ ok: false, status: response.status, error: `HTTP ${response.status}` })
            return
          }
          const manifest = await response.text()
          const drm = /<ContentProtection\b|widevine|playready|com\.microsoft\.playready|urn:uuid:edef8ba9|cenc:pssh/i.test(manifest)

          // 为 MPD 中显式出现的跨主机 BaseURL/资源 URL 安装同样的临时规则。
          const candidates = new Set<string>([url])
          for (const match of manifest.matchAll(/https?:\/\/[^\s"'<>]+/gi)) candidates.add(match[0])
          for (const match of manifest.matchAll(/<BaseURL[^>]*>([^<]+)<\/BaseURL>/gi)) {
            try { candidates.add(new URL(match[1]!.trim(), url).toString()) } catch {}
          }
          await Promise.all([...candidates].map(candidate => ensureProxyHeaderRule(candidate, referrer, authHeaders).catch(() => {})))
          sendResponse({ ok: true, drm })
        } catch (error) {
          sendResponse({ ok: false, error: (error as Error).message })
        }
      })()
      return true
    }
    if (msg.type === 'PROXY_FETCH') {
      const { url, options } = msg
      try {
        if (!/^https?:$/.test(new URL(url).protocol)) throw new Error('unsupported-proxy-url')
      } catch {
        sendResponse({ ok: false, error: 'unsupported-proxy-url' })
        return true
      }
      const requestId = (msg.requestId as string) || `${Date.now()}-${Math.random().toString(36).slice(2)}`
      const requestKey = proxyRequestKey(sender, requestId)
      if (pendingProxyFetches.has(requestKey)) {
        sendResponse({ ok: false, error: 'duplicate-proxy-request' })
        return true
      }
      const tabId = sender?.tab?.id
      const controller = new AbortController()
      pendingProxyFetches.set(requestKey, { controller, tabId })
      ;(async () => {
        let releaseContext: (() => void) | undefined
        try {
          const contextHeaders = Object.entries(options?.authHeaders || {}).sort(([a], [b]) => a.localeCompare(b))
          releaseContext = await proxyContexts.acquire(url, JSON.stringify([options?.referrer || '', contextHeaders]), controller.signal)
          // 剔除 options.headers 中可能携带的缓存/条件请求头（无论来源），
          // 配合 cache:'no-store' 让本次 fetch 走网络而非 HTTP 缓存，避免拿到 206 局部响应
          const headers: Record<string, string> = {}
          if (options?.headers) {
            for (const [k, v] of Object.entries(options.headers)) {
              if (!CACHE_HEADER_NAMES.has(String(k).toLowerCase())) {
                headers[k] = v as string
              }
            }
          }
          // 合并 authHeaders（cookie、authorization 等），优先 options 里显式提供的值
          if (options?.authHeaders) {
            for (const [k, v] of Object.entries(options.authHeaders)) {
              const normalized = k.toLowerCase()
              // Forbidden/special headers are injected by DNR/webRequest.
              // Putting them on fetch directly is unreliable and may create
              // duplicate Referer operations in Chromium.
              if (normalized === 'referer' || normalized === 'origin'
                || normalized === 'cookie' || normalized === 'user-agent'
                || normalized === 'x-flowpick-proxy' || normalized === 'x-flowpick-referer') continue
              if (!headers[k]) headers[k] = v as string
            }
          }
          // 带 X-FlowPick-Proxy 标记，交给 onBeforeSendHeaders 在 webRequest 层
          // 剥离 Origin（绕过跨域/来源校验）并注入 Referer（绕过防盗链）。
          // 注意：Referer 是 fetch 的禁止头，直接写进 headers 会被浏览器丢弃，
          // 因此必须通过 X-FlowPick-Referer 中转，由 onBeforeSendHeaders 落地。
          // 仅当显式 proxyHeader:false 时才不加标记（走裸请求）。
          const useProxyHeader = options?.proxyHeader !== false
          if (useProxyHeader) {
            headers['X-FlowPick-Proxy'] = '1'
            if (options?.referrer) {
              headers['X-FlowPick-Referer'] = options.referrer
            }
          }
          // Chrome 下提前注册 DNR 规则，携带 Referer 和认证头（cookie 等禁止头只能由 DNR 注入）
          if (options?.referrer || options?.authHeaders) {
            try {
              await ensureProxyHeaderRule(url, options.referrer || '', options.authHeaders)
            } catch (_) {}
          }
          const response = await fetch(url, { headers, signal: controller.signal, cache: 'no-store' })
          if (!response.ok) {
            // Queue requests must remain bounded even when a server returns a large error page.
            let bodyText = ''
            if (options?.maxBytes) await response.body?.cancel()
            else bodyText = await response.text()
            sendResponse({ ok: false, status: response.status, error: `HTTP ${response.status}: ${bodyText.substring(0, 200)}` })
            return
          }
          let arrayBuffer: ArrayBuffer
          if (Number.isSafeInteger(options?.maxBytes) && options.maxBytes > 0) {
            const maximum = Math.min(options.maxBytes, 16 * 1024 * 1024)
            if (Number(response.headers.get('content-length')) > maximum) {
              await response.body?.cancel()
              throw new Error('queue-response-too-large')
            }
            if (!response.body) throw new Error('empty-download')
            const reader = response.body.getReader()
            const chunks: Uint8Array[] = []
            let length = 0
            try {
              for (;;) {
                const chunk = await reader.read()
                if (chunk.done) break
                length += chunk.value.byteLength
                if (length > maximum) { await reader.cancel(); throw new Error('queue-response-too-large') }
                chunks.push(chunk.value)
              }
            } finally { reader.releaseLock() }
            const buffer = new Uint8Array(length)
            let position = 0
            for (const chunk of chunks) { buffer.set(chunk, position); position += chunk.byteLength }
            arrayBuffer = buffer.buffer
          } else {
            arrayBuffer = await response.arrayBuffer()
          }
          if (arrayBuffer.byteLength === 0) throw new Error('empty-download')
          const bytes = new Uint8Array(arrayBuffer)
          let binary = ''
          for (let i = 0; i < bytes.length; i += 32768) {
            binary += String.fromCharCode(...bytes.subarray(i, i + 32768))
          }
          const responseHeaders: Record<string, string> = {}
          response.headers.forEach((value, key) => { responseHeaders[key] = value })
          // 必须用 base64 回传：runtime 消息（content ↔ background）是 JSON 序列化，
          // 无法承载 ArrayBuffer（会丢失/序列化失败导致端口异常）。base64 仅 +33%，
          // 是这条通道传二进制的唯一可靠方式；转发到页面那一跳再用 transfer 零拷贝。
          sendResponse({
            ok: true,
            status: response.status,
            headers: responseHeaders,
            data: btoa(binary),
          })
        } catch (e: any) {
          if (e?.name === 'AbortError') {
            // 标签页关闭或页面主动取消：静默中止，不再回传（页面已不存在）
            return
          }
          sendResponse({ ok: false, error: e.message })
        } finally {
          releaseContext?.()
          if (pendingProxyFetches.get(requestKey)?.controller === controller) pendingProxyFetches.delete(requestKey)
        }
      })()
      return true
    }

    if (msg.type === 'PROXY_FETCH_CANCEL') {
      const { requestId } = msg
      const requestKey = proxyRequestKey(sender, requestId)
      const entry = requestId ? pendingProxyFetches.get(requestKey) : undefined
      if (entry) {
        entry.controller.abort()
        pendingProxyFetches.delete(requestKey)
      }
      sendResponse({ ok: true })
      return true
    }

    // 由扩展进程发起系统通知（页面/网页端请求代发，绕过网页通知授权与弹出层关闭丢失问题）
    if (msg.type === 'FLOWPICK_NOTIFY') {
      const { title, body, tag, pageUrl } = msg
      if (pageUrl) notifyPages.set(tag, pageUrl)
      try {
        await browser.notifications.create(String(tag), {
          type: 'basic',
          iconUrl: browser.runtime.getURL('/icon/128.png'),
          title: title || 'FlowPick',
          message: body || '',
        })
      } catch (e) {
        console.warn('[FlowPick] notification failed:', e)
      }
      sendResponse({ ok: true })
      return true
    }

    // Manual removal of one row. The URL is remembered so re-sniffing cannot
    // resurrect it, which is what makes a per-item delete actually stick.
    if (msg.type === 'DISMISS_MEDIA') {
      const tabId = typeof msg.tabId === 'number' ? msg.tabId : sender.tab?.id
      if (tabId === undefined) { sendResponse({ ok: false }); return true }
      const urls = Array.isArray(msg.urls)
        ? msg.urls.filter((url: unknown): url is string => typeof url === 'string' && url.length > 0)
        : (typeof msg.url === 'string' && msg.url ? [msg.url] : [])
      if (!urls.length) { sendResponse({ ok: false }); return true }
      let dismissed = dismissedMedia.get(tabId)
      if (!dismissed) { dismissed = new Set(); dismissedMedia.set(tabId, dismissed) }
      const mediaMap = tabMap.get(tabId)
      let removedAny = false
      for (const url of urls) {
        dismissed.add(url)
        if (mediaMap?.delete(url)) removedAny = true
      }
      // Variants and separated-audio children live as their own entries; a
      // dismissed master that left them behind would look like a ghost row.
      if (mediaMap) {
        for (const [candidateUrl, entry] of mediaMap) {
          if (entry.groupMasterId && dismissed.has(entry.groupMasterId)) {
            mediaMap.delete(candidateUrl)
            removedAny = true
          }
        }
      }
      if (removedAny) {
        saveTabList(tabId, mediaMap!).catch(() => {})
        try { updateBadge(tabId) } catch {}
        broadcastDebounced(tabId)
      }
      sendResponse({ ok: true, removed: removedAny })
      return true
    }

    return false
  }

  function addMedia(url: string, tabId: number, format: string, size?: number, category: MediaCategory = 'media', requestHeaders?: Record<string, string>, extra?: { captureId?: string; frameId?: number; trackCount?: number; mseComplete?: boolean }, contentType?: string, tabTitle?: string) {
    // A paused tab still runs its page hooks; the pause has to be enforced here,
    // at the single funnel every capture path goes through, or network sniffing
    // would keep growing the list under a button that says it is paused. The
    // global switch is checked first because it outranks any per-tab resume.
    if (sniffControl.isPaused(tabId)) return
    const normalizedUrl = normalizeInstagramMediaUrl(url, tabPageUrls.get(tabId))
    if (normalizedUrl !== url) {
      url = normalizedUrl
      size = undefined
    }
    // Same funnel argument as the pause switch: a resource the user deleted must
    // stay deleted, no matter which capture path announces it next.
    if (dismissedMedia.get(tabId)?.has(url)) return
    const recovered = recentMedia.get(tabId)?.get(url)
    if (recovered && Date.now() - recovered.at < 30_000) {
      size ??= recovered.entry.size
      contentType ??= recovered.entry.contentType
      requestHeaders = mergeCapturedRequestHeaders(recovered.entry.requestHeaders, requestHeaders)
    }
    if (url.startsWith('blob:') || url.startsWith('data:')) return
    if (bilibiliManagedUrls.get(tabId)?.has(url) || platformManagedUrls.get(tabId)?.has(url)) return
    const instagramIdentity = instagramTrackIdentity(url)
    if (instagramIdentity && [...(platformManagedUrls.get(tabId) || [])].some(candidate => instagramTrackIdentity(candidate) === instagramIdentity)) return
    if (!tabMap.has(tabId)) {
      tabMap.set(tabId, new Map())
    }
    const mediaMap = tabMap.get(tabId)!
    let equivalentStreamEntry: MediaEntry | undefined
    let collapsedStreamAliases = false
    const streamIdentity = getStreamResourceIdentity(url, format)
    if (streamIdentity) {
      const aliases: Array<[string, MediaEntry]> = []
      for (const [candidateUrl, candidateEntry] of mediaMap) {
        if (candidateUrl === url) continue
        if (candidateEntry.groupRole === 'variant' || candidateEntry.groupRole === 'audio' || candidateEntry.groupRole === 'subtitle' || candidateEntry.groupRole === 'segment') continue
        if (getStreamResourceIdentity(candidateUrl, candidateEntry.format) === streamIdentity) {
          aliases.push([candidateUrl, candidateEntry])
        }
      }
      if (aliases.length) {
        // Prefer the newest alias as the metadata base, then fill any fields it
        // lacks from older parses (most importantly duration/estimated size).
        aliases.sort((a, b) => (b[1].detectedAt ?? 0) - (a[1].detectedAt ?? 0))
        equivalentStreamEntry = { ...aliases[0]![1] }
        for (const [, entry] of aliases.slice(1)) {
          equivalentStreamEntry.duration ??= entry.duration
          equivalentStreamEntry.size ??= entry.size
          equivalentStreamEntry.width ??= entry.width
          equivalentStreamEntry.height ??= entry.height
          equivalentStreamEntry.coverUrl ??= entry.coverUrl
          equivalentStreamEntry.tabTitle ??= entry.tabTitle
          equivalentStreamEntry.contentType ??= entry.contentType
          equivalentStreamEntry.requestHeaders = mergeCapturedRequestHeaders(entry.requestHeaders, equivalentStreamEntry.requestHeaders)
          equivalentStreamEntry.sourceFrameIds = [...new Set([
            ...(equivalentStreamEntry.sourceFrameIds ?? []),
            ...(entry.sourceFrameIds ?? []),
          ])]
        }

        const aliasUrls = new Set(aliases.map(([aliasUrl]) => aliasUrl))
        for (const [candidateUrl, candidateEntry] of mediaMap) {
          if (aliasUrls.has(candidateUrl) || (candidateEntry.groupMasterId && aliasUrls.has(candidateEntry.groupMasterId))) {
            mediaMap.delete(candidateUrl)
          }
        }
        collapsedStreamAliases = true
        bumpTabVersion(tabId)
      }
    }
    const sourceFrame = extra?.frameId ?? 0
    const sourceFrameIds = [...new Set([
      ...(mediaMap.get(url)?.sourceFrameIds ?? []),
      ...(equivalentStreamEntry?.sourceFrameIds ?? []),
      sourceFrame,
    ])]
    // 资源嗅探时刻的网页标题（优先用传入的 tabTitle，否则从缓存 Map 取）
    const effectiveTabTitle = tabTitle ?? tabPageTitles.get(tabId)

    // ts/.m4s 分片自动关联到同 tab 的 m3u8 master（按 URL 路径前缀最长匹配）
    // 用 masterPrefixIndex 做 O(1) 查找，替代此前对整个 mediaMap 的 O(N) 线性扫描
    if ((format === 'ts' || format === 'm4s') && !extra?.captureId) {
      const bestMaster = findMasterBySegmentUrl(tabId, mediaMap, url)
      if (bestMaster) {
        if (!mediaMap.has(url)) {
          if (mediaMap.size >= (currentSettings.maxItems ?? 1000)) {
            const oldestKey = mediaMap.keys().next().value
            if (oldestKey !== undefined) {
              mediaMap.delete(oldestKey)
              bumpTabVersion(tabId)
            }
          }
          mediaMap.set(url, {
            format,
            size,
            detectedAt: Date.now(),
            category,
            requestHeaders,
            groupId: bestMaster,
            groupRole: 'segment',
            groupMasterId: bestMaster,
            tabTitle: effectiveTabTitle,
            sourceFrameIds,
          })
          saveTabList(tabId, mediaMap).catch(() => {})
          try { updateBadge(tabId) } catch {}
          broadcastDebounced(tabId)
        }
        return
      }
    }

    let exactExisting = mediaMap.get(url)
    if (exactExisting && equivalentStreamEntry) {
      exactExisting = {
        ...equivalentStreamEntry,
        ...exactExisting,
        duration: exactExisting.duration ?? equivalentStreamEntry.duration,
        size: exactExisting.size ?? equivalentStreamEntry.size,
        width: exactExisting.width ?? equivalentStreamEntry.width,
        height: exactExisting.height ?? equivalentStreamEntry.height,
        coverUrl: exactExisting.coverUrl ?? equivalentStreamEntry.coverUrl,
        tabTitle: exactExisting.tabTitle ?? equivalentStreamEntry.tabTitle,
        contentType: exactExisting.contentType ?? equivalentStreamEntry.contentType,
        requestHeaders: mergeCapturedRequestHeaders(equivalentStreamEntry.requestHeaders, exactExisting.requestHeaders),
        sourceFrameIds,
        groupId: exactExisting.groupRole === 'master' || equivalentStreamEntry.groupRole === 'master'
          ? url
          : exactExisting.groupId ?? equivalentStreamEntry.groupId,
        groupRole: exactExisting.groupRole ?? equivalentStreamEntry.groupRole,
        groupMasterId: undefined,
      }
      mediaMap.set(url, exactExisting)
    }
    if (exactExisting && format !== 'mse') {
      // 页面世界的 fetch/XHR hook 会比响应头更早上报同一个 URL。不要直接
      // 丢弃响应头里的认证信息和媒体类型；这也是分离流无法被配对的根因。
      // Content-Type 是比 URL 后缀更强的证据：例如动态 HLS 入口可以以 .mp4 结尾。
      const responseFormat = contentType ? detectMediaFromContentType(contentType) : null
      const upgradedFormat = responseFormat ?? exactExisting.format
      const upgradedContentType = contentType ?? exactExisting.contentType
      const upgradedHeaders = mergeCapturedRequestHeaders(exactExisting.requestHeaders, requestHeaders)
      const upgradedSize = upgradedFormat === 'm3u8' || upgradedFormat === 'mpd'
        ? exactExisting.size
        : exactExisting.size ?? size
      const upgradedTitle = exactExisting.tabTitle ?? effectiveTabTitle
      const formatChanged = upgradedFormat !== exactExisting.format
      if (collapsedStreamAliases || formatChanged
        || upgradedContentType !== exactExisting.contentType
        || upgradedHeaders !== exactExisting.requestHeaders
        || upgradedSize !== exactExisting.size
        || upgradedTitle !== exactExisting.tabTitle || !exactExisting.sourceFrameIds?.includes(sourceFrame)) {
        mediaMap.set(url, {
          ...exactExisting,
          format: upgradedFormat,
          contentType: upgradedContentType,
          requestHeaders: upgradedHeaders,
          size: upgradedSize,
          tabTitle: upgradedTitle,
          sourceFrameIds,
        })
        if ((collapsedStreamAliases || formatChanged) && (exactExisting.format === 'm3u8' || exactExisting.format === 'mpd'
          || upgradedFormat === 'm3u8' || upgradedFormat === 'mpd')) bumpTabVersion(tabId)
        if (upgradedContentType) tryGroupVideoAudio(url, tabId, upgradedContentType, upgradedSize)
        saveTabList(tabId, mediaMap).catch(() => {})
        broadcastDebounced(tabId)
      }
      // Re-run grouping for restored/persisted manifests as well. The
      // per-page manifest cache keeps this cheap, while allowing newly added
      // child roles (such as subtitle renditions) to migrate old entries.
      if (upgradedFormat === 'm3u8' || upgradedFormat === 'mpd') {
        parseAndGroupManifest(url, tabId, upgradedFormat, upgradedHeaders).catch(() => {})
      } else {
        // A restored entry (or one whose format only just resolved to MP4) still
        // deserves a header read; the queue dedupes by URL.
        queueHeaderProbe(tabId, url, upgradedFormat, mediaMap.get(url))
      }
      return
    }
    const existing = equivalentStreamEntry
    if (mediaMap.size >= (currentSettings.maxItems ?? 1000)) {
      const oldestKey = mediaMap.keys().next().value
      if (oldestKey !== undefined) {
        mediaMap.delete(oldestKey)
        bumpTabVersion(tabId)
      }
    }
    // m3u8/mpd 的 Content-Length 是 manifest 文本文件大小（几 KB），不是视频总大小，不存
    const effectiveSize = (format === 'm3u8' || format === 'mpd') ? existing?.size : (size ?? existing?.size)
    // FLV/MPEG-TS 无 Content-Length 视为直播流（HTTP-FLV 直播的典型特征）
    const isLiveStream = (format === 'flv' || format === 'ts')
      ? (effectiveSize === undefined && !existing?.size)
      : existing?.isLiveStream
    mediaMap.set(url, {
      ...existing,
      format,
      size: effectiveSize,
      detectedAt: existing?.detectedAt ?? Date.now(),
      category: existing?.category ?? category,
      requestHeaders: mergeCapturedRequestHeaders(existing?.requestHeaders, requestHeaders),
      captureId: extra?.captureId ?? existing?.captureId,
      frameId: extra?.frameId ?? existing?.frameId,
      sourceFrameIds,
      trackCount: extra?.trackCount ?? existing?.trackCount,
      mseComplete: extra?.mseComplete ?? existing?.mseComplete,
      contentType: contentType ?? existing?.contentType,
      tabTitle: effectiveTabTitle ?? existing?.tabTitle,
      isLiveStream,
      groupId: existing?.groupRole === 'master' ? url : existing?.groupId,
      groupMasterId: undefined,
    })
    // m3u8/mpd 是潜在 master，bump 版本使前缀索引在下次分片查找时重建
    if (format === 'm3u8' || format === 'mpd') bumpTabVersion(tabId)
    saveTabList(tabId, mediaMap).catch(() => {})
    try { updateBadge(tabId) } catch {}

    // 音视频分离流分组（B站/YouTube/抖音等）
    if (contentType) {
      tryGroupVideoAudio(url, tabId, contentType, size)
    }

    broadcastDebounced(tabId)

    // 异步解析 m3u8/mpd master manifest，建立 variant 分组
    if (format === 'm3u8' || format === 'mpd') {
      parseAndGroupManifest(url, tabId, format as 'm3u8' | 'mpd', requestHeaders).catch(() => {})
    }

    // 普通 MP4/WebM：容器头里就写着时长和分辨率，发一个 128KB 的 Range 就能读到，
    // 不必等面板里的 <video> 去加载——面板关着的时候也能补全。
    queueHeaderProbe(tabId, url, format, mediaMap.get(url))
  }

  function isMissingTabError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error)
    return /no tab with id|invalid tab id|tab (?:was )?not found/i.test(message)
  }

  function purgeTabState(tabId: number) {
    cancelHeaderProbes(tabId)
    // A close event can arrive while the worker is restoring its metadata.
    void recordingStore.ready.then(async () => {
      const targetSession = recordingSessionsByTarget.get(tabId)
      if (targetSession) await closeRecordingSession(targetSession, false)
      const recordingTarget = recordingTargetBySource.get(tabId)
      if (recordingTarget !== undefined) {
        const sourceSession = recordingSessionsByTarget.get(recordingTarget)
        recordingTargetBySource.delete(tabId)
        if (sourceSession) {
          sourceSession.active = false
          recordingSessionsByTarget.delete(recordingTarget)
          browser.tabs.sendMessage(recordingTarget, {
            type: 'FLOWPICK_RECORDING_SESSION_STATE',
            state: 'source-closed',
            sessionId: sourceSession.id,
          }).catch(() => undefined)
        }
      }
      await recordingStore.save()
    }).catch(error => console.warn('[FlowPick] Recording session cleanup failed:', error))
    const badgeTimer = badgeUpdateTimers.get(tabId)
    if (badgeTimer) clearTimeout(badgeTimer)
    badgeUpdateTimers.delete(tabId)
    const broadcastTimer = broadcastDebounceTimers.get(tabId)
    if (broadcastTimer) clearTimeout(broadcastTimer)
    broadcastDebounceTimers.delete(tabId)

    for (const key of processedRequests) {
      if (key.startsWith(`${tabId}:`)) processedRequests.delete(key)
    }
    for (const [requestId, request] of pendingRequestSessions) {
      if (request.tabId === tabId) {
        pendingRequestSessions.delete(requestId)
        pendingRequestHeaders.delete(requestId)
      }
    }
    // 中止已关闭标签页发起的代理请求，避免 Service Worker 继续下载。
    for (const [requestId, request] of pendingProxyFetches) {
      if (request.tabId === tabId) {
        request.controller.abort()
        pendingProxyFetches.delete(requestId)
      }
    }

    pendingDownloads.delete(tabId)
    tabMap.delete(tabId)
    pageSessions.remove(tabId)
    persistPageSessions()
    recentMedia.delete(tabId)
    bilibiliManagedUrls.delete(tabId)
    platformManagedUrls.delete(tabId)
    platformTaskPriorities.delete(tabId)
    douyinMediaMetadata.delete(tabId)
    douyinNativeTracks.delete(tabId)
    tabPageUrls.delete(tabId)
    tabPageTitles.delete(tabId)
    sidebarClosedTabs.delete(tabId)
    sidePanelPorts.delete(tabId)
    masterPrefixIndex.delete(tabId)
    tabMediaVersion.delete(tabId)
    uiListeningTabs.delete(tabId)
    deleteTabList(tabId).catch(() => {})
  }

  async function refreshBadgesForLiveTabs() {
    try {
      const tabs = await browser.tabs.query({})
      const liveTabIds = new Set<number>()
      for (const tab of tabs) {
        if (typeof tab.id === 'number') liveTabIds.add(tab.id)
      }
      // Session storage may retain entries for tabs that disappeared while the
      // background worker was asleep. Remove those before updating badges.
      for (const tabId of [...tabMap.keys()]) {
        if (!liveTabIds.has(tabId)) purgeTabState(tabId)
      }
      for (const tabId of liveTabIds) updateBadge(tabId)
    } catch (error) {
      console.warn('[FlowPick] failed to refresh toolbar badges:', error)
    }
  }

  function updateBadge(tabId: number) {
    // Media requests often arrive in bursts. Coalesce them so tab validation
    // and toolbar API calls run once for the latest state.
    const existingTimer = badgeUpdateTimers.get(tabId)
    if (existingTimer) clearTimeout(existingTimer)
    badgeUpdateTimers.set(tabId, setTimeout(() => {
      badgeUpdateTimers.delete(tabId)
      applyBadge(tabId).catch((error) => {
        // applyBadge handles expected browser errors; this is a final guard so
        // no toolbar update can surface as an unhandled Promise rejection.
        console.warn('[FlowPick] unexpected badge update failure:', error)
      })
    }, 30))
  }

  async function applyBadge(tabId: number) {
    try {
      // The tab can be removed after a request was captured but before this
      // deferred badge update runs.
      await browser.tabs.get(tabId)
    } catch (error) {
      if (isMissingTabError(error)) {
        purgeTabState(tabId)
        return
      }
      throw error
    }

    const mediaMap = tabMap.get(tabId)
    let count = 0
    mediaMap?.forEach((entry) => {
      // Popup counters represent user-facing cards. Variants, separated audio
      // and segments are children of one master card and must never inflate the
      // toolbar badge, even when legacy data is missing its group id.
      if (entry.groupRole === 'variant' || entry.groupRole === 'audio' || entry.groupRole === 'subtitle' || entry.groupRole === 'segment') return

      const format = entry.format.toLowerCase()
      const group = getFormatGroup(format)
      if (group && currentSettings.sniffingRules[group]?.enabled === false) return
      // Match useMediaFilters' persistent minimum-size filter. Temporary UI
      // filters (search, resolution, manual size range) intentionally do not
      // change the extension badge.
      const isStream = format === 'm3u8' || format === 'mpd' || format === 'mse' || format === 'flv'
      if (!isStream && entry.size != null && group) {
        const minSizeKB = currentSettings.sniffingRules[group]?.minSizeKB ?? 0
        if (minSizeKB > 0 && entry.size < minSizeKB * 1024) return
      }
      count++
    })
    const action = (browser as any).action || (browser as any).browserAction
    if (!action) return
    // A paused tab shows a "blocked" icon and no count. A red "12" next to a
    // slash reads as "12 things blocked", when it actually means "12 things that
    // were already there before you paused" — the two signals must not coexist.
    const paused = sniffControl.isPaused(tabId)
    try {
      const operations: Array<Promise<unknown>> = [
        Promise.resolve(action.setBadgeText({ text: paused || count <= 0 ? '' : count.toString(), tabId })),
        Promise.resolve(action.setBadgeBackgroundColor({ color: '#EF4444', tabId })),
        Promise.resolve(action.setIcon({ path: paused ? pausedIconPath() : normalIconPath(), tabId })),
      ]
      if (action.setBadgeTextColor) {
        operations.push(Promise.resolve(action.setBadgeTextColor({ color: '#FFFFFF', tabId })))
      }
      await Promise.all(operations)
    } catch (error) {
      // A tab may disappear in the small window between tabs.get and these
      // three asynchronous toolbar calls.
      if (isMissingTabError(error)) {
        purgeTabState(tabId)
        return
      }
      console.warn('[FlowPick] failed to update toolbar badge:', error)
    }
  }

  function broadcast(tabId: number, list: Array<{url: string, format: string, size?: number, detectedAt?: number, category?: MediaCategory, requestHeaders?: Record<string, string>, captureId?: string, frameId?: number, trackCount?: number, mseComplete?: boolean, groupId?: string, groupRole?: string, groupLabel?: string, groupMasterId?: string, variantBandwidth?: number, audioUrl?: string, audioOptions?: Array<{ url: string, label: string }>, duration?: number, coverUrl?: string, tabTitle?: string, drm?: boolean}>) {
    browser.runtime.sendMessage({ type: 'LIST_UPDATED', tabId, list }).catch(() => {})
  }

  // ── Sniffing pause: storage, toolbar, menus ─────────────────────────
  // Everything that reads or writes the two pause layers goes through this
  // block, so the toolbar icon, the badge and the two context menus can never
  // disagree about whether detection is running.

  async function loadGlobalPause() {
    try {
      const stored = await browser.storage.local.get(GLOBAL_PAUSE_KEY)
      sniffControl.setGlobal(stored?.[GLOBAL_PAUSE_KEY] === true)
    } catch (error) {
      console.warn('[FlowPick] failed to read the global pause flag:', error)
    }
  }

  async function persistGlobalPause() {
    try {
      await browser.storage.local.set({ [GLOBAL_PAUSE_KEY]: sniffControl.isGlobalPaused() })
    } catch (error) {
      console.warn('[FlowPick] failed to save the global pause flag:', error)
    }
  }

  /** Refresh one tab's icon/badge and tell any open panel about the change. */
  function applySniffState(tabId: number) {
    updateBadge(tabId)
    void syncSniffMenus(tabId)
    browser.runtime.sendMessage({
      type: 'SNIFF_STATE_CHANGED',
      tabId,
      global: sniffControl.isGlobalPaused(),
      tabPaused: sniffControl.isTabPaused(tabId),
      scope: sniffControl.scopeFor(tabId),
    }).catch(() => {})
  }

  /**
   * Repaint every tab. Used for the global switch, which by definition changes
   * the icon on tabs the user is not looking at.
   */
  async function refreshSniffVisuals() {
    try {
      const tabs = await browser.tabs.query({})
      for (const tab of tabs) {
        if (typeof tab.id === 'number') updateBadge(tab.id)
      }
    } catch (error) {
      console.warn('[FlowPick] failed to refresh sniffing state:', error)
    }
    // The panel reads its own tab id, so it needs the message rather than a
    // repaint to update its button.
    browser.runtime.sendMessage({
      type: 'SNIFF_STATE_CHANGED',
      global: sniffControl.isGlobalPaused(),
      scope: 'global',
    }).catch(() => {})
    void syncSniffMenus()
  }

  function sniffMenuLabel(key: 'pauseThisTab' | 'resumeThisTab' | 'pauseAllSites' | 'resumeAllSites'): string {
    // Menu labels live in public/_locales/<code>/messages.json because the worker
    // has no access to the popup's i18n bundle.
    return browser.i18n.getMessage(key) || key
  }

  /**
   * Re-label both menus for the tab the user is on.
   *
   * Menus are global objects whose titles are baked in at creation, so this has
   * to run whenever the active tab or either pause layer changes. Cheap enough
   * for tab activation; it is two `update` calls.
   */
  async function syncSniffMenus(tabId?: number) {
    if (sniffMenuPageId === undefined && sniffMenuActionId === undefined) return
    let target = tabId
    if (target === undefined) {
      try {
        const [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true })
        if (typeof active?.id === 'number') target = active.id
      } catch { /* window may be closing */ }
    }
    const scope = target === undefined ? (sniffControl.isGlobalPaused() ? 'global' : 'none') : sniffControl.scopeFor(target)
    const pageLabel = sniffMenuLabel(pageMenuLabelFor(scope))
    const globalLabel = sniffMenuLabel(globalMenuLabelKey(sniffControl.isGlobalPaused()))
    const menus = (browser as any).menus || (browser as any).contextMenus
    if (!menus) return
    try {
      if (sniffMenuPageId !== undefined) {
        await Promise.resolve(menus.update(sniffMenuPageId, { title: pageLabel }))
      }
    } catch { /* the menu was removed (extension reloaded) */ }
    try {
      if (sniffMenuActionId !== undefined) {
        await Promise.resolve(menus.update(sniffMenuActionId, { title: globalLabel }))
      }
    } catch { /* same */ }
  }

  /**
   * Register the two menus.
   *
   * `contexts: ['action']` puts the second one on the toolbar icon; Firefox MV2
   * spells that `'browser_action'`. Both are created on install/update and again
   * on every worker start, because a menu created only in `onInstalled` is gone
   * after a dev reload or a Firefox restart.
   */
  const MENU_PAGE_ID = 'flowpick-pause-tab'
  const MENU_ACTION_ID = 'flowpick-pause-all'

  function ensureSniffMenus() {
    const menus = (browser as any).menus || (browser as any).contextMenus
    if (!menus?.create) return
    const firefox = import.meta.env.FIREFOX || isFirefoxFamily(navigator.userAgent)
    const actionContext = firefox ? 'browser_action' : 'action'
    // Duplicate ids are the normal path here: every worker wake-up re-runs this.
    // Chrome reports it through lastError (or a rejected promise) rather than
    // throwing, and the existing menu is already correct, so it is ignored.
    const silent = (call: () => unknown) => {
      try {
        const result = call() as any
        if (result && typeof result.catch === 'function') result.catch(() => {})
      } catch { /* duplicate id, or the API is unavailable */ }
    }
    silent(() => menus.create({
      id: MENU_PAGE_ID,
      title: sniffMenuLabel(pageMenuLabelFor('none')),
      contexts: ['page', 'frame'],
    }))
    silent(() => menus.create({
      id: MENU_ACTION_ID,
      title: sniffMenuLabel(globalMenuLabelKey(sniffControl.isGlobalPaused())),
      contexts: [actionContext],
    }))
    sniffMenuPageId = MENU_PAGE_ID
    sniffMenuActionId = MENU_ACTION_ID
    void syncSniffMenus()
  }

  async function handleSniffMenuClick(info: any) {
    const id = String(info?.menuItemId ?? '')
    // `info.tab` is present for page menus; the toolbar menu reports the tab the
    // icon was clicked on the same way in both engines.
    const tabId = typeof info?.tab?.id === 'number' ? info.tab.id : undefined
    if (id === MENU_PAGE_ID) {
      if (tabId === undefined) return
      // While the global layer is on the item reads "resume all sites", so it has
      // to do exactly that rather than clear a per-tab flag nobody can see.
      if (sniffControl.isGlobalPaused()) {
        if (sniffControl.setGlobal(false)) {
          await persistGlobalPause()
          await refreshSniffVisuals()
        }
        return
      }
      if (sniffControl.setTab(tabId, !sniffControl.isTabPaused(tabId))) {
        if (sniffControl.isTabPaused(tabId)) cancelHeaderProbes(tabId)
        applySniffState(tabId)
      }
      return
    }
    if (id === MENU_ACTION_ID) {
      if (sniffControl.setGlobal(!sniffControl.isGlobalPaused())) {
        if (sniffControl.isGlobalPaused()) cancelAllHeaderProbes()
        await persistGlobalPause()
        await refreshSniffVisuals()
      }
    }
  }

  /** Convert Bilibili's playurl response into one virtual stream group. */
  function upsertBilibiliDashTask(tabId: number, task: any, tabTitle?: string, frameId = 0) {
    if (!tabMap.has(tabId)) tabMap.set(tabId, new Map())
    const mediaMap = tabMap.get(tabId)!
    const taskKey = String(task.key || 'current').replace(/[^a-zA-Z0-9_-]/g, '_')
    const masterUrl = `vid_grp_bili_${taskKey}`
    const videos = Array.isArray(task.videos) ? task.videos.filter((v: any) => typeof v?.url === 'string') : []
    const audios = Array.isArray(task.audios) ? task.audios.filter((a: any) => typeof a?.url === 'string') : []
    if (!videos.length) return
    const requestHeaders = typeof task.referer === 'string' && task.referer
      ? { Referer: task.referer }
      : (tabPageUrls.get(tabId) ? { Referer: tabPageUrls.get(tabId)! } : undefined)
    const previousMaster = mediaMap.get(masterUrl)
    const sourceFrameIds = [...new Set([...(previousMaster?.sourceFrameIds ?? []), frameId])]
    const duration = Number(task.duration) || undefined
    const preferredAudioBandwidth = Number(audios[0]?.bandwidth || 0)
    const estimateCombinedSize = (video: any): number | undefined => {
      const bandwidth = Number(video?.bandwidth || 0) + preferredAudioBandwidth
      return duration && bandwidth > 0 ? Math.round(duration * bandwidth / 8) : undefined
    }
    // Preserve metadata already obtained for stable CDN URLs when a refreshed
    // playurl replaces the task. Otherwise every refresh clears the size and
    // starts the metadata request over again.
    const previousVariantSizes = new Map<string, number>()
    for (const [url, entry] of mediaMap) {
      if (entry.groupMasterId === masterUrl && entry.size) previousVariantSizes.set(url, entry.size)
    }

    // Playurl is refreshed while switching quality. Replace only this virtual
    // task's variants; never expose stale CDN backup URLs as separate cards.
    for (const [url, entry] of mediaMap) {
      if (entry.groupMasterId === masterUrl) mediaMap.delete(url)
    }
    const managed = bilibiliManagedUrls.get(tabId) || new Set<string>()
    for (const stream of [...videos, ...audios]) {
      managed.add(stream.url)
      // Remove a direct item which may have been detected before the playurl
      // response was parsed. Video URLs are restored below as grouped variants.
      mediaMap.delete(stream.url)
    }
    bilibiliManagedUrls.set(tabId, managed)
    mediaMap.set(masterUrl, {
      format: 'mpd',
      detectedAt: Date.now(),
      category: 'stream',
      groupId: masterUrl,
      groupRole: 'master',
      duration,
      size: videos.length ? estimateCombinedSize(videos[0]) : undefined,
      coverUrl: typeof task.coverUrl === 'string' && task.coverUrl
        ? task.coverUrl
        : previousMaster?.coverUrl,
      requestHeaders,
      tabTitle: task.title || previousMaster?.tabTitle || tabTitle,
      sourceFrameIds,
    })
    const audioOptions = audios.map((audio: any) => ({ url: audio.url, label: audio.label || '' }))
    const preferredAudio = audioOptions[0]?.url
    for (const video of videos) {
      mediaMap.set(video.url, {
        format: 'mp4',
        detectedAt: Date.now(),
        category: 'stream',
        groupId: masterUrl,
        groupRole: 'variant',
        groupLabel: video.label || (video.height ? `${video.height}p` : undefined),
        groupMasterId: masterUrl,
        variantBandwidth: Number(video.bandwidth || 0),
        width: Number(video.width || 0) || undefined,
        height: Number(video.height || 0) || undefined,
        duration,
        size: previousVariantSizes.get(video.url) || estimateCombinedSize(video),
        audioUrl: preferredAudio,
        audioOptions,
        requestHeaders,
        tabTitle: task.title || tabTitle,
        sourceFrameIds,
      })
    }
    saveTabList(tabId, mediaMap).catch(() => {})
    updateBadge(tabId)
    broadcastDebounced(tabId)
  }

  // ── 音视频分离流分组（B站/YouTube 等）──────────────────────────────
  // 判断 Content-Type 是否为纯视频轨（无音频）
  const DOUYIN_PAGE_HOST = /(^|\.)(douyin\.com|iesdouyin\.com)$/i
  const DOUYIN_MEDIA_HOST = /(^|\.)(douyinvod|douyincdn|bytecdn|bytego|byteimg|bytedance|amemv|iesdouyin|snssdk|pstatp|toutiaovod|ixigua)\.(com|cn|net)$/i

  function isAllowedDouyinMediaUrl(value: unknown): value is string {
    if (typeof value !== 'string') return false
    try {
      const url = new URL(value)
      return (url.protocol === 'https:' || url.protocol === 'http:') && DOUYIN_MEDIA_HOST.test(url.hostname)
    } catch {
      return false
    }
  }

  function isValidPlatformTask(task: unknown, senderUrl?: string): task is PlatformMediaTask {
    if (!task || typeof task !== 'object' || !senderUrl) return false
    const value = task as PlatformMediaTask
    if (value.provider === 'instagram') {
      try { if (!/(^|\.)instagram\.com$/i.test(new URL(senderUrl).hostname)) return false } catch { return false }
      return typeof value.key === 'string' && Array.isArray(value.candidates) && value.candidates.length > 0
        && value.candidates.every(candidate => !!candidate && isAllowedInstagramMediaUrl(candidate.url))
        && value.candidates.some(candidate => candidate.role === 'video')
        && value.candidates.some(candidate => candidate.role === 'audio')
    }
    try {
      if (!DOUYIN_PAGE_HOST.test(new URL(senderUrl).hostname)) return false
    } catch {
      return false
    }
    if (value.provider !== 'douyin' || typeof value.key !== 'string' || !Array.isArray(value.candidates)) return false
    return value.candidates.length > 0 && value.candidates.every(candidate => !!candidate && isAllowedDouyinMediaUrl(candidate.url))
  }

  /** Provider-neutral grouping for candidates emitted by a platform adapter. */
  function upsertPlatformMediaTask(tabId: number, task: PlatformMediaTask, tabTitle?: string, frameId = 0) {
    if (!tabMap.has(tabId)) tabMap.set(tabId, new Map())
    const mediaMap = tabMap.get(tabId)!
    const key = task.key.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100) || 'current'
    const masterUrl = `vid_grp_${task.provider}_${key}`
    const sourceFrameIds = [...new Set([...(mediaMap.get(masterUrl)?.sourceFrameIds ?? []), frameId])]
    const priorities = platformTaskPriorities.get(tabId) || new Map<string, number>()
    const priority = Number(task.priority || 0)
    if (priority < (priorities.get(masterUrl) || 0)) return
    priorities.set(masterUrl, priority)
    platformTaskPriorities.set(tabId, priorities)
    const candidates = task.candidates
      .filter(candidate => candidate && typeof candidate.url === 'string')
      .filter((candidate, index, list) => list.findIndex(item => item.url === candidate.url) === index)
      .slice(0, 24)
    const audioCandidates = candidates.filter(candidate => candidate.role === 'audio')
    // A provider may not be able to classify a legacy payload. In that case
    // retain the previous direct-video behavior instead of creating an empty group.
    const videoCandidates = candidates.filter(candidate => candidate.role !== 'audio')
    if (!videoCandidates.length) return

    // Detail/feed responses know the identity and artwork of a video, while
    // native preloads only expose CDN URLs. Retain this join information so a
    // later preload-created card can still receive the correct metadata.
    if (task.provider === 'douyin') {
      const metadataByUrl = douyinMediaMetadata.get(tabId) || new Map<string, { title?: string; coverUrl?: string; duration?: number }>()
      const cachedMetadata = videoCandidates
        .map(candidate => metadataByUrl.get(candidate.url) || metadataByUrl.get(getDouyinMediaResourceKey(candidate.url)))
        .find(Boolean)
      task.title ||= cachedMetadata?.title
      task.coverUrl ||= cachedMetadata?.coverUrl
      task.duration ||= cachedMetadata?.duration
      const metadata = {
        title: task.title || cachedMetadata?.title,
        coverUrl: task.coverUrl || cachedMetadata?.coverUrl,
        duration: Number(task.duration) || cachedMetadata?.duration,
      }
      for (const candidate of videoCandidates) {
        metadataByUrl.set(candidate.url, metadata)
        metadataByUrl.set(getDouyinMediaResourceKey(candidate.url), metadata)

        // The native preload may have built its paired card before the API
        // response arrives. Patch that existing card in place instead of
        // replacing it with an API-only card.
        const existingVariantUrl = mediaMap.has(candidate.url)
          ? candidate.url
          : Array.from(mediaMap.keys()).find(url => getDouyinMediaResourceKey(url) === getDouyinMediaResourceKey(candidate.url))
        const existingVariant = existingVariantUrl ? mediaMap.get(existingVariantUrl) : undefined
        const existingMasterId = existingVariant?.groupMasterId
        if (!existingMasterId || existingMasterId === masterUrl) continue
        const existingMaster = mediaMap.get(existingMasterId)
        if (existingMaster) {
          mediaMap.set(existingMasterId, {
            ...existingMaster,
            duration: metadata.duration || existingMaster.duration,
            coverUrl: metadata.coverUrl || existingMaster.coverUrl,
            tabTitle: metadata.title || existingMaster.tabTitle,
          })
        }
        mediaMap.set(existingVariantUrl!, {
          ...existingVariant,
          duration: metadata.duration || existingVariant.duration,
          coverUrl: metadata.coverUrl || existingVariant.coverUrl,
          tabTitle: metadata.title || existingVariant.tabTitle,
        })
      }
      douyinMediaMetadata.set(tabId, metadataByUrl)

      // A feed/detail response frequently exposes only a video URL. It is
      // metadata, not a completed downloadable unit; wait for the player's
      // matching audio/video preload pair to create the visible card.
      if (!audioCandidates.length) {
        saveTabList(tabId, mediaMap).catch(() => {})
        broadcastDebounced(tabId)
        return
      }
    }

    const previousMaster = mediaMap.get(masterUrl)
    const managed = platformManagedUrls.get(tabId) || new Set<string>()
    if (task.provider === 'instagram') {
      const identities = new Set(candidates.map(candidate => instagramTrackIdentity(candidate.url)).filter(Boolean))
      for (const url of mediaMap.keys()) {
        const identity = instagramTrackIdentity(url)
        if (identity && identities.has(identity)) { mediaMap.delete(url); managed.add(url) }
      }
    }
    for (const [url, entry] of mediaMap) {
      if (entry.groupMasterId === masterUrl) mediaMap.delete(url)
    }
    for (const candidate of candidates) {
      mediaMap.delete(candidate.url)
      managed.add(candidate.url)
    }
    platformManagedUrls.set(tabId, managed)

    const requestHeaders = task.referer ? { Referer: task.referer } : undefined
    const duration = Number(task.duration) || Number(videoCandidates[0]?.duration || 0) || undefined
    const audioOptions = audioCandidates.map(candidate => ({
      url: candidate.url,
      label: candidate.label || '',
    }))
    const preferredAudio = audioOptions[0]?.url
    mediaMap.set(masterUrl, {
      format: videoCandidates[0]?.format || 'mp4',
      detectedAt: Date.now(), category: 'stream', groupId: masterUrl, groupRole: 'master',
      duration, coverUrl: task.coverUrl || previousMaster?.coverUrl, requestHeaders,
      sourceFrameIds,
      tabTitle: task.title || previousMaster?.tabTitle || tabTitle,
    })
    for (const candidate of videoCandidates) {
      mediaMap.set(candidate.url, {
        format: candidate.format || 'mp4', detectedAt: Date.now(), category: 'stream',
        groupId: masterUrl, groupRole: 'variant', groupMasterId: masterUrl,
        groupLabel: candidate.label || (candidate.height ? `${candidate.height}p` : undefined),
        variantBandwidth: Number(candidate.bandwidth || 0) || undefined,
        width: Number(candidate.width || 0) || undefined, height: Number(candidate.height || 0) || undefined,
        duration, coverUrl: task.coverUrl, requestHeaders, tabTitle: task.title || tabTitle,
        audioUrl: preferredAudio, audioOptions: audioOptions.length ? audioOptions : undefined,
        sourceFrameIds,
      })
    }
    saveTabList(tabId, mediaMap).catch(() => {})
    updateBadge(tabId)
    broadcastDebounced(tabId)
  }

  /**
   * Catch native player preloads (including Douyin's next-card prefetch).
   * These requests bypass page-world fetch/XHR patches but retain the same
   * `l` token on their media-audio/media-video URLs.
   */
  function collectNativeDouyinTrack(tabId: number, value: string) {
    try {
      const pageUrl = tabPageUrls.get(tabId)
      if (!pageUrl || !DOUYIN_PAGE_HOST.test(new URL(pageUrl).hostname)) return
      const url = new URL(value)
      if (!DOUYIN_MEDIA_HOST.test(url.hostname)) return
      const role = /(?:^|[-_/])media-audio(?:[-_/]|$)|\/audio[-_/]/i.test(url.pathname)
        ? 'audio'
        : /(?:^|[-_/])media-video(?:[-_/]|$)|\/video[-_/]/i.test(url.pathname) ? 'video' : undefined
      const key = url.searchParams.get('l') || url.searchParams.get('video_id') || url.searchParams.get('aweme_id')
      if (!role || !key) return

      const byToken = douyinNativeTracks.get(tabId) || new Map<string, Array<{ url: string; role: 'video' | 'audio'; at: number }>>()
      const now = Date.now()
      const pending = (byToken.get(key) || []).filter(track => now - track.at < 30_000)
      const oppositeIndex = pending.findIndex(track => track.role !== role)
      if (oppositeIndex < 0) {
        pending.push({ url: value, role, at: now })
        byToken.set(key, pending)
        douyinNativeTracks.set(tabId, byToken)
        return
      }
      const opposite = pending.splice(oppositeIndex, 1)[0]!
      byToken.set(key, pending)
      douyinNativeTracks.set(tabId, byToken)
      const video = role === 'video' ? value : opposite.url
      const audio = role === 'audio' ? value : opposite.url
      const groupKey = getDouyinTrackGroupKey(video)
      const metadataByUrl = douyinMediaMetadata.get(tabId)
      const metadata = metadataByUrl?.get(video) || metadataByUrl?.get(getDouyinMediaResourceKey(video))

      upsertPlatformMediaTask(tabId, {
        provider: 'douyin', key: groupKey, referer: pageUrl, priority: 4,
        title: metadata?.title || tabPageTitles.get(tabId),
        coverUrl: metadata?.coverUrl,
        duration: metadata?.duration,
        candidates: [
          { url: video, format: 'mp4', role: 'video', label: '' },
          { url: audio, format: 'mp4', role: 'audio', label: '' },
        ],
      }, tabPageTitles.get(tabId))
    } catch {}
  }

  browser.webRequest.onBeforeRequest.addListener(
    details => {
      if (details.tabId > 0) collectNativeDouyinTrack(details.tabId, details.url)
      return undefined
    },
    { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other'] },
  )

  /** A card key is based on the video resource, never on the reusable `l` token. */
  function getDouyinTrackGroupKey(url: string): string {
    let hash = 2166136261
    for (let i = 0; i < url.length; i++) hash = Math.imul(hash ^ url.charCodeAt(i), 16777619)
    return `track_${(hash >>> 0).toString(36)}`
  }

  /** Playback URLs rotate hosts and query signatures; their CDN path is stable. */
  function getDouyinMediaResourceKey(value: string): string {
    try { return new URL(value).pathname } catch { return value }
  }

  function isVideoOnlyContentType(ct: string): boolean {
    const c = ct.toLowerCase()
    if (!c.startsWith('video/')) return false
    // 若 codecs 明确包含音频编码，则是混合流
    const codecsMatch = /codecs="([^"]+)"/.exec(c)
    if (codecsMatch) {
      const codecs = codecsMatch[1]!.toLowerCase()
      // mp4a / opus / vorbis / flac / ac-3 都是音频编码
      if (/mp4a|opus|vorbis|flac|ac-3|ec-3/.test(codecs)) return false
      // 只有视频编码（avc1, hev1, hvc1, vp8, vp9, av01）
      if (/avc1|hev1|hvc1|vp[89]|av01/.test(codecs)) return true
    }
    // 没有 codecs 字段：大文件通常是混合流，小文件或 webm 的 video/webm 倾向 video-only
    // 保守策略：没有明确 codecs 时不判定为 video-only（避免误分组）
    return false
  }

  function isAudioOnlyContentType(ct: string): boolean {
    const c = ct.toLowerCase()
    if (c.startsWith('audio/')) return true
    // video/mp4 with audio-only codecs（B站偶发）
    const codecsMatch = /codecs="([^"]+)"/.exec(c)
    if (codecsMatch) {
      const codecs = codecsMatch[1]!.toLowerCase()
      if (/mp4a|opus|vorbis/.test(codecs) && !/avc1|hev1|vp[89]|av01/.test(codecs)) return true
    }
    return false
  }

  // 提取 URL 的分组 key：去掉 mime/itag/quality/range 等参数，保留核心 id 参数
  function extractVideoGroupKey(url: string): string {
    try {
      const u = new URL(url)
      const host = u.host
      const path = u.pathname
      // 抖音/字节系 CDN：视频和音频 URL 的 path 含不同 hash，参数也常不同
      // 只取 host + path 第一段（通常是 /video 或 /audio）作为分组依据
      if (/\.(douyinvod|douyinpic|douyincdn|amemv|iesdouyin|snssdk|bytecdn|byteimg|bytego|bytedns|byteoss|bytedance|pstatp|toutiaovod|ixigua)\.(?:com|cn|net)\b/i.test(host)) {
        const pathSeg = path.split('/').filter(Boolean)[0] ?? ''
        return `${host}/${pathSeg}`
      }
      // YouTube/B站：取所有参数名，去掉已知的分辨率/格式参数，剩余参数排序后作为 key
      const EXCLUDE_PARAMS = new Set([
        'itag', 'mime', 'quality', 'quality_label', 'qlt', 'aitags',
        'range', 'rn', 'rbuf', 'playback_host', 'playlist', 'playlist_type',
        'mime_type', 'backfill', 'audio_quality',
      ])
      const kept: string[] = []
      u.searchParams.forEach((v, k) => {
        if (!EXCLUDE_PARAMS.has(k.toLowerCase())) kept.push(`${k}=${v}`)
      })
      kept.sort()
      return `${host}${path}|${kept.join('&')}`
    } catch {
      // 无法解析时，取 URL 去掉 query 的部分
      return url.split('?')[0] ?? url
    }
  }

  // 从 URL 或 Content-Type 中提取分辨率标签
  function extractQualityLabel(url: string, contentType: string): string {
    // YouTube itag → 分辨率映射
    const itagMap: Record<string, string> = {
      '137': '1080p', '248': '1080p', '299': '1080p60', '303': '1080p60',
      '136': '720p',  '247': '720p',  '298': '720p60',  '302': '720p60',
      '135': '480p',  '244': '480p',
      '134': '360p',  '243': '360p',
      '133': '240p',  '242': '240p',
      '160': '144p',  '278': '144p',
      '271': '1440p', '308': '1440p60',
      '313': '2160p', '315': '2160p60', '272': '2160p',
      '138': '4320p',
    }
    try {
      const u = new URL(url)
      // Twitter/X places the encoded dimensions in the video track path.
      const twitterDimensions = /(?:^|\/)(\d{2,5})x(\d{2,5})(?:\/|$)/i.exec(u.pathname)
      if (twitterDimensions) return `${twitterDimensions[2]}p`
      const itag = u.searchParams.get('itag') ?? u.searchParams.get('itagid')
      if (itag && itagMap[itag]) return itagMap[itag]!
      const quality = u.searchParams.get('quality_label') ?? u.searchParams.get('quality') ?? u.searchParams.get('qlt')
      if (quality) return quality
    } catch {}
    // 从 Content-Type codecs 判断大致质量（不精确）
    if (/avc1\.640034|avc1\.640032|hev1\.1.*L153|vp9.*profile2/i.test(contentType)) return '1080p+'
    if (/avc1\.640028|hev1\.1.*L120/i.test(contentType)) return '1080p'
    if (/avc1\.64001f/i.test(contentType)) return '720p'
    if (/avc1\.64001e/i.test(contentType)) return '480p'
    return ''
  }

  // 尝试将新加入的 URL 与同 tab 内已有的 video/audio 条目配对
  const VIDEO_AUDIO_GROUP_WINDOW_MS = 8000

  function isTwitterVideoCdnUrl(value: string): boolean {
    try {
      const url = new URL(value)
      return /(^|\.)video\.twimg\.com$/i.test(url.hostname)
    } catch {
      return false
    }
  }

  // 对 application/octet-stream 的已知媒体 CDN URL，用 URL 特征判断 video-only / audio-only
  // 抖音/字节系 CDN 返回 octet-stream 且无 codecs，常规 content-type 判断失效
  function detectStreamRoleFromUrl(url: string): 'video' | 'audio' | null {
    try {
      const u = new URL(url)
      const host = u.host.toLowerCase()
      const path = u.pathname.toLowerCase()
      const full = (host + path).toLowerCase()
      // 已知媒体 CDN 域名
      const isMediaCdn = /\.(douyinvod|douyinpic|douyincdn|amemv|iesdouyin|snssdk|bytecdn|byteimg|bytego|bytedns|byteoss|bytedance|pstatp|toutiaovod|ixigua|ks-yxcdn|kwaixiaodian)\.(?:com|cn|net)\b/i.test(host)
      if (!isMediaCdn) return null
      // URL 路径/参数含 audio 关键字 → audio-only
      if (/audio|aud|sound|\.m4a\b|\.aac\b/.test(full)) return 'audio'
      // URL 路径/参数含 video 关键字 → video-only
      if (/video|vid|\.mp4\b|\.flv\b/.test(full)) return 'video'
      // 无明确关键字：按 URL 中的 ratio/quality 参数判断（视频有清晰度参数，音频没有）
      if (/[?&](ratio|quality|qlt|resolution|vq)=/.test(url)) return 'video'
      return null
    } catch {
      return null
    }
  }

  function tryGroupVideoAudio(newUrl: string, tabId: number, contentType: string, newSize?: number) {
    // Instagram's feed preloads adjacent Reels. Only its manifest can prove
    // that two otherwise unrelated CDN tracks belong to the same video.
    if (isAllowedInstagramMediaUrl(newUrl)) {
      try { if (/(^|\.)instagram\.com$/i.test(new URL(tabPageUrls.get(tabId) || '').hostname)) return } catch {}
    }
    // X/Twitter exposes a complete HLS master playlist. Pairing its underlying
    // track requests again creates a duplicate synthetic "Separated stream".
    if (isTwitterVideoCdnUrl(newUrl)) return

    // 标准 content-type 识别（B站/YouTube：有明确 codecs）
    let isVideo = isVideoOnlyContentType(contentType)
    let isAudio = isAudioOnlyContentType(contentType)

    // application/octet-stream 兜底：抖音/字节系 CDN 用 URL 特征识别
    if (!isVideo && !isAudio) {
      const role = detectStreamRoleFromUrl(newUrl)
      if (role === 'video') isVideo = true
      else if (role === 'audio') isAudio = true
    }
    if (!isVideo && !isAudio) return

    const mediaMap = tabMap.get(tabId)
    if (!mediaMap) return

    const newEntry = mediaMap.get(newUrl)
    if (!newEntry) return

    const now = newEntry.detectedAt ?? Date.now()
    const newKey = extractVideoGroupKey(newUrl)
    const newLabel = extractQualityLabel(newUrl, contentType)

    // 搜索同 tab 内时间窗口内的配对候选
    for (const [candidateUrl, candidateEntry] of mediaMap) {
      if (candidateUrl === newUrl) continue
      if (!candidateEntry.contentType) continue
      const age = Math.abs((candidateEntry.detectedAt ?? 0) - now)
      if (age > VIDEO_AUDIO_GROUP_WINDOW_MS) continue

      // 候选者也先尝试标准 content-type，再尝试 octet-stream 兜底
      let candidateIsVideo = isVideoOnlyContentType(candidateEntry.contentType)
      let candidateIsAudio = isAudioOnlyContentType(candidateEntry.contentType)
      // Douyin can label both isolated tracks as `video/mp4` without codecs.
      // For a known Byte CDN URL, its media-audio/media-video path is then the
      // only reliable track signal; do not reserve this fallback for octet-stream.
      if (!candidateIsVideo && !candidateIsAudio) {
        const role = detectStreamRoleFromUrl(candidateUrl)
        if (role === 'video') candidateIsVideo = true
        else if (role === 'audio') candidateIsAudio = true
      }

      // 需要一个 video-only 和一个 audio-only 配对
      if (isVideo && !candidateIsAudio) continue
      if (isAudio && !candidateIsVideo) continue

      // octet-stream 兜底场景：用 Content-Length 比例做二次校验
      // 视频流通常远大于音频流（>3:1），若大小接近则不配对
      if (contentType === 'application/octet-stream' && candidateEntry.contentType === 'application/octet-stream') {
        const vSize = isVideo ? newSize : candidateEntry.size
        const aSize = isVideo ? candidateEntry.size : newSize
        if (vSize && aSize) {
          if (vSize < aSize * 3) continue // 视频应该比音频大至少 3 倍
        }
      }

      const candidateKey = extractVideoGroupKey(candidateUrl)

      // URL 相似度检查：两个 key 的共同参数占比
      // 抖音/字节系 CDN：key 是简化后的 host/pathSeg，video 和 audio 的 pathSeg 不同
      // 跳过相似度检查，靠时间窗口 + URL 特征 + size 比例配对
      const isDouyinCdn = /\.(douyinvod|douyinpic|douyincdn|amemv|iesdouyin|snssdk|bytecdn|byteimg|bytego|bytedns|byteoss|bytedance|pstatp|toutiaovod|ixigua)\.(?:com|cn|net)\b/i.test(newUrl)
        && /\.(douyinvod|douyinpic|douyincdn|amemv|iesdouyin|snssdk|bytecdn|byteimg|bytego|bytedns|byteoss|bytedance|pstatp|toutiaovod|ixigua)\.(?:com|cn|net)\b/i.test(candidateUrl)
      if (!isDouyinCdn) {
        const keySimilarity = computeKeySimilarity(newKey, candidateKey)
        if (keySimilarity < 0.5) continue
      } else {
        // 抖音域名：要求 host 相同
        try {
          if (new URL(newUrl).host !== new URL(candidateUrl).host) continue
        } catch { continue }
      }

      // 确认配对：建立分组
      const videoUrl = isVideo ? newUrl : candidateUrl
      const audioUrl_g = isAudio ? newUrl : candidateUrl
      const videoEntry = mediaMap.get(videoUrl)!
      const audioEntry = mediaMap.get(audioUrl_g)!

      // 如果两者都已分组且同组，跳过
      if (videoEntry.groupId && videoEntry.groupId === audioEntry.groupId) continue

      // 生成 groupId：用 video URL 的核心 key
      const groupId = `vid_grp_${extractVideoGroupKey(videoUrl).substring(0, 60)}`
      const label = newLabel || extractQualityLabel(videoUrl, videoEntry.contentType ?? '') || undefined

      // 更新 video 条目：作为 variant，持有 audioUrl
      mediaMap.set(videoUrl, {
        ...videoEntry,
        groupId,
        groupRole: 'variant',
        groupLabel: label,
        groupMasterId: groupId,
        audioUrl: audioUrl_g,
      })

      // 更新 audio 条目：标记为 audio，关联到组
      mediaMap.set(audioUrl_g, {
        ...audioEntry,
        groupId,
        groupRole: 'audio',
        groupMasterId: groupId,
      })

      // 检查 groupId 是否已有 master 条目（虚拟 master）
      if (!mediaMap.has(groupId)) {
        // 创建一个虚拟 master 条目
        mediaMap.set(groupId, {
          format: videoEntry.format,
          detectedAt: Math.min(videoEntry.detectedAt ?? now, audioEntry.detectedAt ?? now),
          category: 'stream',
          requestHeaders: videoEntry.requestHeaders,
          groupId,
          groupRole: 'master',
          contentType: 'virtual/group',
          sourceFrameIds: [...new Set([...(videoEntry.sourceFrameIds ?? []), ...(audioEntry.sourceFrameIds ?? [])])],
        })
      }

      saveTabList(tabId, mediaMap).catch(() => {})
      updateBadge(tabId)
      broadcastDebounced(tabId)
      break
    }
  }

  function computeKeySimilarity(a: string, b: string): number {
    // 比较两个 key（host+path|params） 的相似度
    const aParts = a.split('|')
    const bParts = b.split('|')
    // host+path 必须完全相同
    if (aParts[0] !== bParts[0]) return 0
    // 比较参数
    const aParams = new Set((aParts[1] ?? '').split('&').filter(Boolean))
    const bParams = new Set((bParts[1] ?? '').split('&').filter(Boolean))
    if (aParams.size === 0 && bParams.size === 0) return 1
    let common = 0
    for (const p of aParams) { if (bParams.has(p)) common++ }
    return common / Math.max(aParams.size, bParams.size)
  }

  // ── Container-header metadata queue: scheduling ─────────────────────
  function headerProbeSet(tabId: number, store: Map<number, Set<string>>): Set<string> {
    let set = store.get(tabId)
    if (!set) { set = new Set(); store.set(tabId, set) }
    return set
  }

  function cancelHeaderProbes(tabId: number) {
    headerProbeControllers.get(tabId)?.abort()
    headerProbeControllers.delete(tabId)
    for (let index = headerProbeQueue.length - 1; index >= 0; index--) {
      if (headerProbeQueue[index]!.tabId === tabId) headerProbeQueue.splice(index, 1)
    }
    headerProbeQueued.delete(tabId)
    headerProbeDone.delete(tabId)
    headerProbeFailed.delete(tabId)
  }

  /** Abort every tab's header reads; used by the global pause. */
  function cancelAllHeaderProbes() {
    for (const [tabId, controller] of headerProbeControllers) {
      controller.abort()
      headerProbeControllers.delete(tabId)
    }
    headerProbeQueue.length = 0
    headerProbeQueued.clear()
    headerProbeDone.clear()
    headerProbeFailed.clear()
  }

  /**
   * Queue a header read for one entry.
   *
   * Skipped when the answer is already known (a page hook or the manifest
   * parser got there first), when the format has no parseable container, and
   * when this URL already failed once — a dead CDN must not be retried per
   * broadcast.
   */
  function queueHeaderProbe(tabId: number, url: string, format: string, entry: MediaEntry | undefined) {
    // The switch used to only gate the panel's batch probe, which made its label
    // ("probe in the background") untrue. The worker-side queue is exactly what
    // that label describes, so honouring it here is the honest reading.
    if (currentSettings.prefetchMetadata === false) return
    if (!containerProbeFormat(format)) return
    if (!entry) return
    if (entry.duration !== undefined && entry.width !== undefined && entry.height !== undefined) return
    if (headerProbeFailed.get(tabId)?.has(url)) return
    if (headerProbeDone.get(tabId)?.has(url)) return
    const queued = headerProbeSet(tabId, headerProbeQueued)
    if (queued.has(url)) return
    if (queued.size >= HEADER_PROBE_PER_TAB_MAX) return
    queued.add(url)
    headerProbeQueue.push({ tabId, url })
    pumpHeaderProbes()
  }

  function pumpHeaderProbes() {
    while (headerProbeActive < HEADER_PROBE_CONCURRENCY && headerProbeQueue.length) {
      const task = headerProbeQueue.shift()!
      if (!tabMap.get(task.tabId)?.has(task.url)) {
        headerProbeQueued.get(task.tabId)?.delete(task.url)
        continue
      }
      headerProbeActive++
      void runHeaderProbe(task.tabId, task.url)
        .catch(() => undefined)
        .finally(() => {
          headerProbeActive--
          // Deliberately a lookup, not `headerProbeSet`: a cancel may have
          // dropped the tab's maps while this probe was in flight, and the
          // bookkeeping should stay dropped rather than be resurrected empty.
          headerProbeQueued.get(task.tabId)?.delete(task.url)
          pumpHeaderProbes()
        })
    }
  }

  async function runHeaderProbe(tabId: number, url: string) {
    const entry = tabMap.get(tabId)?.get(url)
    if (!entry) return
    let controller = headerProbeControllers.get(tabId)
    if (!controller) {
      controller = new AbortController()
      headerProbeControllers.set(tabId, controller)
    }
    const metadata = await probeMediaHeader(
      url,
      entry.format,
      headerProbeHeaders(entry.requestHeaders),
      controller.signal,
    )
    if (controller.signal.aborted) return

    const mediaMap = tabMap.get(tabId)
    // The entry may have been cleared, replaced or already answered while the
    // request was in flight; re-read it instead of trusting the stale copy.
    const current = mediaMap?.get(url)
    if (!mediaMap || !current) return
    if (!metadata) {
      headerProbeSet(tabId, headerProbeFailed).add(url)
      return
    }
    headerProbeSet(tabId, headerProbeDone).add(url)

    const duration = current.duration ?? metadata.metadata.duration
    const width = current.width ?? metadata.metadata.width
    const height = current.height ?? metadata.metadata.height
    // A ranged read also reveals the true total length, which is worth keeping
    // when the original response carried no Content-Length.
    const probedSize = metadata.totalSize && metadata.totalSize > 0 ? metadata.totalSize : undefined
    const size = current.size ?? (['m3u8', 'mpd', 'mse'].includes(current.format.toLowerCase()) ? undefined : probedSize)

    // The popup's batch probe used to be what enforced the minimum-size rule for
    // files whose length only arrived later. It now leaves MP4/WebM to this
    // queue, so the same rule has to be applied here or small files would survive.
    if (size !== undefined && current.size === undefined) {
      const group = getFormatGroup(current.format.toLowerCase())
      const minKB = group ? (currentSettings.sniffingRules[group]?.minSizeKB ?? 0) : 0
      if (minKB > 0 && size < minKB * 1024) {
        mediaMap.delete(url)
        saveTabList(tabId, mediaMap).catch(() => {})
        try { updateBadge(tabId) } catch {}
        broadcastDebounced(tabId)
        return
      }
    }

    if (duration === current.duration && width === current.width
      && height === current.height && size === current.size) return
    mediaMap.set(url, { ...current, duration, width, height, size })
    saveTabList(tabId, mediaMap).catch(() => {})
    broadcastDebounced(tabId)
  }

  // ── Manifest 解析缓存与分组 ──────────────────────────────────────
  // Cache ownership follows the actual list object, including manual clears.
  // Weak keys release all parse state when that page is no longer reachable.
  const manifestCaches = new WeakMap<Map<string, MediaEntry>, { parsed: Set<string>; failed: Map<string, number>; pending: Map<string, symbol> }>()
  const MANIFEST_PARSE_FAIL_TTL = 60_000

  async function parseAndGroupManifest(masterUrl: string, tabId: number, masterFormat: 'm3u8' | 'mpd', requestHeaders?: Record<string, string>) {
    const owner = tabMap.get(tabId)
    if (!owner) return
    const frames = (owner.get(masterUrl)?.sourceFrameIds ?? []).map(frameId => ({ frameId, generation: pageSessions.frameGeneration(tabId, frameId) }))
    const isCurrent = () => tabMap.get(tabId) === owner && owner.has(masterUrl)
      && (!frames.length || frames.some(frame => pageSessions.frameGeneration(tabId, frame.frameId) === frame.generation
        && owner.get(masterUrl)?.sourceFrameIds?.includes(frame.frameId)))
    let cache = manifestCaches.get(owner)
    if (!cache) {
      cache = { parsed: new Set(), failed: new Map(), pending: new Map() }
      manifestCaches.set(owner, cache)
    }
    const manifestParseCache = cache.parsed
    const manifestFailCache = cache.failed
    if (cache.pending.has(masterUrl)) return
    if (manifestParseCache.has(masterUrl)) return
    const lastFail = manifestFailCache.get(masterUrl)
    if (lastFail && Date.now() - lastFail < MANIFEST_PARSE_FAIL_TTL) return
    const parseToken = Symbol()
    cache.pending.set(masterUrl, parseToken)

    const fetchHeaders: Record<string, string> = {}
    if (requestHeaders) {
      for (const [k, v] of Object.entries(requestHeaders)) {
        const kl = k.toLowerCase()
        if (kl === 'referer' || kl === 'origin' || kl === 'cookie' || kl === 'user-agent') {
          fetchHeaders[k] = v
        }
      }
    }

    const fetchText = async (u: string): Promise<string> => {
      const resp = await fetch(u, { headers: fetchHeaders, cache: 'no-store', credentials: 'omit' })
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      return resp.text()
    }

    try {
      const parsed = masterFormat === 'mpd'
        ? await parseDashManifest(masterUrl, fetchText)
        : await parseM3U8Manifest(masterUrl, fetchText, fetchHeaders)

      if (!isCurrent()) return

      if (parsed.variants.length === 0) {
        const mm = tabMap.get(tabId)
        if (mm) {
          const entry = mm.get(masterUrl)
          if (entry) {
            const bw = entry.variantBandwidth
            const estSizeFromBw = (bw && bw > 0 && parsed.duration && parsed.duration > 0 && !entry.size)
              ? Math.round(bw / 8 * parsed.duration)
              : undefined
            const newSize = entry.size ?? estSizeFromBw ?? parsed.estimatedSize
            const newDuration = entry.duration ?? parsed.duration
            if (newDuration !== entry.duration || newSize !== entry.size) {
              mm.set(masterUrl, { ...entry, duration: newDuration, size: newSize })
              saveTabList(tabId, mm).catch(() => {})
              broadcastDebounced(tabId)
            }
          }
        }
        // 单码率 media playlist：duration 和 size 都已尝试获取，加入缓存避免重复请求
        // 若 size 仍未拿到，允许 60s 后重试（segment 服务器可能临时不可用）
        if (parsed.estimatedSize || parsed.duration) {
          manifestParseCache.add(masterUrl)
        } else {
          manifestFailCache.set(masterUrl, Date.now())
        }
        return
      }

      const mediaMap = tabMap.get(tabId)
      if (!mediaMap) return
      const masterEntry = mediaMap.get(masterUrl)
      if (!masterEntry) return

      const groupId = masterUrl

      // Direct audio/video requests can arrive before the master playlist has
      // finished parsing. Remove that temporary Twitter group now so the real
      // manifest group below becomes the single source shown in the sidebar.
      if (isTwitterVideoCdnUrl(masterUrl)) {
        removeLegacyTwitterVirtualGroups(mediaMap)
      }

      // 用最高码率 variant + 时长估算总大小（bandwidth bps / 8 * duration = bytes）
      // 若没有 bandwidth，则使用 stream-parser 抽样 segment 估算的大小
      const topBandwidth = parsed.variants.reduce((max, v) => Math.max(max, v.bandwidth ?? 0), 0)
      const estimatedSize = (topBandwidth > 0 && parsed.duration && parsed.duration > 0)
        ? Math.round(topBandwidth / 8 * parsed.duration)
        : parsed.estimatedSize

      // 标记 master 条目，写入解析得到的时长和估算大小
      mediaMap.set(masterUrl, {
        ...masterEntry,
        groupId,
        groupRole: 'master',
        duration: parsed.duration ?? masterEntry.duration,
        size: estimatedSize ?? masterEntry.size,
      })

      // Subtitle renditions are HLS playlists too, but they contain WebVTT
      // cues rather than playable audio/video. Keep them as hidden children of
      // the master so a later native request cannot recreate a standalone card.
      for (const subtitleUri of parsed.subtitleUris ?? []) {
        const existingSubtitle = mediaMap.get(subtitleUri)
        mediaMap.set(subtitleUri, {
          ...existingSubtitle,
          format: 'm3u8',
          detectedAt: existingSubtitle?.detectedAt ?? Date.now(),
          category: 'stream',
          requestHeaders: existingSubtitle?.requestHeaders ?? requestHeaders ?? masterEntry.requestHeaders,
          sourceFrameIds: existingSubtitle?.sourceFrameIds ?? masterEntry.sourceFrameIds,
          groupId,
          groupRole: 'subtitle',
          groupMasterId: masterUrl,
        })
      }

      for (const variant of parsed.variants) {
        const existing = mediaMap.get(variant.uri)
        if (existing && existing.groupRole && existing.groupRole !== 'segment') continue

        mediaMap.set(variant.uri, {
          format: masterFormat === 'mpd' ? 'mpd' : 'm3u8',
          size: existing?.size,
          detectedAt: existing?.detectedAt ?? Date.now(),
          category: 'media',
          requestHeaders: requestHeaders ?? masterEntry.requestHeaders,
          sourceFrameIds: masterEntry.sourceFrameIds,
          groupId,
          groupRole: 'variant',
          groupLabel: variant.label,
          groupMasterId: masterUrl,
          variantBandwidth: variant.bandwidth,
          audioUrl: variant.audioUri,
          duration: parsed.duration,
        })

        if (variant.audioUri) {
          const existingAudio = mediaMap.get(variant.audioUri)
          mediaMap.set(variant.audioUri, {
            ...existingAudio,
            format: 'm3u8',
            detectedAt: existingAudio?.detectedAt ?? Date.now(),
            category: 'stream',
            requestHeaders: existingAudio?.requestHeaders ?? requestHeaders ?? masterEntry.requestHeaders,
            sourceFrameIds: existingAudio?.sourceFrameIds ?? masterEntry.sourceFrameIds,
            groupId,
            groupRole: 'audio',
            groupMasterId: masterUrl,
            duration: existingAudio?.duration ?? parsed.duration,
          })
        }
      }

      saveTabList(tabId, mediaMap).catch(() => {})
      manifestParseCache.add(masterUrl)
      updateBadge(tabId)
      broadcastDebounced(tabId)
    } catch (e) {
      if (!isCurrent()) return
      manifestFailCache.set(masterUrl, Date.now())
      console.warn('[FlowPick] manifest parse failed:', masterUrl, (e as Error)?.message)
    } finally {
      if (cache.pending.get(masterUrl) === parseToken) cache.pending.delete(masterUrl)
    }
  }

  // ── Keyboard commands ────────────────────────────────────────────────
  // Chrome/Firefox dispatch these only when the manifest declares them; the
  // settings screen previously linked to chrome://extensions/shortcuts with no
  // `commands` block, which showed an empty page.

  /**
   * Highest-quality playable resource on one tab: a manifest when there is one
   * (it carries every rendition), otherwise the largest direct file.
   */
  function pickBestResource(tabId: number): { url: string; format: string } | undefined {
    const mediaMap = tabMap.get(tabId)
    if (!mediaMap?.size) return undefined
    let bestManifest: { url: string; format: string; score: number } | undefined
    let bestFile: { url: string; format: string; score: number } | undefined
    for (const [url, entry] of mediaMap) {
      // Children of a group are reachable through their master; MSE captures
      // live in page memory and cannot be handed to the hosted downloader.
      if (entry.groupRole === 'variant' || entry.groupRole === 'audio' ||
        entry.groupRole === 'subtitle' || entry.groupRole === 'segment') continue
      if (entry.format === 'mse' || url.startsWith('mse://')) continue
      const score = (entry.variantBandwidth || 0) * 1000 + (entry.height || 0) * (entry.width || 0) + (entry.size || 0) / 1024
      const candidate = { url, format: entry.format.toLowerCase(), score }
      if (entry.format === 'm3u8' || entry.format === 'mpd') {
        // A real manifest always beats a bare file: it exposes every rendition.
        if (!bestManifest || score > bestManifest.score) bestManifest = candidate
      } else if (!bestFile || score > bestFile.score) {
        bestFile = candidate
      }
    }
    return bestManifest ?? bestFile
  }

  /** `action.openPopup` requires a user gesture; a keyboard command is one. */
  async function openPanelFallback() {
    try {
      const action = (browser as any).action || (browser as any).browserAction
      if (action?.openPopup) await action.openPopup()
    } catch { /* no popup available, e.g. already showing a side panel */ }
  }

  async function runDownloadBestCommand() {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true })
    if (tab?.id === undefined) return
    if (!isDataLoaded) {
      // Cold start: the background may still be restoring per-tab state.
      await new Promise<void>(resolve => {
        const timer = setInterval(() => {
          if (!isDataLoaded) return
          clearInterval(timer)
          resolve()
        }, 100)
        setTimeout(() => { clearInterval(timer); resolve() }, 3000)
      })
    }
    const best = pickBestResource(tab.id)
    if (!best) {
      // Nothing to download: opening the panel is the useful outcome, not a
      // silent no-op the user cannot tell apart from a broken shortcut.
      await openPanelFallback()
      return
    }
    // Reuse the panel's own path so the command cannot drift from a click.
    await handleMessage({
      type: 'OPEN_DOWNLOAD_PAGE',
      url: best.url,
      format: best.format,
      filename: filenameFromUrl(best.url, best.format),
    }, { tab }, () => undefined)
  }

  async function runOpenQueueCommand() {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true })
    if (tab?.windowId === undefined) return
    await openDownloadQueue([], tab.windowId)
  }

  const commandApi = (browser as any).commands
  if (commandApi?.onCommand?.addListener) {
    commandApi.onCommand.addListener((command: string) => {
      const run = command === 'download-best-stream'
        ? runDownloadBestCommand
        : command === 'open-download-queue'
          ? runOpenQueueCommand
          : undefined
      if (!run) return
      void run().catch(error => console.warn('[FlowPick] command failed:', command, error))
    })
  }
})
