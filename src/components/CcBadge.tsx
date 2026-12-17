import { BookOpen, ThumbsUp, AlertCircle, AlertTriangle, XCircle, Star, X, Check } from 'lucide-react';
import type { MoveQuality } from '@/lib/types';

/** App (neon skin): Chess.com-style colours and icons for every move class. The website keeps its own. */
export const CC_META: Record<MoveQuality, { color: string; icon: any; symbol: string; label: string }> = {
  brilliant: { color: '#1baca6', icon: Star, symbol: '!!', label: 'Brilliant' },
  great:     { color: '#5c8bb0', icon: ThumbsUp, symbol: '!', label: 'Great' },
  best:      { color: '#81b64c', icon: Star, symbol: '', label: 'Best' },
  excellent: { color: '#81b64c', icon: ThumbsUp, symbol: '', label: 'Excellent' },
  good:      { color: '#77915f', icon: Check, symbol: '', label: 'Good' },
  interesting:{ color: '#c070d8', icon: Star, symbol: '?✦', label: 'Interesting' },
  forced:    { color: '#8b9aa5', icon: Star, symbol: '⊣', label: 'Forced' },
  novelty:   { color: '#3d8fd6', icon: Star, symbol: '✺', label: 'Novelty' },
  forcedLoss:{ color: '#a0706c', icon: Star, symbol: '⊣?', label: 'Forced (lost)' },
  book:      { color: '#a88865', icon: BookOpen, symbol: '', label: 'Book' },
  inaccuracy:{ color: '#f7c045', icon: AlertCircle, symbol: '?!', label: 'Inaccuracy' },
  mistake:   { color: '#e58f2a', icon: AlertTriangle, symbol: '?', label: 'Mistake' },
  miss:      { color: '#ee6b55', icon: X, symbol: '', label: 'Miss' },
  blunder:   { color: '#ca3431', icon: XCircle, symbol: '??', label: 'Blunder' },
};

/** The classes Chess.com marks in its move list (the rest stay plain). */
export const CC_NOTABLE: ReadonlySet<MoveQuality> = new Set(['brilliant', 'great', 'interesting', 'novelty', 'inaccuracy', 'mistake', 'miss', 'blunder']);

/** Every class gets its badge in the app's move list and strip. */
export const CC_SHOWN: ReadonlySet<MoveQuality> = new Set(['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'miss', 'blunder', 'interesting', 'forced', 'forcedLoss', 'novelty']);

export const hexA = (hex: string, a: number) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
};

/** Solid round badge: white "!!", "?", "??"... or a white icon, like Chess.com. */
export function CcBadge({ quality, size = 16 }: { quality: MoveQuality; size?: number }) {
  const m = CC_META[quality] ?? CC_META.good;
  const Icon = m.icon;
  return (
    <span
      title={m.label}
      className="inline-flex shrink-0 items-center justify-center rounded-full"
      style={{ width: size, height: size, backgroundColor: m.color, boxShadow: '0 1px 2px rgba(0,0,0,.35)' }}
    >
      {m.symbol ? (
        <span className="font-black leading-none text-white" style={{ fontSize: Math.round(size * (m.symbol.length > 1 ? 0.5 : 0.62)), letterSpacing: '-0.05em' }}>{m.symbol}</span>
      ) : (
        <Icon size={Math.round(size * 0.62)} className="text-white" strokeWidth={3} />
      )}
    </span>
  );
}
