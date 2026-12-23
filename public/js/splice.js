// Pure helpers for putting recovered audio back into the audio that the client
// has already assembled from the stream. Offsets coming from the server refer
// to the ORIGINAL stream (before anything was inserted), so every earlier
// insertion shifts the real position of a later one.

/**
 * Total length of already inserted pieces that sit before (offset, index) in
 * the original stream. Pieces at the same offset are ordered by chunk index.
 * @param {{offset:number,index:number,len:number}[]} inserted
 */
export const insertedBefore = (inserted, offset, index) =>
  inserted.reduce(
    (sum, x) =>
      x.offset < offset || (x.offset === offset && x.index < index)
        ? sum + x.len
        : sum,
    0
  );

/**
 * Returns a new chunk list with `bytes` inserted at byte position `pos`.
 * @param {Uint8Array[]} chunks
 * @param {number} pos
 * @param {Uint8Array} bytes
 */
export const insertAt = (chunks, pos, bytes) => {
  const out = [];
  let acc = 0;
  let done = false;
  for (const c of chunks) {
    if (!done && pos < acc + c.length) {
      const cut = pos - acc;
      if (cut > 0) out.push(c.subarray(0, cut));
      out.push(bytes);
      out.push(c.subarray(cut));
      done = true;
    } else {
      out.push(c);
    }
    acc += c.length;
  }
  if (!done) out.push(bytes); // position at (or after) the very end
  return out;
};
