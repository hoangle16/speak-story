import { PassThrough } from "stream";
import { randomUUID } from "crypto";
import { log } from "../../utils/log";

/**
 * Turns one chunk of text into audio. It may return null or throw when the
 * chunk can't be synthesized; a thrown Error's message is shown to the user as
 * the reason the passage was skipped.
 */
export type ChunkProcessor = (
  chunk: string,
  index: number,
  total: number
) => Promise<Buffer | null>;

interface StreamChunksOptions {
  /** Max chunks being synthesized at the same time. */
  concurrencyLimit?: number;
  /** Min delay between starting two consecutive chunk requests. */
  batchDelayMs?: number;
  tag?: string;
  /** Pause before a failed chunk is retried in smaller pieces. */
  recoveryCooldownMs?: number;
}

/** A passage that could not be turned into audio and is missing from the stream. */
export interface FailedChunk {
  /** 1-based position of the chunk in the chapter. */
  index: number;
  text: string;
  reason: string;
  /**
   * Byte position in the streamed audio where this passage belongs (the audio
   * for it would be inserted there). Set once the stream has reached it.
   */
  offset?: number;
}

export interface RetryResult {
  buf: Buffer | null;
  reason: string;
}

/** Live progress of one conversion; read by GET /api/tts/status/:id. */
export interface TTSReport {
  id: string;
  total: number;
  /** Chunks finished so far (successfully or not). */
  settled: number;
  failed: FailedChunk[];
  state: "running" | "done" | "aborted" | "error";
}

export type ReportedStream = PassThrough & {
  report: TTSReport;
  /** Synthesize one missing passage again (whole, else both halves). */
  retryText: (text: string, index: number) => Promise<RetryResult>;
};

