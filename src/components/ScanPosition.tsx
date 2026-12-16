import { createElement, useEffect, useMemo, useRef, useState } from 'react';
import { Chess, type Square } from 'chess.js';
import { X, ImagePlus, Loader2, Download, RefreshCw, Pencil, Check, ChevronLeft, ChevronRight, Eraser, ScanLine } from 'lucide-react';
import { ChessBoard } from '@/components/ChessBoard';
import { EvalBar } from '@/components/Evalbar';
import { lineSan } from '@/components/EngineLines';
import { analyzeLines, type EngineLine } from '@/lib/engine';
import {
  SCAN_DOWNLOAD_MB, castlingOf, downloadScanFiles, loadImage, placementOf, releaseScanner, scanBoard, scanDownloaded,
} from '@/lib/board-scan';

type Phase = 'check' | 'need' | 'downloading' | 'pick' | 'reading' | 'result' | 'error';

const PIECE_NAME: Record<string, string> = { k: 'king', q: 'queen', r: 'rook', b: 'bishop', n: 'knight', p: 'pawn' };
const nameOf = (i: number) => `${'abcdefgh'[i % 8]}${8 - Math.floor(i / 8)}` as Square;
const indexOf = (sq: string) => (8 - Number(sq[1])) * 8 + (sq.charCodeAt(0) - 97);
const PALETTE = ['K', 'Q', 'R', 'B', 'N', 'P', 'k', 'q', 'r', 'b', 'n', 'p'];

/** A legal start FEN for these squares, or why there is none. Picks the side to move when only one is possible. */
function buildFen(squares: string[], turn: 'w' | 'b'): { fen: string | null; turn: 'w' | 'b'; error: string | null } {
  const kings = { w: squares.filter((s) => s === 'K').length, b: squares.filter((s) => s === 'k').length };
  if (kings.w !== 1 || kings.b !== 1) {
    return { fen: null, turn, error: kings.w === 0 || kings.b === 0 ? `No ${kings.w === 0 ? 'white' : 'black'} king on the board.` : 'There are two kings of the same colour.' };
  }
  const base = `${placementOf(squares)} `;
  const tail = ` ${castlingOf(squares)} - 0 1`;
  const ok = (t: 'w' | 'b') => {
    try {
      const c = new Chess(base + t + tail);
      // the side that is NOT to move can't be in check
      const other = new Chess(base + (t === 'w' ? 'b' : 'w') + tail.replace(/ [KQkq]+ /, ' - '));
      return other.inCheck() ? null : c;
    } catch { return null; }
  };
  if (ok(turn)) return { fen: base + turn + tail, turn, error: null };
  const t2 = turn === 'w' ? 'b' : 'w';
  if (ok(t2)) return { fen: base + t2 + tail, turn: t2, error: null };
  return { fen: null, turn, error: 'This position is not legal (pawns on the first/last rank, or both kings in check).' };
}

