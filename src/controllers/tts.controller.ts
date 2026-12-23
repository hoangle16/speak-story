import { Request, Response } from "express";
import * as ttsService from "../services/tts.service";
import * as storyService from "../services/story.service";
import { MAX_RETRIES_PER_JOB, getJob, registerJob } from "../services/tts-jobs";
import { log } from "../utils/log";
import { Chapter } from "../interfaces/scraper.interface";

// The audio headers (Content-Type: audio/mp3, Transfer-Encoding: chunked) are
// set before synthesis starts. If we then have to answer with a JSON error
// those must go, otherwise strict HTTP clients reject the response.
const sendJsonError = (res: Response, status: number, body: object): void => {
  res.removeHeader("Transfer-Encoding");
  res.removeHeader("Content-Type");
  res.status(status).json(body);
};

export const getVoices = async (req: Request, res: Response): Promise<void> => {
  try {
    const voices = await ttsService.getVoices();
    const vietnameseVoices = voices.filter((voice) =>
      voice.Locale.startsWith("vi-")
    );
    res.json(vietnameseVoices);
  } catch (err) {
    log.error("Error fetching voices", err);
    res.status(500).json({ 
      message: "Error fetching voices",
      error: err instanceof Error ? err.message : "Unknown error"
    });
  }
};

