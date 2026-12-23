// Watches one conversion on the server (job id comes from the X-TTS-Job
// response header) and tells the user when passages could not be synthesized
// and were therefore skipped in the audio.
const POLL_MS = 2000;
const MAX_NETWORK_ERRORS = 5;
const MAX_LISTED = 5;
const SNIPPET = 90;

export class TtsMonitor {
  /**
   * @param {HTMLElement} container element that shows the warning
   * @param {object} hooks
   * @param {() => void} hooks.onRegenerate convert the whole chapter again
   * @param {() => boolean} hooks.isReady the audio has been fully received
   * @param {(items: {offset:number,index:number,bytes:Uint8Array}[]) => Promise<void>} hooks.applyAudio
   *        insert recovered audio into the audio that is playing
   */
  constructor(container, hooks) {
    this.container = container;
    this.hooks = hooks;
    this.jobId = null;
    this.timer = null;
    this.status = null;
    this.dismissedAt = 0; // number of failures the user already dismissed
  }

  watch(response) {
    this.clear();
    const id = response?.headers?.get("X-TTS-Job");
    if (!id) return;
    this.jobId = id;
    this.poll(id, 0);
  }

  clear() {
    clearTimeout(this.timer);
    this.timer = null;
    this.jobId = null;
    this.status = null;
    this.dismissedAt = 0;
    this.container.hidden = true;
    this.container.replaceChildren();
  }

  async poll(id, errors) {
    if (id !== this.jobId) return;
    let state = "running";
    try {
      const res = await fetch(`/api/tts/status/${encodeURIComponent(id)}`, {
        cache: "no-store",
      });
      if (res.status === 404) return; // job expired / server restarted
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const status = await res.json();
      if (id !== this.jobId) return;
      errors = 0;
      state = status.state;
      this.render(status);
    } catch {
      if (++errors >= MAX_NETWORK_ERRORS) return;
    }
    if (id === this.jobId && state === "running") {
      this.timer = setTimeout(() => this.poll(id, errors), POLL_MS);
    }
  }

  render(status, note = "") {
    this.status = status;
    const failed = status.failed ?? [];
    if (!failed.length || failed.length <= this.dismissedAt) {
      if (!failed.length) this.container.hidden = true;
      return;
    }

    const el = (tag, cls, text) => {
      const n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text !== undefined) n.textContent = text;
      return n;
    };

    const title = el(
      "div",
      "tts-warning-title",
      `⚠ ${failed.length} đoạn không đọc được nên đã bị bỏ qua` +
        (status.state === "running" ? " (đang xử lý tiếp…)" : "")
    );
    const canRetryMissing =
      status.state === "done" && failed.some((f) => typeof f.offset === "number");
    const hint = el(
      "div",
      "tts-warning-hint",
      note ||
        (canRetryMissing
          ? "Audio sẽ nhảy qua những đoạn này. Bấm “Đọc lại phần thiếu” để bổ sung ngay vào audio đang nghe."
          : "Audio sẽ nhảy qua những đoạn này.")
    );

    const list = el("ul", "tts-warning-list");
    for (const f of failed.slice(0, MAX_LISTED)) {
      const li = el("li");
      const text = f.text.length > SNIPPET ? f.text.slice(0, SNIPPET) + "…" : f.text;
      li.append(
        el("span", "", `Phần ${f.index}/${status.total}: “${text}” `),
        el("span", "tts-warning-reason", `(${f.reason})`)
      );
      list.append(li);
    }
    if (failed.length > MAX_LISTED) {
      list.append(el("li", "", `… và ${failed.length - MAX_LISTED} đoạn khác`));
    }

    const actions = el("div", "tts-warning-actions");
    if (canRetryMissing) {
      const fill = el("button", "", "Đọc lại phần thiếu");
      fill.type = "button";
      fill.addEventListener("click", () => this.retryMissing(fill));
      actions.append(fill);
    }
    const retry = el("button", "tts-warning-secondary", "Tạo lại chương");
    retry.type = "button";
    retry.addEventListener("click", () => this.hooks.onRegenerate?.());
    const close = el("button", "tts-warning-secondary", "Đóng");
    close.type = "button";
    close.addEventListener("click", () => {
      this.dismissedAt = failed.length;
      this.container.hidden = true;
    });
    actions.append(retry, close);

    this.container.replaceChildren(title, hint, list, actions);
    this.container.hidden = false;
  }

  async retryMissing(button) {
    const id = this.jobId;
    const status = this.status;
    if (!id || !status) return;

    if (!this.hooks.isReady()) {
      this.render(status, "Audio vẫn đang tải xuống, hãy thử lại sau ít giây.");
      return;
    }

    for (const b of this.container.querySelectorAll("button")) b.disabled = true;
    button.textContent = "Đang đọc lại…";

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120000);
    try {
      const res = await fetch(`/api/tts/retry/${encodeURIComponent(id)}`, {
        method: "POST",
        signal: controller.signal,
      });
      if (id !== this.jobId) return;
      if (!res.ok) {
        const msg = (await res.json().catch(() => ({}))).message;
        this.render(status, `Không đọc lại được: ${msg || "HTTP " + res.status}`);
        return;
      }
      const data = await res.json();
      if (id !== this.jobId) return;

      const items = (data.results ?? []).map((r) => ({
        offset: r.offset,
        index: r.index,
        bytes: Uint8Array.from(atob(r.audio), (c) => c.charCodeAt(0)),
      }));
      if (items.length) await this.hooks.applyAudio(items);
      if (id !== this.jobId) return;

      const remaining = data.failed ?? [];
      if (!remaining.length) {
        this.showDone(`✓ Đã bổ sung ${items.length} đoạn còn thiếu vào audio.`);
      } else {
        this.render(
          { ...status, failed: remaining, state: "done" },
          `Đã bổ sung ${items.length} đoạn, còn ${remaining.length} đoạn vẫn chưa đọc được.`
        );
      }
    } catch (err) {
      if (id !== this.jobId) return;
      this.render(
        status,
        err.name === "AbortError"
          ? "Quá thời gian chờ, hãy thử lại."
          : "Lỗi mạng khi đọc lại, hãy thử lại."
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  showDone(text) {
    const box = document.createElement("div");
    box.className = "tts-warning-title";
    box.textContent = text;
    this.container.replaceChildren(box);
    this.container.hidden = false;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.container.hidden = true;
    }, 6000);
  }
}