/** A passage missing from one chunk's audio; `at` is a byte offset inside that chunk. */
interface Gap {
  text: string;
  reason: string;
  at: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Split near the middle, preferring a clause/sentence break, else a space. */
const splitInHalf = (text: string): [string, string] | null => {
  if (text.length < 40) return null;
  const mid = text.length / 2;
  const pick = (re: RegExp): number => {
    let best = -1;
    for (const m of text.matchAll(re)) {
      const i = m.index as number;
      if (i < 10 || text.length - i < 10) continue;
      if (best < 0 || Math.abs(i - mid) < Math.abs(best - mid)) best = i;
    }
    return best;
  };
  const clause = pick(/(?<=[,;:.!?…])\s/g);
  const at = clause >= 0 ? clause : pick(/\s/g);
  if (at < 0) return null;
  return [text.slice(0, at).trim(), text.slice(at).trim()];
};

/**
 * Takes an array of text chunks plus a per-chunk "processor" and streams the
 * audio to a PassThrough IN ORDER as soon as each chunk is ready, while up to
 * `concurrencyLimit` chunks are synthesized at once.
 *
 * A chunk that fails is retried once more in two halves after a short
 * cooldown. Whatever still fails is skipped (the audio just continues) but
 * recorded in `stream.report.failed`, so the client can tell the user exactly
 * which passages are missing instead of silently dropping them.
 *
 * If the consumer goes away (stream destroyed) no further chunks are started.
 */
export const streamChunksInOrder = (
  chunks: string[],
  processChunk: ChunkProcessor,
  options: StreamChunksOptions = {}
): ReportedStream => {
  const {
    concurrencyLimit = 2,
    batchDelayMs = 100,
    tag = "TTS",
    recoveryCooldownMs = 3000,
  } = options;

  const out = new PassThrough() as ReportedStream;
  const report: TTSReport = {
    id: randomUUID(),
    total: chunks.length,
    settled: 0,
    failed: [],
    state: "running",
  };
  out.report = report;

  const results: (Buffer | null)[] = new Array(chunks.length);
  const gaps: Gap[][] = new Array(chunks.length);
  let nextToStream = 0;
  let totalBytes = 0;
  let okChunks = 0;
  let finished = false;
  let cancelled = false;

  out.on("close", () => {
    if (!finished) {
      cancelled = true;
      report.state = "aborted";
      log.info(`[${tag}] Consumer went away, stopping (${report.settled}/${chunks.length} chunks done)`);
    }
  });

  const logMissing = (index: number, text: string, reason: string) =>
    log.error(
      `[${tag}] Chunk ${index + 1}/${chunks.length} is MISSING from the audio (${reason}): ${text.slice(0, 80)}`
    );

  const flush = () => {
    if (cancelled || finished) return;
    while (nextToStream < chunks.length && results[nextToStream] !== undefined) {
      const i = nextToStream++;
      const buf = results[i];
      // Failures are recorded here, in stream order, so each one knows exactly
      // where in the audio it belongs.
      for (const g of gaps[i] ?? []) {
        report.failed.push({ index: i + 1, text: g.text, reason: g.reason, offset: totalBytes + g.at });
      }
      if (buf && buf.length > 0) {
        out.write(buf);
        totalBytes += buf.length;
        okChunks++;
      }
      // The audio now lives in the stream; don't keep a copy for the job's lifetime.
      results[i] = null;
      delete gaps[i];
    }
    if (nextToStream < chunks.length) return;

    finished = true;
    if (okChunks === 0) {
      report.state = "error";
      const why = report.failed[0]?.reason;
      out.emit(
        "error",
        new Error(`[${tag}] No chunks were successfully processed${why ? ` (${why})` : ""}`)
      );
      return;
    }
    report.state = "done";
    const missing = report.failed.map((f) => f.index).join(", ");
    log.info(
      `[${tag}] Completed: ${Math.round(totalBytes / 1024)}KB, ${okChunks}/${chunks.length} chunks` +
        (missing ? `, MISSING chunks: ${missing}` : "")
    );
    out.end();
  };

  const attempt = async (text: string, index: number): Promise<RetryResult> => {
    try {
      const buf = await processChunk(text, index, chunks.length);
      return buf && buf.length > 0
        ? { buf, reason: "" }
        : { buf: null, reason: "empty audio" };
    } catch (err) {
      return { buf: null, reason: err instanceof Error ? err.message : String(err) };
    }
  };

  const synthesize = async (index: number): Promise<{ buf: Buffer | null; gaps: Gap[] }> => {
    const text = chunks[index];
    let r = await attempt(text, index);
    if (r.buf) return { buf: r.buf, gaps: [] };
    if (cancelled) return { buf: null, gaps: [] };

    log.error(`[${tag}] Chunk ${index + 1} failed (${r.reason}), retrying in smaller pieces`);
    await sleep(recoveryCooldownMs);
    if (cancelled) return { buf: null, gaps: [] };

    const halves = splitInHalf(text);
    if (!halves) {
      r = await attempt(text, index);
      if (r.buf) return { buf: r.buf, gaps: [] };
      logMissing(index, text, r.reason);
      return { buf: null, gaps: [{ text, reason: r.reason, at: 0 }] };
    }

    const bufs: Buffer[] = [];
    const found: Gap[] = [];
    let pos = 0;
    for (const part of halves) {
      if (cancelled) return { buf: null, gaps: [] };
      const pr = await attempt(part, index);
      if (pr.buf) {
        bufs.push(pr.buf);
        pos += pr.buf.length;
        continue;
      }
      logMissing(index, part, pr.reason);
      const last = found[found.length - 1];
      if (last && last.at === pos) {
        last.text += " " + part;
        last.reason = pr.reason;
      } else {
        found.push({ text: part, reason: pr.reason, at: pos });
      }
    }
    return { buf: bufs.length ? Buffer.concat(bufs) : null, gaps: found };
  };

  // Used by "read the missing parts again": the passage must come back whole
  // (in one piece or as both halves) so it can be inserted at a single position.
  out.retryText = async (text, index) => {
    const r = await attempt(text, index);
    if (r.buf) return r;
    const halves = splitInHalf(text);
    if (!halves) return r;
    await sleep(recoveryCooldownMs);
    const bufs: Buffer[] = [];
    for (const part of halves) {
      const pr = await attempt(part, index);
      if (!pr.buf) return pr;
      bufs.push(pr.buf);
    }
    return { buf: Buffer.concat(bufs), reason: "" };
  };

  // Real worker pool: at most `concurrencyLimit` chunks in flight, and request
  // starts are spaced `batchDelayMs` apart.
  let nextToStart = 0;
  let nextStartAt = 0;
  const worker = async () => {
    while (!cancelled) {
      const i = nextToStart++;
      if (i >= chunks.length) return;

      const startAt = Math.max(Date.now(), nextStartAt);
      nextStartAt = startAt + batchDelayMs;
      if (startAt > Date.now()) await sleep(startAt - Date.now());
      if (cancelled) return;

      let res: { buf: Buffer | null; gaps: Gap[] };
      try {
        res = await synthesize(i);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        logMissing(i, chunks[i], reason);
        res = { buf: null, gaps: [{ text: chunks[i], reason, at: 0 }] };
      }
      results[i] = res.buf;
      gaps[i] = res.gaps;
      report.settled++;
      flush();
    }
  };

  if (chunks.length === 0) {
    process.nextTick(flush);
  } else {
    Promise.all(
      Array.from({ length: Math.min(concurrencyLimit, chunks.length) }, worker)
    ).catch((err) => {
      log.error(`[${tag}] Async processing error:`, err);
      if (!out.destroyed && !finished) {
        finished = true;
        report.state = "error";
        out.emit("error", err);
      }
    });
  }

  return out;
};

/**
 * Splits text into chunks no longer than maxLength, preferring to break on
 * sentence boundaries and falling back to word/character boundaries when a
 * single sentence or word is too long.
 */
export const splitTextIntoChunks = (
  text: string,
  maxLength: number
): string[] => {
  if (text.length <= maxLength) {
    return [text];
  }

  const chunks: string[] = [];
  const sentences = text.match(/[^.!?]+[.!?]*\s*/g) || [text];

  let currentChunk = "";

  for (const sentence of sentences) {
    const trimmedSentence = sentence.trim();
    if (!trimmedSentence) continue;

    if ((currentChunk + " " + trimmedSentence).length > maxLength) {
      if (currentChunk) {
        chunks.push(currentChunk.trim());
        currentChunk = "";
      }

      if (trimmedSentence.length > maxLength) {
        const words = trimmedSentence.split(/\s+/);
        let wordChunk = "";

        for (const word of words) {
          if ((wordChunk + " " + word).length <= maxLength) {
            wordChunk += (wordChunk ? " " : "") + word;
          } else {
            if (wordChunk) {
              chunks.push(wordChunk);
              wordChunk = word;
            } else if (word.length <= maxLength) {
              chunks.push(word);
            } else {
              for (let i = 0; i < word.length; i += maxLength) {
                chunks.push(word.substring(i, i + maxLength));
              }
            }
          }
        }

        if (wordChunk) {
          currentChunk = wordChunk;
        }
      } else {
        currentChunk = trimmedSentence;
      }
    } else {
      currentChunk += (currentChunk ? " " : "") + trimmedSentence;
    }
  }

  if (currentChunk.trim()) {
    chunks.push(currentChunk.trim());
  }

  return chunks.filter((chunk) => chunk.trim().length > 0);
};
