import { detectBeat } from './beat-detect';
import type { CustomSound } from './game-video';

/**
 * The user's own sound for videos: any audio or video file picked on the phone. Kept on the device only
 * (IndexedDB), so it is still there next time.
 */
const DB = 'chesslens-media', STORE = 'files', KEY = 'video-sound';
/** Bigger files are refused: the whole sound is decoded in memory. */
export const MAX_SOUND_BYTES = 40 * 1024 * 1024;

function db(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function put(value: unknown): Promise<void> {
  const d = await db();
  await new Promise<void>((res, rej) => {
    const tx = d.transaction(STORE, 'readwrite');
    if (value === undefined) tx.objectStore(STORE).delete(KEY); else tx.objectStore(STORE).put(value, KEY);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
  d.close();
}

async function get(): Promise<{ name: string; blob: Blob } | undefined> {
  const d = await db();
  const v = await new Promise<any>((res, rej) => {
    const r = d.transaction(STORE).objectStore(STORE).get(KEY);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  d.close();
  return v && v.blob instanceof Blob ? v : undefined;
}

/** Reads the sound out of the file (works for videos too) and finds its tempo and first beat. */
export async function decodeSound(blob: Blob, name: string): Promise<CustomSound> {
  if (blob.size > MAX_SOUND_BYTES) throw new Error('That file is too big (max 40 MB). Pick a shorter clip.');
  const OAC = (globalThis as any).OfflineAudioContext || (globalThis as any).webkitOfflineAudioContext;
  if (!OAC) throw new Error('This phone cannot read sound files.');
  const ctx: OfflineAudioContext = new OAC(2, 1, 48000);
  let buffer: AudioBuffer;
  try {
    buffer = await ctx.decodeAudioData(await blob.arrayBuffer());
  } catch {
    throw new Error("Couldn't read any sound in that file. Try an MP3, M4A or MP4.");
  }
  if (buffer.duration < 2) throw new Error('That sound is too short.');
  // tempo from (at most) the first 90 seconds, mixed to mono
  const n = Math.min(buffer.length, Math.floor(buffer.sampleRate * 90));
  const mono = new Float32Array(n);
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const d = buffer.getChannelData(ch);
    for (let i = 0; i < n; i++) mono[i] += d[i] / buffer.numberOfChannels;
  }
  const { bpm, offset } = detectBeat(mono, buffer.sampleRate);
  return { buffer, bpm, offset, name };
}

/** Saves the picked file and returns it ready to use. */
export async function setVideoSound(file: File): Promise<CustomSound> {
  const sound = await decodeSound(file, file.name);
  try { await put({ name: file.name, blob: file }); } catch { /* still usable for this video */ }
  return sound;
}

/** The sound picked last time, if any. */
export async function loadVideoSound(): Promise<CustomSound | null> {
  try {
    const v = await get();
    return v ? await decodeSound(v.blob, v.name) : null;
  } catch {
    return null;
  }
}

export async function clearVideoSound(): Promise<void> {
  try { await put(undefined); } catch { /* ignore */ }
}
