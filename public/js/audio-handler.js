import { insertAt, insertedBefore } from "./splice.js";

// Duration of a standalone mp3 blob, or NaN if the browser can't tell.
const probeDuration = (bytes) =>
  new Promise((resolve) => {
    const audio = new Audio();
    const url = URL.createObjectURL(new Blob([bytes], { type: "audio/mp3" }));
    let timer;
    const done = (d) => {
      clearTimeout(timer);
      audio.removeAttribute("src");
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(d) ? d : NaN);
    };
    timer = setTimeout(() => done(NaN), 3000);
    audio.preload = "metadata";
    audio.onloadedmetadata = () => done(audio.duration);
    audio.onerror = () => done(NaN);
    audio.src = url;
  });

export class AudioHandler {
  constructor(audioPlayer, minBufferSize = 64 * 1024) {
    this.audioPlayer = audioPlayer;
    this.audioChunks = [];
    this.totalBytesReceived = 0;
    this.lastUpdate = 0;
    this.currentBlobUrl = null;
    this.MINIMUM_BUFFER_SIZE = minBufferSize;
    this.playbackStarted = false;
    this.isCleaningUp = false;
    this.currentController = null;
    this.isAudioLoaded = false;
    this.TIME_GAP = 5;
    // Recovered audio that was inserted after the fact (see insertAudio)
    this.inserted = [];
    this.insertedBytes = 0;
  }

  async reset() {
    // Abort any ongoing stream
    if (this.currentController) {
      this.currentController.abort();
      this.currentController = null;
    }

    this.isCleaningUp = true;

    const currentPlaybackRate = this.audioPlayer.playbackRate; // Save current playback rate

    this.audioPlayer.pause();
    this.audioPlayer.src = "";
    this.audioPlayer.removeAttribute("src");
    this.audioPlayer.load();
    this.audioPlayer.playbackRate = currentPlaybackRate; // Restore playback rate

    this.audioChunks = [];
    this.totalBytesReceived = 0;
    this.lastUpdate = 0;
    this.playbackStarted = false;
    this.isAudioLoaded = false;
    this.inserted = [];
    this.insertedBytes = 0;

    if (this.currentBlobUrl) {
      URL.revokeObjectURL(this.currentBlobUrl);
      this.currentBlobUrl = null;
    }

    // Wait a small amount of time to ensure cleanup is complete
    await new Promise((resolve) => setTimeout(resolve, 100));

    this.isCleaningUp = false;
  }

  updateSource(isAudioLoaded = false, forcedTime) {
    if (this.isCleaningUp) return;

    const oldUrl = this.currentBlobUrl;

    if (this.audioChunks.length > 0) {
      const updatedBlob = new Blob(this.audioChunks, { type: "audio/mp3" });
      this.currentBlobUrl = URL.createObjectURL(updatedBlob);

      const currentTime = forcedTime ?? this.audioPlayer.currentTime;
      const wasPlaying = !this.audioPlayer.paused;
      const currentPlaybackRate = this.audioPlayer.playbackRate; // Store current playback rate

      this.audioPlayer.src = this.currentBlobUrl;
      this.audioPlayer.load(); // Force reload;
      this.audioPlayer.currentTime = currentTime;
      this.audioPlayer.playbackRate = currentPlaybackRate; // Reapply playback rate

      if (wasPlaying && !this.isCleaningUp) {
        this.audioPlayer.play().catch((err) => {
          console.error("Error resuming playback: " + err);
        });
      }
    }

    if (isAudioLoaded) {
      this.isAudioLoaded = true;
    }

    if (oldUrl) {
      URL.revokeObjectURL(oldUrl);
    }
  }

  addChunk(chunk) {
    if (this.isCleaningUp) return false;

    this.audioChunks.push(chunk);
    this.totalBytesReceived += chunk.length || 0;

    if (
      !this.playbackStarted &&
      this.totalBytesReceived >= this.MINIMUM_BUFFER_SIZE
    ) {
      this.updateSource();
      if (!this.isCleaningUp) {
        this.audioPlayer.play().catch((err) => {
          console.error("Error resuming playback: " + err);
        });
      }
      this.playbackStarted = true;
      this.lastUpdate = this.totalBytesReceived;
      return true;
    } else if (
      this.playbackStarted &&
      this.audioPlayer.duration - this.audioPlayer.currentTime <
        this.TIME_GAP &&
      !this.isCleaningUp
    ) {
      this.updateSource();
      this.lastUpdate = this.totalBytesReceived;
    }
    return false;
  }

  /**
   * Puts audio for passages that were missing back into the right place.
   * `items` = [{ offset, index, bytes }] where `offset` is a byte position in
   * the ORIGINAL stream. Keeps the listener at the same point of the story: if
   * a piece lands before the playhead, the playhead moves by that piece's length.
   */
  async insertAudio(items) {
    if (!items.length || this.isCleaningUp) return;
    const ordered = [...items].sort(
      (a, b) => a.offset - b.offset || a.index - b.index
    );

    const player = this.audioPlayer;
    const wasLoaded = this.isAudioLoaded;
    const totalBytes = this.totalBytesReceived + this.insertedBytes;
    const secPerByte =
      Number.isFinite(player.duration) && totalBytes > 0
        ? player.duration / totalBytes
        : NaN;

    // How far the playhead has to move (timeline before this batch).
    const prior = this.inserted.slice();
    let shift = 0;
    for (const it of ordered) {
      const posNow = it.offset + insertedBefore(prior, it.offset, it.index);
      const startsBeforePlayhead =
        Number.isFinite(secPerByte) && posNow * secPerByte <= player.currentTime;
      if (startsBeforePlayhead) {
        const d = await probeDuration(it.bytes);
        shift += Number.isFinite(d) ? d : it.bytes.length * secPerByte;
      }
    }
    if (this.isCleaningUp) return;
    const targetTime = player.currentTime + shift;

    for (const it of ordered) {
      const pos = it.offset + insertedBefore(this.inserted, it.offset, it.index);
      this.audioChunks = insertAt(this.audioChunks, pos, it.bytes);
      this.inserted.push({ offset: it.offset, index: it.index, len: it.bytes.length });
      this.insertedBytes += it.bytes.length;
    }
    this.updateSource(wasLoaded, targetTime);
  }

  createNewController() {
    this.currentController = new AbortController();
    return this.currentController.signal;
  }

  async cleanup() {
    if (this.currentController) {
      this.currentController.abort();
      this.currentController = null;
    }
    await this.reset();
    this.audioPlayer = null;
  }
}
