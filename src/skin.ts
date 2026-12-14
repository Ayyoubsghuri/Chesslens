/**
 * Which design the app wears.
 *  - 'neon': the Android app's own design (dark, mint green, lime, bold sans-serif).
 *  - 'classic': the website.
 * The Android app always uses neon. On the web, phone-size screens get neon too (the app look); bigger screens keep
 * classic. ?skin=neon / ?skin=classic picks one by hand (remembered on that device). VITE_SKIN=neon forces it.
 */
import { Capacitor } from '@capacitor/core';

export type Skin = 'neon' | 'classic';
const KEY = 'chesslens:skin';

/** The skin picked by hand (?skin=…, remembered), the app, or the build; null when nothing was picked. */
function chosen(): Skin | null {
  try { if (Capacitor.isNativePlatform()) return 'neon'; } catch { /* not native */ }
  if ((import.meta.env.VITE_SKIN as string | undefined) === 'neon') return 'neon';
  try {
    const q = new URLSearchParams(window.location.search).get('skin');
    if (q === 'neon' || q === 'classic') { localStorage.setItem(KEY, q); return q; }
    const saved = localStorage.getItem(KEY);
    if (saved === 'neon' || saved === 'classic') return saved;
  } catch { /* storage blocked */ }
  return null;
}

function isPhoneScreen(): boolean {
  try { return window.matchMedia('(max-width: 640px)').matches; } catch { return false; }
}

function detect(): Skin {
  return chosen() ?? (isPhoneScreen() ? 'neon' : 'classic');
}

export const SKIN: Skin = typeof window === 'undefined' ? 'classic' : detect();
export const isNeon = SKIN === 'neon';
/**
 * The app's own analysis rules (Chess.com-style brilliants etc.). Only the app (or a hand-picked/forced neon skin):
 * the phone website wears the app's look but keeps the website's analysis, so a game reads the same on any screen.
 */
export const appRules = typeof window !== 'undefined' && chosen() === 'neon';

/** Puts the skin's class on <html> (call before the first render). */
export function applySkin() {
  if (typeof document !== 'undefined') document.documentElement.classList.toggle('skin-neon', isNeon);
}