export function ScanPosition({ onClose }: { onClose: () => void }) {
  const [phase, setPhase] = useState<Phase>('check');
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const [picture, setPicture] = useState<string | null>(null);
  const [squares, setSquares] = useState<string[] | null>(null);
  const [unsure, setUnsure] = useState<number[]>([]);
  const [turn, setTurn] = useState<'w' | 'b'>('w');
  const [view, setView] = useState<'white' | 'black'>('white');
  const [editing, setEditing] = useState(false);
  const [picked, setPicked] = useState<number | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let alive = true;
    scanDownloaded().then((ok) => { if (alive) setPhase(ok ? 'pick' : 'need'); });
    return () => { alive = false; void releaseScanner(); };
  }, []);
  useEffect(() => () => { if (picture) URL.revokeObjectURL(picture); }, [picture]);

  async function download() {
    setPhase('downloading');
    setProgress(0);
    try {
      await downloadScanFiles(setProgress);
      setPhase('pick');
    } catch (e: any) {
      setError(`Download failed: ${e?.message || e}. Check your internet and try again.`);
      setPhase('need');
    }
  }

  async function onFile(f: File | undefined) {
    if (!f) return;
    setError('');
    setPicture(URL.createObjectURL(f));
    setPhase('reading');
    try {
      const img = await loadImage(f);
      const r = await scanBoard(img);
      img.close();
      setSquares(r.squares);
      setUnsure(r.unsure);
      setView(r.blackBottom ? 'black' : 'white');
      setTurn(r.blackBottom ? 'b' : 'w');
      setEditing(false);
      setPicked(null);
      setPhase('result');
    } catch (e: any) {
      setError(`Could not read the picture: ${e?.message || e}`);
      setPhase('error');
    }
  }

  const start = useMemo(() => (squares ? buildFen(squares, turn) : null), [squares, turn]);
  useEffect(() => { if (start && start.turn !== turn) setTurn(start.turn); }, [start, turn]);

  // explore: moves played from the scanned position
  const [line, setLine] = useState<{ fens: string[]; ucis: string[]; at: number }>({ fens: [], ucis: [], at: 0 });
  useEffect(() => { setLine({ fens: start?.fen ? [start.fen] : [], ucis: [], at: 0 }); }, [start?.fen]);
  const fen = line.fens[line.at] ?? null;
  const last = line.at > 0 ? line.ucis[line.at - 1] : null;

  // engine: a quick look, then a deeper one
  const [lines, setLines] = useState<{ fen: string; lines: EngineLine[]; depth: number } | null>(null);
  useEffect(() => {
    if (!fen || editing) return;
    let alive = true;
    const t = window.setTimeout(async () => {
      for (const depth of [12, 18]) {
        try {
          const ls = await analyzeLines(fen, depth, 3);
          if (!alive) return;
          setLines({ fen, lines: ls, depth });
        } catch { return; }
      }
    }, 150);
    return () => { alive = false; window.clearTimeout(t); };
  }, [fen, editing]);
  const shown = lines?.fen === fen ? lines : null;
  const best = shown?.lines[0] ?? null;
  const over = useMemo(() => {
    if (!fen) return null;
    try { const c = new Chess(fen); return c.isCheckmate() ? 'Checkmate' : c.isStalemate() ? 'Stalemate' : c.isDraw() ? 'Draw' : null; } catch { return null; }
  }, [fen]);

  const boardPx = Math.min(typeof window !== 'undefined' ? window.innerWidth - 24 : 360, 440);

  function setSquare(i: number, piece: string) {
    if (!squares) return;
    const next = squares.slice();
    next[i] = piece;
    setSquares(next);
    setUnsure((u) => u.filter((x) => x !== i));
  }

  const unsureLeft = unsure;

  return (
    <div className="fixed inset-0 z-[70] flex flex-col bg-ink-950 text-ink-100 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]" onClick={(e) => e.stopPropagation()}>
      <div className="flex items-center gap-2 border-b border-ink-800 px-3 py-2.5">
        <ScanLine size={20} className="text-brand-400" />
        <h2 className="flex-1 text-base font-bold">Scan a position</h2>
        <button onClick={onClose} className="btn-ghost rounded-lg p-1.5" aria-label="Close"><X size={20} /></button>
      </div>
      <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => { void onFile(e.target.files?.[0]); e.target.value = ''; }} />

      <div className="flex-1 overflow-y-auto px-3 py-3">
        {phase === 'check' && <div className="flex justify-center py-16 text-ink-400"><Loader2 className="animate-spin" /></div>}

        {(phase === 'need' || phase === 'downloading') && (
          <div className="mx-auto max-w-sm py-8 text-center">
            <ScanLine size={40} className="mx-auto text-brand-400" />
            <p className="mt-3 text-sm text-ink-300">Take a photo or pick a screenshot of a chess board. The app reads the position on your phone and shows the best move.</p>
            <p className="mt-2 text-xs text-ink-400">The first time, it needs to download the board reader ({SCAN_DOWNLOAD_MB} MB, once).</p>
            {error && <p className="mt-3 rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-300">{error}</p>}
            {phase === 'need' ? (
              <button onClick={download} className="btn-primary mx-auto mt-5"><Download size={16} /> Download ({SCAN_DOWNLOAD_MB} MB)</button>
            ) : (
              <div className="mt-5">
                <div className="h-2 overflow-hidden rounded-full bg-ink-800"><div className="h-full bg-brand-500 transition-all" style={{ width: `${Math.round(progress * 100)}%` }} /></div>
                <p className="mt-2 font-mono text-xs text-ink-400">{Math.round(progress * 100)}%</p>
              </div>
            )}
          </div>
        )}

        {(phase === 'pick' || phase === 'error') && (
          <div className="mx-auto max-w-sm py-8 text-center">
            <button onClick={() => fileRef.current?.click()} className="flex w-full flex-col items-center gap-2 rounded-2xl border-2 border-dashed border-ink-700 bg-ink-900 px-4 py-10 active:bg-ink-800">
              <ImagePlus size={36} className="text-brand-400" />
              <span className="text-sm font-semibold">Choose a picture</span>
              <span className="text-xs text-ink-400">Screenshot, book diagram or photo of a screen</span>
            </button>
            {error && <p className="mt-3 rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-300">{error}</p>}
          </div>
        )}

        {phase === 'reading' && (
          <div className="mx-auto max-w-sm py-8 text-center">
            {picture && <img src={picture} alt="" className="mx-auto max-h-56 rounded-lg opacity-70" />}
            <p className="mt-4 flex items-center justify-center gap-2 text-sm text-ink-300"><Loader2 size={16} className="animate-spin" /> Reading the board…</p>
          </div>
        )}

        {phase === 'result' && squares && (
          <div className="mx-auto flex max-w-md flex-col items-center gap-3">
            <div className="flex w-full flex-wrap items-center gap-2">
              <div className="flex overflow-hidden rounded-full border border-ink-700 text-xs font-bold">
                <button onClick={() => setTurn('w')} className={`px-3 py-1.5 ${turn === 'w' ? 'bg-ink-100 text-ink-950' : 'text-ink-300'}`}>White to move</button>
                <button onClick={() => setTurn('b')} className={`px-3 py-1.5 ${turn === 'b' ? 'bg-ink-100 text-ink-950' : 'text-ink-300'}`}>Black to move</button>
              </div>
              <button onClick={() => setView((v) => (v === 'white' ? 'black' : 'white'))} className="rounded-full border border-ink-700 p-1.5 text-ink-300" aria-label="Flip board"><RefreshCw size={15} /></button>
              <button onClick={() => { setEditing((e) => !e); setPicked(null); }} className={`ml-auto inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-xs font-bold ${editing ? 'bg-brand-500 text-ink-950' : 'border border-ink-700 text-ink-300'}`}>
                {editing ? <><Check size={14} /> Done</> : <><Pencil size={14} /> Fix squares</>}
              </button>
            </div>

            {editing ? (
              <>
                {/* fixed height: the board below must not move when the picture finishes loading (taps would hit the wrong square) */}
                {picture && <div className="flex h-40 w-full justify-center"><img src={picture} alt="Your picture" className="h-full rounded-lg object-contain" /></div>}
                <ChessBoard
                  key="edit"
                  fen={`${placementOf(squares)} w - - 0 1`}
                  orientation={view}
                  size={boardPx}
                  showCelebration={false}
                  highlightSquare={picked !== null ? nameOf(picked) : null}
                  arrows={null}
                  onSquareClick={(sq) => setPicked(indexOf(sq))}
                />
                {unsureLeft.length > 0 && (
                  <p className="text-center text-xs text-orange-300">Check {unsureLeft.map(nameOf).join(', ')}: the reader wasn't sure about {unsureLeft.length > 1 ? 'these squares' : 'this square'}.</p>
                )}
                <p className="text-center text-xs text-ink-400">{picked === null ? 'Tap a square, then the piece that belongs there.' : `Square ${nameOf(picked)}:`}</p>
                {picked !== null && (
                  <div className="grid w-full grid-cols-7 gap-1.5">
                    {PALETTE.map((p) => (
                      <button key={p} onClick={() => setSquare(picked, p)} className="flex h-11 items-center justify-center rounded-lg bg-ink-800 active:bg-ink-700" aria-label={PIECE_NAME[p.toLowerCase()] + (p === p.toUpperCase() ? ' (white)' : ' (black)')}>
                        <span className="cg-wrap relative block h-9 w-9">
                          {createElement('piece', { className: `${PIECE_NAME[p.toLowerCase()]} ${p === p.toUpperCase() ? 'white' : 'black'}`, style: { width: '100%', height: '100%' } })}
                        </span>
                      </button>
                    ))}
                    <button onClick={() => setSquare(picked, '1')} className="flex h-11 items-center justify-center rounded-lg bg-ink-800 text-ink-300 active:bg-ink-700" aria-label="Empty square"><Eraser size={20} /></button>
                  </div>
                )}
              </>
            ) : start?.fen && fen ? (
              <>
                <div className="w-full" style={{ maxWidth: boardPx }}>
                  <EvalBar evaluation={best ? ({ evaluation: best.evaluation, mate: best.mate } as any) : null} orientation={view} horizontal />
                </div>
                <ChessBoard
                  key="play"
                  fen={fen}
                  orientation={view}
                  size={boardPx}
                  interactive
                  showCelebration={false}
                  bestMoveUci={best && !over ? best.uci : null}
                  lastMove={last ? { from: last.slice(0, 2) as Square, to: last.slice(2, 4) as Square } : null}
                  onUserMove={(m) => setLine((l) => ({
                    fens: [...l.fens.slice(0, l.at + 1), m.fen],
                    ucis: [...l.ucis.slice(0, l.at), m.from + m.to + (m.promotion ?? '')],
                    at: l.at + 1,
                  }))}
                />
                <div className="w-full rounded-xl bg-ink-900 px-3 py-2" style={{ maxWidth: boardPx }}>
                  {over ? (
                    <p className="py-1 text-center text-sm font-bold">{over}</p>
                  ) : shown ? (
                    <>
                      <p className="mb-1 text-[11px] text-ink-400">Best move{shown.lines.length > 1 ? 's' : ''} · depth {shown.depth}</p>
                      {shown.lines.map((l, i) => (
                        <div key={i} className="flex items-center gap-2 py-0.5">
                          <span className={`w-14 shrink-0 rounded px-1 text-center font-mono text-xs font-bold ${(l.mate !== null ? l.mate > 0 : (l.evaluation ?? 0) >= 0) ? 'bg-[#f0f0f0] text-[#1f1f1f]' : 'bg-[#3a3a3a] text-[#f0f0f0]'}`}>
                            {l.mate !== null ? `${l.mate > 0 ? '' : '-'}M${Math.abs(l.mate)}` : `${(l.evaluation ?? 0) >= 0 ? '+' : ''}${(l.evaluation ?? 0).toFixed(2)}`}
                          </span>
                          <span className={`min-w-0 flex-1 truncate text-[13px] ${i === 0 ? 'font-bold text-ink-100' : 'text-ink-300'}`}>{lineSan(fen, l)}</span>
                        </div>
                      ))}
                    </>
                  ) : (
                    <p className="flex items-center gap-2 py-1 text-xs text-ink-400"><Loader2 size={14} className="animate-spin" /> Finding the best move…</p>
                  )}
                </div>
                <div className="flex w-full items-center gap-2" style={{ maxWidth: boardPx }}>
                  <button disabled={line.at === 0} onClick={() => setLine((l) => ({ ...l, at: l.at - 1 }))} className="btn-secondary flex-1 justify-center disabled:opacity-40"><ChevronLeft size={16} /> Back</button>
                  <button disabled={line.at >= line.fens.length - 1} onClick={() => setLine((l) => ({ ...l, at: l.at + 1 }))} className="btn-secondary flex-1 justify-center disabled:opacity-40">Forward <ChevronRight size={16} /></button>
                </div>
                <p className="text-center text-[11px] text-ink-400">Move pieces on the board to try ideas. Castling is allowed only if the king and rook are on their starting squares.</p>
                {unsure.length > 0 && <p className="text-center text-xs text-orange-300">The reader wasn't sure about {unsure.length} square{unsure.length > 1 ? 's' : ''}. Check the board, and use “Fix squares” if something is wrong.</p>}
              </>
            ) : (
              <div className="w-full rounded-xl bg-red-500/10 px-3 py-3 text-center text-sm text-red-300">
                {start?.error} Use “Fix squares” to correct the board.
              </div>
            )}

            <button onClick={() => fileRef.current?.click()} className="btn-secondary mt-1"><ImagePlus size={16} /> Scan another picture</button>
          </div>
        )}
      </div>
    </div>
  );
}
