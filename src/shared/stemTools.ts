export interface StemToolRecommendation {
  readonly id: string
  readonly name: string
  readonly url: string
  readonly badge: string
  readonly summary: string
}

/**
 * Curated external AI stem-separation tools recommended inside Inton's Import Stems guide.
 * This list is also the single source of truth for Electron's strict external-URL allowlist.
 */
export const RECOMMENDED_STEM_TOOLS: readonly StemToolRecommendation[] = [
  {
    id: 'uvr5',
    name: 'Ultimate Vocal Remover (UVR5)',
    url: 'https://github.com/Anjok07/ultimatevocalremovergui',
    badge: 'FREE · LOCAL',
    summary: 'Open-source macOS/Windows app with MDX-Net & RoFormer vocal isolation.',
  },
  {
    id: 'demucs',
    name: 'Demucs (Meta)',
    url: 'https://github.com/facebookresearch/demucs',
    badge: 'FREE · CLI',
    summary: 'Open-source local 2-stem & 4-stem neural separator (HTDemucs).',
  },
  {
    id: 'bandlab',
    name: 'BandLab Splitter',
    url: 'https://www.bandlab.com/splitter',
    badge: 'FREE · WEB / IPAD',
    summary: 'Fast browser & iPadOS stem splitter exporting Vocals + Instrumental MP3/WAV.',
  },
  {
    id: 'moises',
    name: 'Moises',
    url: 'https://moises.ai/',
    badge: 'WEB · MAC · IPAD',
    summary: 'Dedicated vocal/backing separator with desktop and iPad apps.',
  },
  {
    id: 'lalal',
    name: 'LALAL.AI',
    url: 'https://www.lalal.ai/',
    badge: 'WEB',
    summary: 'High-accuracy browser vocal & instrumental stem separation (MP3/WAV).',
  },
] as const

export const ALLOWED_EXTERNAL_URLS: ReadonlySet<string> = new Set(
  RECOMMENDED_STEM_TOOLS.map((tool) => tool.url),
)

/**
 * Exact-match HTTPS allowlist check used by both Electron main IPC (`openExternalUrl`)
 * and renderer UI before opening any external website.
 */
export function isAllowedExternalUrl(url: string): boolean {
  if (typeof url !== 'string' || url.length === 0 || url.length > 256) return false
  return ALLOWED_EXTERNAL_URLS.has(url)
}
