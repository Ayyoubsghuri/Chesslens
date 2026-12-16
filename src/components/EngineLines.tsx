import { useEffect, useState } from 'react';
import { Chess } from 'chess.js';
import { analyzeLines, type EngineLine } from '@/lib/engine';

/** Chess.com-style engine lines under the eval bar (app only): the top two lines with their scores. */
export function EngineLines({ fen, depth = 14, rows = 2 }: { fen: string; depth?: number; rows?: number }) {
  const [state, setState] = useState<{ fen: string; lines: EngineLine[] } | null>(null);

  useEffect(() => {
    let alive = true;
    const t = window.setTimeout(() => {
      analyzeLines(fen, depth, 3)
        .then((lines) => { if (alive) setState({ fen, lines }); })
        .catch(() => { if (alive) setState({ fen, lines: [] }); });
    }, 220);
    return () => { alive = false; window.clearTimeout(t); };
  }, [fen, depth]);

  const lines = state?.fen === fen ? state.lines.slice(0, rows) : null;
  return (
    <div className="shrink-0 border-b border-ink-800 bg-ink-950" aria-label="Engine lines">
      {Array.from({ length: rows }, (_, i) => {
        const l = lines?.[i];
        return (
          <div key={i} className="flex h-[26px] items-center gap-2 overflow-hidden px-2">
            <EvalChip line={l ?? null} pending={!lines} />
            <span className="min-w-0 flex-1 truncate whitespace-nowrap text-[13px] font-semibold text-ink-200">
              {l ? lineSan(fen, l) : lines ? '' : '…'}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function EvalChip({ line, pending }: { line: EngineLine | null; pending: boolean }) {
  if (!line) {
    return <span className={`h-[19px] w-[46px] shrink-0 rounded ${pending ? 'animate-pulse bg-ink-800' : ''}`} />;
  }
  const whiteGood = line.mate !== null ? line.mate > 0 : (line.evaluation ?? 0) >= 0;
  const text = line.mate !== null
    ? `${line.mate > 0 ? '' : '-'}M${Math.abs(line.mate)}`
    : `${(line.evaluation ?? 0) >= 0 ? '+' : ''}${(line.evaluation ?? 0).toFixed(2)}`;
  return (
    <span
      className="inline-flex h-[19px] min-w-[46px] shrink-0 items-center justify-center rounded px-1 font-mono text-[12px] font-bold"
      style={whiteGood ? { background: '#f0f0f0', color: '#1f1f1f' } : { background: '#3a3a3a', color: '#f0f0f0' }}
    >
      {text}
    </span>
  );
}

/** "8. g3 Nxg3 9. hxg3 Qxh1+" from the UCI line (stops at the first move it can't read). */
export function lineSan(fen: string, line: EngineLine): string {
  const ucis = (line.pv || line.uci).split(/\s+/).filter(Boolean).slice(0, 12);
  let c: Chess;
  try { c = new Chess(fen); } catch { return line.uci; }
  const out: string[] = [];
  let n = Number(fen.split(' ')[5]) || 1;
  for (let i = 0; i < ucis.length; i++) {
    const u = ucis[i];
    const white = c.turn() === 'w';
    let san: string;
    try {
      san = c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] as any }).san;
    } catch { break; }
    if (white) out.push(`${n}. ${san}`);
    else out.push(i === 0 ? `${n}... ${san}` : san);
    if (!white) n++;
  }
  return out.join(' ');
}
