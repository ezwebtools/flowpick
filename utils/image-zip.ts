import { zipSync } from 'fflate'

export interface ImageZipSource {
  url: string
  filename: string
  requestHeaders?: Record<string, string>
}

export interface ImageZipJob {
  filename: string
  referrer: string
  items: ImageZipSource[]
}

const jobKey = (tabId: number) => `image-zip-${tabId}`

export async function openImageZip(job: ImageZipJob) {
  if (!browser.storage.session) throw new Error('session-storage-unavailable')
  const tab = await browser.tabs.create({ url: 'about:blank', active: false })
  if (tab.id === undefined) throw new Error('zip-tab-unavailable')
  try {
    await browser.storage.session.set({ [jobKey(tab.id)]: job })
    await browser.tabs.update(tab.id, { url: browser.runtime.getURL('/image-zip.html'), active: true })
  } catch (error) {
    await removeImageZipJob(tab.id)
    await browser.tabs.remove(tab.id).catch(() => {})
    throw error
  }
}

export async function takeImageZipJob(tabId: number): Promise<ImageZipJob | undefined> {
  const key = jobKey(tabId)
  const job = (await browser.storage.session.get(key))[key] as ImageZipJob | undefined
  await browser.storage.session.remove(key)
  return job
}

export async function removeImageZipJob(tabId: number) {
  await browser.storage.session?.remove(jobKey(tabId))
}

/** ZIP entries are leaf names, including on Windows after extraction. */
export function imageZipFilename(filename: string, used: Set<string>, contentType = '') {
  let name = filename.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 150)
  if (!name) name = 'image'
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = '_' + name
  const formats: Record<string, string> = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
    'image/heic': 'heic', 'image/heif': 'heif', 'image/avif': 'avif', 'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/tiff': 'tiff',
  }
  const extension = formats[contentType.split(';')[0]!.trim().toLowerCase()]
  if (extension && !/\.[a-z0-9]{2,5}$/i.test(name)) name += '.' + extension
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const suffix = dot > 0 ? name.slice(dot) : ''
  let unique = name
  for (let index = 2; used.has(unique.toLowerCase()); index++) unique = `${stem} (${index})${suffix}`
  used.add(unique.toLowerCase())
  return unique
}

export function buildImageZip(files: Map<string, Uint8Array>) {
  return zipSync(Object.fromEntries(files), { level: 0 })
}
