/**
 * Download a file into memory with progress, for saving big files offline. Gives up with an error when no data
 * arrives for `stallMs`, so a stuck download (flaky phone network, Safari) shows an error instead of hanging.
 */
export async function downloadWithProgress(url: string, onBytes: (got: number) => void, stallMs = 20_000): Promise<Blob> {
  const ctrl = new AbortController();
  let timer = 0;
  const arm = () => { clearTimeout(timer); timer = window.setTimeout(() => ctrl.abort(), stallMs); };
  arm();
  try {
    const r = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
    if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
    const type = r.headers.get('content-type') || 'application/octet-stream';
    const reader = r.body.getReader();
    const parts: Uint8Array[] = [];
    let got = 0;
    for (;;) {
      arm();
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      onBytes(got);
    }
    return new Blob(parts as BlobPart[], { type });
  } catch (e) {
    if (ctrl.signal.aborted) throw new Error('The download stopped (no data for 20 seconds). Check your internet and press Save again: it continues where it stopped.');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
