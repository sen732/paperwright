/** Deflate and inflate (zlib framing) with the platform's own streams, which browsers and Node both have. */

export async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Inflates into exactly `size` bytes. Data that is damaged or followed by junk gives what could be read; `got` says how much. */
export async function inflate(data: Uint8Array, size: number): Promise<{ data: Uint8Array; got: number }> {
  const out = new Uint8Array(size);
  let got = 0;
  const reader = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  try {
    while (got < size) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, size - got);
      out.set(part, got);
      got += part.length;
    }
    await reader.cancel();
  } catch {
    // the part before the damage is kept
  }
  return { data: out, got };
}
