import axios from "axios";
import { Readable } from "stream";
import { TTSOptions, Voice } from "../../interfaces/tts.interface";
import { log } from "../../utils/log";
import { streamChunksInOrder, ReportedStream } from "./stream-utils";
import { splitForGoogle } from "./google-splitter";

// NOTE: Google Translate's "translate_tts" endpoint is an unofficial, reverse
// engineered API (not the real Google Cloud TTS). It only exposes a single,
// generic voice per language — there is no actual male/female distinction.
// The previous version of this provider exposed two fake voices
// ("vi-VN-GTTS-Female" / "vi-VN-GTTS-Male") that both produced the exact same
// audio under the hood, which was misleading. We now expose just the one
// real voice that exists.
const GOOGLE_VI_VOICE: Voice = {
  ShortName: "vi-VN-GTTS-Standard",
  Gender: "Neutral",
  Locale: "vi-VN",
  FriendlyName: "Google Translate TTS - Tiếng Việt",
  Status: "GA",
  Provider: "google",
};

export const getVoices = async (): Promise<Voice[]> => {
  return [GOOGLE_VI_VOICE];
};

const buildGoogleTTSUrl = (text: string): string => {
  const baseUrl = "https://translate.google.com/translate_tts";

  // Ensure text is properly encoded and not too long
  const cleanText = text.trim().substring(0, 200);

  const params = new URLSearchParams({
    ie: "UTF-8",
    q: cleanText,
    tl: "vi",
    client: "tw-ob",
    textlen: cleanText.length.toString(),
  });

  return `${baseUrl}?${params.toString()}`;
};

const delay = (ms: number): Promise<void> => {
  return new Promise((resolve) => setTimeout(resolve, ms));
};

const processChunkWithRetry = async (
  chunk: string,
  chunkIndex: number,
  totalChunks: number,
  maxRetries: number = 4
): Promise<Buffer> => {
  const url = buildGoogleTTSUrl(chunk);
  let lastReason = "unknown error";
  let waitMs = 0;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (attempt > 1) {
      log.dev(`[GTTS] Chunk ${chunkIndex + 1}: waiting ${waitMs}ms before attempt ${attempt}`);
      await delay(waitMs);
    }

    try {
      log.dev(
        `[GTTS] Processing chunk ${chunkIndex + 1}/${totalChunks} (attempt ${attempt})`
      );

      const response = await axios.get(url, {
        responseType: "arraybuffer",
        timeout: 15000 + attempt * 5000,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          Accept: "audio/mpeg, audio/*, */*",
          "Accept-Language": "vi-VN,vi;q=0.9,en;q=0.8",
          "Accept-Encoding": "gzip, deflate, br",
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
          Referer: "https://translate.google.com/",
        },
        validateStatus: (status) => status === 200,
      });

      if (response.data && response.data.byteLength > 0) {
        return Buffer.from(response.data);
      }
      lastReason = "Google trả về audio rỗng";
      waitMs = 1000 * attempt;
    } catch (error) {
      const isAxiosError = axios.isAxiosError(error);
      const status = isAxiosError ? error.response?.status : undefined;
      lastReason = isAxiosError
        ? status
          ? `Google trả về HTTP ${status}`
          : `lỗi mạng (${error.code ?? error.message})`
        : String(error);

      log.error(
        `[GTTS] Chunk ${chunkIndex + 1} attempt ${attempt}/${maxRetries} failed: ${lastReason}`
      );

      if (status === 400) {
        // Retrying the same text can't help; the caller retries in smaller pieces.
        throw new Error("Google từ chối đoạn text này (HTTP 400)");
      }

      // Exponential backoff with jitter; rate limiting (429/503) waits longer.
      waitMs = Math.min(1000 * 2 ** (attempt - 1), 8000) + Math.random() * 300;
      if (status === 429 || status === 503) {
        const retryAfter = Number(
          isAxiosError ? error.response?.headers?.["retry-after"] : NaN
        );
        waitMs = Math.max(
          waitMs,
          Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 15000)
            : 3000 * attempt
        );
      }
    }
  }

  throw new Error(`${lastReason} (sau ${maxRetries} lần thử)`);
};

export const getTTSStream = async ({ text }: TTSOptions): Promise<ReportedStream> => {
  log.info(`[GTTS] Starting TTS streaming for ${text.length} chars`);

  // Google's endpoint has a hard ~200 char limit per request. Split the raw
  // text: newlines are paragraph boundaries and must still be present here.
  const chunks = splitForGoogle(text);
  if (chunks.length === 0) {
    throw new Error("Text is empty or invalid");
  }

  log.info(`[GTTS] Split into ${chunks.length} chunks`);

  return streamChunksInOrder(chunks, processChunkWithRetry, {
    concurrencyLimit: 2,
    batchDelayMs: 100,
    tag: "GTTS",
  });
};
