import { useEffect, useRef, useState } from 'react';
import { Film, Share2, X, Check, Loader2 } from 'lucide-react';
import type { AnalysisResult, AnalyzedMove, MoveQuality } from '@/lib/types';
import { renderGameVideo, videoFileName, videoStage, STAGE_KEY, type VideoResult } from '@/lib/game-video';
import { saveFile, shareFile, isNative, type SavedFile } from '@/native';

interface Props {
  analysis: AnalysisResult;
  orientation: 'white' | 'black';
  accuracy: { white: number; black: number };
  qualityOf?: (m: AnalyzedMove) => MoveQuality;
  onClose: () => void;
}

type Phase =
  | { k: 'pick' }
  | { k: 'render'; f: number }
  | { k: 'done'; video: VideoResult; url: string; saved: SavedFile | null; saveError: string | null }
  | { k: 'error'; msg: string };

/** App: "Save as video" — makes an MP4 of the whole game (moves, badges, eval bar, result) and saves it to the phone. */
export function GameVideoSheet({ analysis, orientation, accuracy, qualityOf, onClose }: Props) {
  const [phase, setPhase] = useState<Phase>({ k: 'pick' });
  // if the app closed in the middle of the last video, say where (helps find what went wrong on a phone)
  const [lastCrash] = useState(() => { try { return localStorage.getItem(STAGE_KEY); } catch { return null; } });
  const [speed, setSpeed] = useState<'normal' | 'fast'>('normal');
  const [style, setStyle] = useState<'edit' | 'review'>('edit');
  const [music, setMusic] = useState(true);
  const abort = useRef<AbortController | null>(null);
  const urlRef = useRef<string | null>(null);

  useEffect(() => () => {
    abort.current?.abort();
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
  }, []);

  const name = (v: VideoResult) => videoFileName(analysis, v.ext);

  async function start() {
    const ac = new AbortController();
    abort.current = ac;
    setPhase({ k: 'render', f: 0 });
    videoStage('starting');
    try {
      const video = await renderGameVideo(analysis, { orientation, accuracy, qualityOf, speed, style, music, signal: ac.signal }, (f) => setPhase({ k: 'render', f }));
      const url = URL.createObjectURL(video.blob);
      urlRef.current = url;
      let saved: SavedFile | null = null, saveError: string | null = null;
      if (isNative()) {
        videoStage(`saving (${Math.round(video.blob.size / 1e6)} MB)`);
        try { saved = await saveFile(video.blob, name(video)); } catch (e: any) { saveError = e?.message || 'Could not save the video.'; }
      }
      videoStage(null);
      setPhase({ k: 'done', video, url, saved, saveError });
    } catch (e: any) {
      videoStage(null);
      if (e?.name === 'AbortError') { onClose(); return; }
      setPhase({ k: 'error', msg: e?.message || 'Could not make the video.' });
    }
  }

  async function share(p: Extract<Phase, { k: 'done' }>) {
    if (p.saved?.uri && (await shareFile(p.saved.uri, 'Chess game video'))) return;
    // browser (or no share plugin): download it
    await saveFile(p.video.blob, name(p.video));
  }

  const cancel = () => { abort.current?.abort(); onClose(); };
  const minutes = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

  return (
    <div className="fixed inset-0 z-[70] flex items-end justify-center bg-black/60 backdrop-blur-sm animate-fade-in" onClick={phase.k === 'render' ? undefined : onClose}>
      <div className="card sheet-up w-full max-w-md rounded-b-none rounded-t-3xl p-5 pb-[calc(env(safe-area-inset-bottom)+1.25rem)]" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-2xl bg-brand-500/15 text-brand-400"><Film size={20} /></span>
          <div className="min-w-0 flex-1">
            <h3 className="text-base font-bold text-ink-100">Game video</h3>
            <p className="truncate text-xs text-ink-400">{analysis.game.white} vs {analysis.game.black} · {analysis.moves.length} moves</p>
          </div>
          {phase.k !== 'render' && (
            <button onClick={onClose} aria-label="Close" className="rounded-full p-2 text-ink-400 active:bg-ink-800"><X size={18} /></button>
          )}
        </div>

        {phase.k === 'pick' && lastCrash && (
          <p className="mb-3 rounded-xl bg-amber-500/10 px-3 py-2 text-xs text-amber-200">The app closed during the last video ({lastCrash}).</p>
        )}
        {phase.k === 'pick' && (
          <>
            <div className="mb-3 grid grid-cols-2 gap-2" role="group" aria-label="Style">
              {([['edit', 'Edit', 'Zooms, neon, beat'], ['review', 'Review', 'Badges, eval bar']] as const).map(([k, label, sub]) => (
                <button key={k} onClick={() => setStyle(k)} className={`rounded-2xl px-3 py-2.5 text-left ${style === k ? 'bg-brand-500 text-ink-950' : 'bg-ink-800 text-ink-200'}`}>
                  <span className="block text-sm font-bold">{label}</span>
                  <span className={`block text-xs ${style === k ? 'text-ink-900' : 'text-ink-400'}`}>{sub}</span>
                </button>
              ))}
            </div>
            <p className="mb-3 text-sm text-ink-300">
              {style === 'edit'
                ? 'A TikTok-style edit: the camera swings and zooms into every move on the beat, neon squares, shakes on captures, big BRILLIANT / BLUNDER / CHECKMATE moments. With move, capture and checkmate sounds.'
                : 'Every move with its badge, the eval bar and the best move on mistakes, with move sounds. Ends on the result and accuracies.'}
            </p>
            {style === 'edit' && (
              <button
                type="button"
                role="switch"
                aria-checked={music}
                onClick={() => setMusic(!music)}
                className="mb-3 flex w-full items-center justify-between rounded-2xl bg-ink-800 px-3.5 py-2.5 text-sm font-semibold text-ink-100"
              >
                Background beat
                <span className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${music ? 'bg-brand-500' : 'bg-ink-600'}`}>
                  <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all ${music ? 'left-[22px]' : 'left-0.5'}`} />
                </span>
              </button>
            )}
            <div className="mb-4 flex gap-2" role="group" aria-label="Speed">
              {(['normal', 'fast'] as const).map((s) => (
                <button key={s} onClick={() => setSpeed(s)} className={`h-10 flex-1 rounded-full text-sm font-bold ${speed === s ? 'bg-brand-500 text-ink-950' : 'bg-ink-800 text-ink-300'}`}>
                  {s === 'normal' ? 'Normal speed' : 'Fast'}
                </button>
              ))}
            </div>
            <button onClick={start} className="btn-primary h-12 w-full justify-center text-base">
              <Film size={18} /> Make video
            </button>
          </>
        )}

        {phase.k === 'render' && (
          <>
            <div className="mb-2 flex items-center gap-2 text-sm text-ink-200">
              <Loader2 size={16} className="animate-spin text-brand-400" /> Making your video… {Math.round(phase.f * 100)}%
            </div>
            <div className="mb-4 h-2 overflow-hidden rounded-full bg-ink-800">
              <div className="h-full rounded-full bg-brand-500 transition-[width] duration-200" style={{ width: `${Math.round(phase.f * 100)}%` }} />
            </div>
            <button onClick={cancel} className="btn-secondary h-11 w-full justify-center">Cancel</button>
          </>
        )}

        {phase.k === 'done' && (
          <>
            <video src={phase.url} controls playsInline className="mx-auto mb-3 max-h-[46vh] rounded-xl bg-black" />
            <p className="mb-3 flex items-start gap-1.5 text-sm text-ink-300">
              {phase.saved ? <><Check size={16} className="mt-0.5 shrink-0 text-brand-400" /> Saved to {phase.saved.where} · {minutes(phase.video.seconds)}</>
                : phase.saveError ? <span className="text-amber-300">Not saved: {phase.saveError} Use Share.</span>
                : <>{minutes(phase.video.seconds)} · {phase.video.ext.toUpperCase()}</>}
            </p>
            <div className="flex gap-2">
              <button onClick={() => share(phase)} className="btn-primary h-12 flex-1 justify-center"><Share2 size={18} /> {isNative() ? 'Share' : 'Download'}</button>
              <button onClick={onClose} className="btn-secondary h-12 flex-1 justify-center">Done</button>
            </div>
          </>
        )}

        {phase.k === 'error' && (
          <>
            <p className="mb-4 text-sm text-red-300">{phase.msg}</p>
            <button onClick={() => setPhase({ k: 'pick' })} className="btn-secondary h-11 w-full justify-center">Try again</button>
          </>
        )}
      </div>
    </div>
  );
}
