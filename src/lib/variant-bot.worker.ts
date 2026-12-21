/// <reference lib="webworker" />
/** Runs the classic-variants bot off the main thread, so the board stays smooth while it thinks. */
import Module from 'ffish-es6';
import type { FairyStockfish } from 'ffish-es6';
import { chooseMove, type BotLevel } from './variant-search';
import { addCustomVariants, makeBoard, variantById, type VariantId } from './classic-variants';

interface Req { id: number; wasm: string; uci: string; variant: VariantId; is960: boolean; startFen: string; ucis: string[]; level: BotLevel }

let ffP: Promise<FairyStockfish> | null = null;

self.onmessage = async (e: MessageEvent<Req>) => {
  const r = e.data;
  try {
    if (!ffP) ffP = Module({ locateFile: () => r.wasm });
    const ff = await ffP;
    addCustomVariants(ff);
    const b = makeBoard(ff, variantById(r.variant), r.startFen, r.ucis);
    const move = chooseMove(b, { variant: r.variant, level: r.level });
    b.delete();
    (self as unknown as Worker).postMessage({ id: r.id, move });
  } catch (err) {
    ffP = null;
    (self as unknown as Worker).postMessage({ id: r.id, move: null, error: String(err) });
  }
};