export const convertTextToSpeech = async (
  req: Request,
  res: Response
): Promise<void> => {
  const {
    chapterUrl,
    textContent,
    voiceShortName,
    provider,
  }: {
    chapterUrl?: string;
    textContent?: string;
    voiceShortName?: string;
    provider?: "google" | "edge";
  } = req.body;

  try {
    let content: string;
    let currentChapter: Chapter | null = null;
    let nextChapter: Chapter | null = null;
    let prevChapter: Chapter | null = null;

    // Handle both link mode and text mode
    if (textContent) {
      // Text mode: use text directly
      log.info(`[${new Date().toLocaleTimeString()}] Starting TTS for direct text input`);
      content = textContent.trim();
    } else if (chapterUrl) {
      // Link mode: crawl content from URL
      log.info(`[${new Date().toLocaleTimeString()}] Starting TTS for chapter: ${chapterUrl}`);
      const storyContent = await storyService.getStoryContent(chapterUrl);
      content = storyContent.content;
      currentChapter = storyContent.currentChapter;
      nextChapter = storyContent.nextChapter;
      prevChapter = storyContent.prevChapter;
    } else {
      res.status(400).json({ message: "Either chapterUrl or textContent must be provided" });
      return;
    }

    if (!content || content.trim().length === 0) {
      res.status(400).json({ message: "No content found to convert to speech" });
      return;
    }

    // set response headers immediately when starting
    res.setHeader("Content-Type", "audio/mp3");
    res.setHeader("Transfer-Encoding", "chunked");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    // Only set chapter headers if we have chapter data (link mode)
    if (currentChapter || nextChapter || prevChapter) {
      const encodedChapters = {
        current: currentChapter
          ? encodeURIComponent(JSON.stringify(currentChapter))
          : "",
        next: nextChapter ? encodeURIComponent(JSON.stringify(nextChapter)) : "",
        prev: prevChapter ? encodeURIComponent(JSON.stringify(prevChapter)) : "",
      };

      res.setHeader("X-Current-Chapter", encodedChapters.current);
      res.setHeader("X-Next-Chapter", encodedChapters.next);
      res.setHeader("X-Prev-Chapter", encodedChapters.prev);
    }

    log.dev(
      `[${new Date().toLocaleTimeString()}] Content length: ${content.length} chars, Preview: ${content.substring(0, 100)}...`
    );

    // generate TTS stream with GTTS - start streaming immediately
    const audioStream = await ttsService.getTTSStream({
      text: content,
      voiceShortName,
      provider,
    });

    // Let the client look up afterwards which passages (if any) were skipped.
    registerJob(audioStream);
    res.setHeader("X-TTS-Job", audioStream.report.id);

    let streamEnded = false;
    let streamError = false;
    let bytesStreamed = 0;
    let firstChunkSent = false;

    // setup error handling and cleanup
    let timeout: NodeJS.Timeout | undefined;
    
    const cleanup = () => {
      if (timeout) {
        clearTimeout(timeout);
        timeout = undefined;
      }
      if (!audioStream.destroyed) {
        audioStream.destroy();
      }
    };

    // handle client disconnect
    req.on('close', () => {
      log.info(`[${new Date().toLocaleTimeString()}] Client disconnected`);
      streamError = true;
      cleanup();
    });

    req.on('aborted', () => {
      log.info(`[${new Date().toLocaleTimeString()}] Request aborted`);
      streamError = true;
      cleanup();
    });

    audioStream.on("data", (chunk) => {
      if (!streamError && !res.destroyed) {
        try {
          if (!firstChunkSent) {
            log.dev(`[${new Date().toLocaleTimeString()}] Sending first chunk to client (${chunk.length} bytes)`);
            firstChunkSent = true;
          }
          
          const writeSuccess = res.write(chunk);
          bytesStreamed += chunk.length;
          
          // log progress every 50KB instead of 100KB for better responsiveness
          if (bytesStreamed % (50 * 1024) < chunk.length) {
            log.dev(`[${new Date().toLocaleTimeString()}] Streamed: ${Math.round(bytesStreamed / 1024)}KB`);
          }

          // if buffer is full, pause stream
          if (!writeSuccess) {
            audioStream.pause();
            res.once('drain', () => {
              if (!streamError && !audioStream.destroyed) {
                audioStream.resume();
              }
            });
          }
          
        } catch (writeError) {
          log.error("Error writing to response:", writeError);
          streamError = true;
          cleanup();
        }
      }
    });

    audioStream.on("end", () => {
      if (!streamEnded && !streamError) {
        streamEnded = true;
        log.info(`[${new Date().toLocaleTimeString()}] Streaming completed successfully. Total: ${Math.round(bytesStreamed / 1024)}KB`);
        
        try {
          res.end();
        } catch (endError) {
          log.error("Error ending response:", endError);
        }
        cleanup();
      }
    });

    audioStream.on("error", (err) => {
      streamError = true;
      log.error("Error streaming audio:", err);
      
      try {
        if (!res.headersSent) {
          sendJsonError(res, 500, { 
            message: "Error streaming audio",
            error: err instanceof Error ? err.message : "Unknown streaming error"
          });
        } else if (!res.destroyed) {
          res.end();
        }
      } catch (responseError) {
        log.error("Error handling stream error:", responseError);
      }
      
      cleanup();
    });

    // timeout fallback - increase to 8 minutes for long content
    timeout = setTimeout(() => {
      if (!streamEnded && !streamError) {
        log.error("Stream timeout after 8 minutes");
        streamError = true;
        
        try {
          if (!res.headersSent) {
            sendJsonError(res, 408, { message: "Stream timeout" });
          } else if (!res.destroyed) {
            res.end();
          }
        } catch (timeoutError) {
          log.error("Error handling timeout:", timeoutError);
        }
        
        cleanup();
      }
    }, 8 * 60 * 1000);

    // clear timeout when stream ends
    audioStream.on('end', cleanup);
    audioStream.on('error', cleanup);

  } catch (err) {
    log.error("Error converting text to speech:", err);
    
    const errorMessage = err instanceof Error ? err.message : "Error converting text to speech";
    
    try {
      if (!res.headersSent) {
        sendJsonError(res, 500, { 
          message: errorMessage,
          timestamp: new Date().toISOString(),
          chapterUrl: chapterUrl || undefined,
          textContent: textContent ? "***" : undefined,
          service: 'GTTS'
        });
      }
    } catch (responseError) {
      log.error("Error sending error response:", responseError);
    }
  }
};
export const getTTSStatus = (req: Request, res: Response): void => {
  const job = getJob(req.params.id);
  if (!job) {
    res.status(404).json({ message: "Unknown or expired job" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.json(job.report);
};

const RETRY_CONCURRENCY = 2;
const RETRY_DEADLINE_MS = 75_000; // keep the request under typical proxy timeouts

/**
 * Re-synthesizes only the passages that were skipped. Returns the new audio
 * (base64) with the byte offset where each piece must be inserted into the
 * audio the client already has; passages that still fail stay in `failed`.
 */
export const retryFailedChunks = async (
  req: Request,
  res: Response
): Promise<void> => {
  const job = getJob(req.params.id);
  if (!job) {
    res.status(404).json({ message: "Unknown or expired job" });
    return;
  }
  if (job.report.state !== "done") {
    res.status(409).json({ message: "Conversion is not finished yet" });
    return;
  }
  if (job.retrying) {
    res.status(409).json({ message: "A retry is already running" });
    return;
  }
  if (job.retries >= MAX_RETRIES_PER_JOB) {
    res.status(429).json({ message: "Too many retries for this chapter" });
    return;
  }

  job.retrying = true;
  job.retries++;
  try {
    const targets = job.report.failed.filter((f) => typeof f.offset === "number");
    const results: { index: number; offset: number; audio: string }[] = [];
    const recovered = new Set<(typeof targets)[number]>();
    const deadline = Date.now() + RETRY_DEADLINE_MS;

    let next = 0;
    const worker = async () => {
      while (next < targets.length && Date.now() < deadline) {
        const f = targets[next++];
        const r = await job.retryText(f.text, f.index - 1);
        if (r.buf) {
          recovered.add(f);
          results.push({
            index: f.index,
            offset: f.offset as number,
            audio: r.buf.toString("base64"),
          });
        } else {
          f.reason = r.reason;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(RETRY_CONCURRENCY, targets.length) }, worker)
    );

    job.report.failed = job.report.failed.filter((f) => !recovered.has(f));
    log.info(
      `[TTS] Retry of job ${job.report.id}: recovered ${results.length}/${targets.length}`
    );
    res.json({
      results: results.sort((a, b) => a.offset - b.offset || a.index - b.index),
      failed: job.report.failed,
      state: job.report.state,
    });
  } catch (err) {
    log.error("Error retrying failed chunks:", err);
    res.status(500).json({ message: "Retry failed" });
  } finally {
    job.retrying = false;
  }
};
