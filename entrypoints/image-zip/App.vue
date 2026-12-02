<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { buildImageZip, imageZipFilename, takeImageZipJob, type ImageZipJob, type ImageZipSource } from '../../utils/image-zip'
import { loadAppearance, t } from '../../utils/i18n'
import { waitForNativeDownload } from '../../utils/native-download'

const MAX_TOTAL_BYTES = 256 * 1024 * 1024
const busy = ref(false)
const downloaded = ref(false)
const total = ref(0)
const completed = ref(0)
const failed = ref<ImageZipSource[]>([])
const error = ref('')
let job: ImageZipJob | undefined
let bytesLoaded = 0
const files = new Map<string, Uint8Array>()
const names = new Set<string>()
const requests = new Set<string>()

async function fetchImage(item: ImageZipSource) {
  let bytes: Uint8Array
  let contentType: string
  if (item.url.startsWith('data:image/')) {
    const response = await fetch(item.url)
    contentType = response.headers.get('content-type') || ''
    bytes = new Uint8Array(await response.arrayBuffer())
  } else {
    const requestId = crypto.randomUUID()
    requests.add(requestId)
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        browser.runtime.sendMessage({
          type: 'PROXY_FETCH', requestId, url: item.url,
          options: {
            authHeaders: item.requestHeaders,
            referrer: item.requestHeaders?.referer || item.requestHeaders?.Referer || job!.referrer,
            proxyHeader: true,
          },
        }),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            void browser.runtime.sendMessage({ type: 'PROXY_FETCH_CANCEL', requestId }).catch(() => {})
            reject(new Error('image-timeout'))
          }, 60_000)
        }),
      ])
      if (!result?.ok || !result.data) throw new Error(result?.error || 'image-fetch-failed')
      contentType = result.headers?.['content-type'] || ''
      const binary = atob(result.data)
      bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
    } finally {
      if (timeout) clearTimeout(timeout)
      requests.delete(requestId)
    }
  }
  if (!contentType.toLowerCase().startsWith('image/') || !bytes.length) throw new Error('not-an-image')
  if (bytesLoaded + bytes.length > MAX_TOTAL_BYTES) throw new Error('zip-size-limit')
  files.set(imageZipFilename(item.filename, names, contentType), bytes)
  bytesLoaded += bytes.length
}

async function saveZip() {
  if (busy.value || !files.size || !job) return
  busy.value = true
  error.value = ''
  let url: string | undefined
  try {
    const archive = buildImageZip(files)
    url = URL.createObjectURL(new Blob([new Uint8Array(archive).buffer], { type: 'application/zip' }))
    await waitForNativeDownload(url, job.filename, archive.byteLength)
    downloaded.value = true
  } catch {
    error.value = t('imageZipSaveFailed')
  } finally {
    if (url) URL.revokeObjectURL(url)
    busy.value = false
  }
}

async function collect(items: ImageZipSource[]) {
  if (busy.value) return
  busy.value = true
  downloaded.value = false
  failed.value = []
  for (const item of items) {
    try { await fetchImage(item) } catch { failed.value.push(item) }
    completed.value = files.size
  }
  busy.value = false
  if (!failed.value.length) await saveZip()
}

onMounted(async () => {
  await loadAppearance()
  try {
    const tab = await browser.tabs.getCurrent()
    if (tab?.id !== undefined) job = await takeImageZipJob(tab.id)
    if (!job?.items.length) throw new Error('missing-zip-job')
    document.title = job.filename + ' · FlowPick'
    total.value = job.items.length
    await collect(job.items)
  } catch {
    error.value = t('imageZipUnavailable')
  }
})

onUnmounted(() => {
  for (const requestId of requests) void browser.runtime.sendMessage({ type: 'PROXY_FETCH_CANCEL', requestId }).catch(() => {})
})
</script>

<template>
  <main class="min-h-screen bg-gray-50 px-6 py-12 text-gray-900 dark:bg-gray-950 dark:text-gray-100">
    <section class="mx-auto max-w-xl space-y-5 rounded-xl border border-gray-200 bg-white p-6 dark:border-gray-700 dark:bg-gray-900">
      <h1 class="text-xl font-semibold">{{ t('imageZipTitle') }}</h1>
      <p role="status">{{ downloaded ? t('imageZipSaved') : t('imageZipProgress', [String(completed), String(total)]) }}</p>
      <progress v-if="total && !downloaded" :value="completed" :max="total" class="w-full" />
      <p v-if="!downloaded" class="text-sm text-gray-500 dark:text-gray-400">{{ t('imageZipKeepOpen') }}</p>
      <p v-if="error" role="alert" class="text-sm text-red-600 dark:text-red-400">{{ error }}</p>
      <template v-if="failed.length">
        <p class="text-sm text-amber-700 dark:text-amber-300">{{ t('imageZipFailed', String(failed.length)) }}</p>
        <ul class="max-h-48 overflow-auto text-sm"><li v-for="item in failed" :key="item.url">{{ item.filename }}</li></ul>
        <p class="text-xs text-gray-500">{{ t('imageZipLimit') }}</p>
        <button type="button" :disabled="busy" @click="collect([...failed])"
          class="rounded bg-blue-600 px-3 py-2 text-sm text-white disabled:opacity-50">{{ t('imageZipRetry') }}</button>
      </template>
      <button v-if="completed && !busy && !downloaded" type="button" @click="saveZip"
        class="rounded border border-blue-500 px-3 py-2 text-sm text-blue-600 dark:text-blue-300">{{ t('imageZipSave', String(completed)) }}</button>
    </section>
  </main>
</template>
