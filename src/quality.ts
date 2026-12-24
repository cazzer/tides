// The device's quality tier (tides-qlu), the one place that decides it:
// ?quality=low or ?quality=high in the URL, else the choice saved in Settings
// (tides-lh5), else high, on every device. Phones and tablets keep their
// memory caps at high (isTouchDevice). Texture sets and mesh detail all read
// it once at load, so a device never mixes tiers and a new choice applies on
// reload.
export type QualityTier = 'low' | 'high'

const QUALITY_KEY = 'tides.quality'

/** Phones and tablets by user agent (iPadOS's desktop UA aside: isTouchMac). */
const MOBILE_UA = /Android|iPhone|iPad|iPod|Mobi/i

export function resolveQualityTier(search: string, saved: string | null = null): QualityTier {
  const override = new URLSearchParams(search).get('quality')
  if (override === 'low' || override === 'high') return override
  return saved === 'low' ? 'low' : 'high'
}

/** The choice saved on this device; high when none, or storage is unavailable. */
export function savedQualityChoice(): QualityTier {
  try {
    const saved = typeof localStorage === 'undefined' ? null : localStorage.getItem(QUALITY_KEY)
    return saved === 'low' ? 'low' : 'high'
  } catch {
    return 'high'
  }
}

/** Saves the choice for the next load; false when storage refused it. */
export function saveQualityChoice(choice: QualityTier): boolean {
  try {
    localStorage.setItem(QUALITY_KEY, choice)
    return true
  } catch {
    return false
  }
}

/** This page's tier; high outside a browser. */
export function qualityTier(): QualityTier {
  if (typeof window === 'undefined') return 'high'
  return resolveQualityTier(window.location.search, savedQualityChoice())
}

export function isLowQuality(): boolean {
  return qualityTier() === 'low'
}

/**
 * iPadOS reports a desktop Safari UA ("Macintosh"); only its touch points
 * tell it from a Mac, which reports 0.
 */
export function isTouchMac(userAgent: string, maxTouchPoints: number): boolean {
  return /Macintosh/.test(userAgent) && maxTouchPoints > 1
}

/**
 * A phone or tablet, iPads included, whatever the tier: a phone-class
 * memory budget (the flight map cap, the surface tiles' budget).
 */
export function isTouchDevice(userAgent: string, maxTouchPoints: number): boolean {
  return MOBILE_UA.test(userAgent) || isTouchMac(userAgent, maxTouchPoints)
}

/** Whether this page runs on a phone or tablet (isTouchDevice); false outside a browser. */
export function touchDevice(): boolean {
  if (typeof window === 'undefined') return false
  return isTouchDevice(navigator.userAgent, navigator.maxTouchPoints ?? 0)
}

/**
 * The widest flight-only map (tides-01v.6) this device fetches, or null for
 * none: 8k on desktops, 4k on phones and tablets, iPads included (an 8k map is
 * a third of a phone-class memory budget), and never wider than the GPU
 * takes. A phone or tablet keeps the 4k cap at the high tier (tides-8h7.6,
 * board option A): the high look, with a phone's memory caps.
 */
export function resolveFlightTextureCap(
  search: string,
  userAgent: string,
  maxTouchPoints: number,
  maxTextureSize: number,
  saved: string | null = null
): 8192 | 4096 | null {
  const capped = resolveQualityTier(search, saved) === 'low' || isTouchDevice(userAgent, maxTouchPoints)
  const cap = capped ? 4096 : 8192
  if (maxTextureSize >= cap) return cap
  return maxTextureSize >= 4096 ? 4096 : null
}

/** This page's flight map cap; 8k outside a browser. */
export function flightTextureCap(maxTextureSize: number): 8192 | 4096 | null {
  if (typeof window === 'undefined') return 8192
  return resolveFlightTextureCap(
    window.location.search,
    navigator.userAgent,
    navigator.maxTouchPoints ?? 0,
    maxTextureSize,
    savedQualityChoice()
  )
}
