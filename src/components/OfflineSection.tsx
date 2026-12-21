import { useEffect, useState } from 'react';
import { CloudDownload, Check, Loader2 } from 'lucide-react';
import { OFFLINE_TOTAL_MB, allSavedOffline, offlineSupported, saveAllOffline } from '@/lib/offline';

/** Settings (website only): save everything so the app works with no internet, e.g. added to an iPhone's home screen. */
export function OfflineSection() {
  const [state, setState] = useState<'checking' | 'missing' | 'saving' | 'saved' | 'error'>('checking');
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => { allSavedOffline().then((ok) => setState(ok ? 'saved' : 'missing')).catch(() => setState('missing')); }, []);
  if (!offlineSupported()) return null;

  async function save() {
    setState('saving'); setProgress(0); setError('');
    try { await saveAllOffline(setProgress); setState('saved'); } catch (e: any) { setError(String(e?.message || e)); setState('error'); }
  }

  return (
    <div className="rounded-xl border border-ink-700 bg-ink-800/50 p-3">
      <p className="flex items-center gap-2 text-sm font-medium text-ink-200"><CloudDownload size={14} /> Use offline</p>
      <p className="mt-1 text-xs text-ink-400">The app itself is already saved on this device. This also saves the puzzle database, the Maia game rating and the board scanner ({OFFLINE_TOTAL_MB} MB), so everything works with no internet. On iPhone: Share, then Add to Home Screen.</p>
      {state === 'saved' ? (
        <p className="mt-2 flex items-center gap-1.5 text-xs font-semibold text-brand-300"><Check size={14} /> Everything is saved for offline use.</p>
      ) : state === 'saving' ? (
        <div className="mt-2">
          <div className="h-2 overflow-hidden rounded-full bg-ink-900"><div className="h-full bg-brand-500 transition-all" style={{ width: `${Math.round(progress * 100)}%` }} /></div>
          <p className="mt-1 flex items-center gap-1.5 text-xs text-ink-400"><Loader2 size={12} className="animate-spin" /> Saving… {Math.round(progress * 100)}%</p>
        </div>
      ) : (
        <>
          {error && <p className="mt-2 rounded-lg bg-red-500/10 px-2 py-1 text-xs text-red-300">Could not save everything: {error}</p>}
          <button onClick={save} disabled={state === 'checking'} className="btn-secondary mt-2 text-xs"><CloudDownload size={14} /> Save everything for offline ({OFFLINE_TOTAL_MB} MB)</button>
        </>
      )}
    </div>
  );
}
