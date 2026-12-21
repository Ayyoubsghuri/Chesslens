import { useEffect, useState } from 'react';
import { Bot, Zap, Dices, Crown, Maximize2, Minimize2 } from 'lucide-react';
import { TwistBots } from './TwistBots';
import { PowerUps } from './PowerUps';
import { DrawbackChess } from './DrawbackChess';
import { ClassicVariants } from './ClassicVariants';

type Tab = 'classic' | 'bots' | 'powers' | 'drawbacks';
const TAB_KEY = 'chesslens:variants-tab';
const TABS: { id: Tab; label: string; short: string; icon: typeof Bot }[] = [
  { id: 'classic', label: 'Classic variants', short: 'Classic', icon: Crown },
  { id: 'bots', label: 'Chess, but…', short: 'Bots', icon: Bot },
  { id: 'powers', label: 'Power-ups', short: 'Power-ups', icon: Zap },
  { id: 'drawbacks', label: 'Secret Drawbacks', short: 'Drawbacks', icon: Dices },
];

/** The variants section: classic variants (Chess960, Atomic...), twisted Stockfish bots, power-ups and Secret Drawbacks. */
export function ChessVariants() {
  const [tab, setTab] = useState<Tab>(() => {
    try { const t = localStorage.getItem(TAB_KEY) as Tab | null; return t && TABS.some((x) => x.id === t) ? t : 'classic'; } catch { return 'classic'; }
  });
  const pick = (t: Tab) => { setTab(t); try { localStorage.setItem(TAB_KEY, t); } catch { /* ignore */ } };

  // Theater mode (big screens): the variants take the whole window, with a board as big as the screen allows.
  const [theater, setTheater] = useState(false);
  useEffect(() => {
    if (!theater) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setTheater(false); };
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = prev; };
  }, [theater]);

  return (
    <div className={theater ? 'variant-theater' : 'space-y-4'}>
      <div className={theater ? 'mb-3 flex items-center gap-3' : 'flex items-start gap-3'}>
        <div className="min-w-0 flex-1">
          <h2 className={theater ? '!text-lg' : '!text-2xl'}>Chess variants</h2>
          {!theater && <p className="text-sm text-ink-400">Classic variants like Atomic and Chess960, Stockfish with a twist, unfair power-ups, and chess with a hidden handicap.</p>}
        </div>
        <button onClick={() => setTheater((t) => !t)} className="hidden shrink-0 items-center gap-1.5 rounded-lg border border-ink-700 px-3 py-1.5 text-xs font-semibold text-ink-300 hover:bg-ink-700 lg:inline-flex"
          title={theater ? 'Leave theater mode (Esc)' : 'Theater mode: a bigger board'}>
          {theater ? <><Minimize2 size={14} /> Exit theater</> : <><Maximize2 size={14} /> Theater mode</>}
        </button>
      </div>
      <div className={`flex gap-1 rounded-xl bg-ink-800 p-1 ${theater ? 'mb-3' : ''}`} role="tablist">
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => pick(t.id)}
            className={`flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-xs font-semibold sm:text-sm ${tab === t.id ? 'bg-brand-500 text-ink-900' : 'text-ink-300 hover:bg-ink-700'}`}>
            <t.icon size={15} className="shrink-0" /> <span className="truncate sm:hidden">{t.short}</span><span className="hidden truncate sm:inline">{t.label}</span>
          </button>
        ))}
      </div>
      {tab === 'classic' ? <ClassicVariants /> : tab === 'bots' ? <TwistBots /> : tab === 'powers' ? <PowerUps /> : <DrawbackChess />}
    </div>
  );
}
