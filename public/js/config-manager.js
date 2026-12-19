import { ThemeManager } from "./theme-manager.js";

// Config values can originate from third-party pages (auto-detect), so never
// put them into innerHTML unescaped.
const esc = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );

const isAuto = (c) => !!c.autoDetected;
const hasPendingAliases = (c) => (c.autoAliases || []).length > 0;
// Needs an admin look: auto-detected and not confirmed yet, or has aliases the
// system added on its own.
const needsReview = (c) => (isAuto(c) && !c.verified) || hasPendingAliases(c);

class ConfigManager {
  constructor() {
    this.configs = {};
    this.isEditing = false;
    this.currentKey = null;
    this.filter = "all";
    this.testKey = null;
    this.testPassed = false;
    this.init();
  }

  init() {
    this.bindEvents();
    this.loadConfigs();
    this.setupMethodToggle();
  }

  setupMethodToggle() {
    const methodSelectors = document.getElementById("methodSelectors");
    const methodChapterNumber = document.getElementById("methodChapterNumber");
    const selectorsSection = document.getElementById("selectorsSection");
    const chapterNumberSection = document.getElementById(
      "chapterNumberSection"
    );

    const toggleSections = () => {
      if (methodSelectors.checked) {
        selectorsSection.classList.remove("hidden");
        chapterNumberSection.classList.add("hidden");
      } else {
        selectorsSection.classList.add("hidden");
        chapterNumberSection.classList.remove("hidden");
      }
    };

    methodSelectors.addEventListener("change", toggleSections);
    methodChapterNumber.addEventListener("change", toggleSections);
  }

  getAuthHeaders() {
    const accessToken = localStorage.getItem("accessToken");
    return {
      "Content-Type": "application/json",
      Authorization: "Bearer " + accessToken,
    };
  }

  bindEvents() {
    // Add config button
    document.getElementById("addConfigBtn").addEventListener("click", () => {
      this.showForm();
    });

    // Cancel button
    document.getElementById("cancelBtn").addEventListener("click", () => {
      this.closeForm();
    });

    document.getElementById("statusFilter").addEventListener("change", (e) => {
      this.filter = e.target.value;
      this.renderTable();
    });

    // Test / verify modal
    document
      .getElementById("testRunBtn")
      .addEventListener("click", () => this.runTest());
    document
      .getElementById("testCloseBtn")
      .addEventListener("click", () => this.closeTest());
    document
      .getElementById("testVerifyBtn")
      .addEventListener("click", () => this.setVerified(this.testKey, true, true));

    // Form submit
    document.getElementById("configForm").addEventListener("submit", (e) => {
      e.preventDefault();
      this.handleSubmit();
    });
  }

  async loadConfigs() {
    try {
      const response = await fetch("/api/selectors/configs", {
        method: "GET",
        headers: this.getAuthHeaders(),
      });

      if (!response.ok) {
        if (response.status === 401) {
          const success = await this.handleTokenRefresh();
          if (success) {
            return this.loadConfigs();
          }
          return;
        }
        throw new Error("Failed to load configs");
      }

      this.configs = await response.json();
      this.renderTable();
    } catch (error) {
      console.error("Error loading configs:", error);
      alert("Failed to load configurations");
    }
  }

  // fetch with auth header; refreshes the token once on 401.
  async authFetch(url, options = {}) {
    const doFetch = () =>
      fetch(url, { ...options, headers: this.getAuthHeaders() });
    let response = await doFetch();
    if (response.status === 401 && (await this.handleTokenRefresh())) {
      response = await doFetch();
    }
    return response;
  }

  matchesFilter(config) {
    switch (this.filter) {
      case "review":
        return needsReview(config);
      case "verified":
        return isAuto(config) && !!config.verified;
      case "manual":
        return !isAuto(config);
      default:
        return true;
    }
  }

  updateFilterLabels() {
    const all = Object.values(this.configs);
    const counts = {
      all: all.length,
      review: all.filter(needsReview).length,
      verified: all.filter((c) => isAuto(c) && c.verified).length,
      manual: all.filter((c) => !isAuto(c)).length,
    };
    const labels = {
      all: "Tất cả",
      review: "Cần xem lại",
      verified: "Auto đã xác nhận",
      manual: "Thủ công",
    };
    document.querySelectorAll("#statusFilter option").forEach((opt) => {
      opt.textContent = `${labels[opt.value]} (${counts[opt.value]})`;
    });
  }

  statusBadge(config) {
    if (!isAuto(config)) {
      return '<span class="badge badge-manual" title="Selector do bạn nhập tay">Thủ công</span>';
    }
    const when = config.detectedAt
      ? new Date(config.detectedAt).toLocaleString()
      : "";
    return config.verified
      ? `<span class="badge badge-ok" title="Đã xác nhận ${esc(
          config.verifiedAt ? new Date(config.verifiedAt).toLocaleString() : ""
        )}">Auto · đã xác nhận</span>`
      : `<span class="badge badge-pending" title="Tự phát hiện ${esc(
          when
        )}. Hãy Test rồi Xác nhận.">Auto · chờ xác nhận</span>`;
  }

  aliasesHtml(config) {
    const auto = new Set(config.autoAliases || []);
    const list = config.aliases || [];
    if (!list.length) return "-";
    return list
      .map(
        (a) =>
          esc(a) +
          (auto.has(a)
            ? '<span class="badge badge-pending badge-sm" title="Hệ thống tự thêm, chưa xác nhận">auto</span>'
            : "")
      )
      .join(", ");
  }

  renderTable() {
    const tbody = document.getElementById("configTableBody");
    tbody.innerHTML = "";
    this.updateFilterLabels();

    Object.entries(this.configs)
      .filter(([, config]) => this.matchesFilter(config))
      // things that need attention first
      .sort(
        ([ka, a], [kb, b]) =>
          Number(needsReview(b)) - Number(needsReview(a)) || ka.localeCompare(kb)
      )
      .forEach(([key, config]) => {
        const row = document.createElement("tr");
        row.className = "hover:bg-gray-50 dark:hover:bg-gray-700";
        const review = needsReview(config);
        row.innerHTML = `
                  <td class="px-6 py-4 whitespace-nowrap text-gray-900 dark:text-white">${esc(key)}</td>
                  <td class="px-6 py-4 whitespace-nowrap text-gray-900 dark:text-white">${esc(config.domain)}</td>
                  <td class="px-6 py-4 whitespace-nowrap">${this.statusBadge(config)}</td>
                  <td class="px-6 py-4 text-gray-500 dark:text-gray-400 text-sm">${this.aliasesHtml(config)}</td>
                  <td class="px-6 py-4 whitespace-nowrap">
                      <button class="btn-test mr-3 test-btn">Test</button>
                      ${
                        review
                          ? '<button class="btn-verify mr-3 verify-btn">Xác nhận</button>'
                          : isAuto(config)
                            ? '<button class="text-gray-500 hover:text-gray-700 mr-3 unverify-btn">Bỏ xác nhận</button>'
                            : ""
                      }
                      <button class="text-blue-600 hover:text-blue-800 mr-3 edit-btn">Edit</button>
                      <button class="text-red-600 hover:text-red-800 delete-btn">Delete</button>
                  </td>
              `;

        row.querySelector(".test-btn").addEventListener("click", () => this.openTest(key));
        row.querySelector(".verify-btn")?.addEventListener("click", () => this.setVerified(key, true));
        row.querySelector(".unverify-btn")?.addEventListener("click", () => this.setVerified(key, false));
        row.querySelector(".edit-btn").addEventListener("click", () => this.editConfig(key));
        row.querySelector(".delete-btn").addEventListener("click", () => this.deleteConfig(key));

        tbody.appendChild(row);
      });

    if (!tbody.children.length) {
      tbody.innerHTML =
        '<tr><td colspan="5" class="px-6 py-6 text-center text-gray-500 dark:text-gray-400">Không có config nào.</td></tr>';
    }
  }

  // ---- verify / test ----

  async setVerified(key, verified, fromModal = false) {
    try {
      const response = await this.authFetch(
        `/api/selectors/configs/${encodeURIComponent(key)}/verify`,
        { method: "POST", body: JSON.stringify({ verified }) }
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      await this.loadConfigs();
      if (fromModal) this.closeTest();
    } catch (error) {
      console.error("Error updating verification:", error);
      alert("Không cập nhật được trạng thái xác nhận");
    }
  }

  openTest(key) {
    const config = this.configs[key];
    this.testKey = key;
    this.testPassed = false;
    document.getElementById("testTitle").textContent = `Test selector: ${key}`;
    document.getElementById("testMeta").textContent = isAuto(config)
      ? `Auto-detect từ ${config.detectedFrom || config.domain}`
      : "Config nhập tay";
    document.getElementById("testUrl").value = config.detectedFrom || "";
    document.getElementById("testResult").innerHTML = "";
    this.updateVerifyButton();
    const modal = document.getElementById("testModal");
    modal.classList.remove("hidden");
    modal.classList.add("flex");
  }

  closeTest() {
    const modal = document.getElementById("testModal");
    modal.classList.add("hidden");
    modal.classList.remove("flex");
    this.testKey = null;
  }

  updateVerifyButton() {
    const config = this.configs[this.testKey];
    const btn = document.getElementById("testVerifyBtn");
    // only offer confirmation when it means something, and after a clean run
    const show = config && needsReview(config) && this.testPassed;
    btn.classList.toggle("hidden", !show);
  }

  async runTest() {
    const url = document.getElementById("testUrl").value.trim();
    const out = document.getElementById("testResult");
    const btn = document.getElementById("testRunBtn");
    this.testPassed = false;
    this.updateVerifyButton();
    if (!url) {
      out.textContent = "Nhập link chương để chạy thử.";
      return;
    }
    btn.disabled = true;
    out.textContent = "Đang scrape...";
    try {
      const response = await this.authFetch(
        `/api/selectors/configs/${encodeURIComponent(this.testKey)}/test`,
        { method: "POST", body: JSON.stringify({ url }) }
      );
      const data = await response.json().catch(() => ({}));
      out.innerHTML = "";
      const add = (label, text, cls = "") => {
        const wrap = document.createElement("div");
        const l = document.createElement("div");
        l.className = "font-medium";
        l.textContent = label;
        const v = document.createElement("div");
        v.className = "test-box " + cls;
        v.textContent = text;
        wrap.append(l, v);
        out.appendChild(wrap);
      };
      if (!response.ok || !data.ok) {
        add("Lỗi", data.error || `HTTP ${response.status}`);
        return;
      }
      const link = (c) => (c?.url ? c.url : "(không có)");
      add("Tiêu đề", data.title || "(trống)");
      add("Độ dài nội dung", `${data.contentLength} ký tự (cách lấy chương sau/trước: ${data.method === "chapterNumber" ? "theo số chương" : "theo selector"})`);
      add("Đầu nội dung", data.head);
      add("Cuối nội dung (kiểm tra có dính comment/quảng cáo không)", data.tail);
      add("Chương sau", link(data.nextChapter));
      add("Chương trước", link(data.prevChapter));
      this.testPassed = data.contentLength >= 200;
      if (!this.testPassed) add("Cảnh báo", "Nội dung quá ngắn, selector có thể sai.");
      this.updateVerifyButton();
    } catch (error) {
      out.textContent = "Lỗi: " + error.message;
    } finally {
      btn.disabled = false;
    }
  }

  showForm() {
    document.getElementById("formModal").classList.remove("hidden");
    document.getElementById("formModal").classList.add("flex");
    document.getElementById("modalTitle").textContent = this.isEditing
      ? "Edit Configuration"
      : "Add New Configuration";
    document.getElementById("formKey").disabled = this.isEditing;
  }

  closeForm() {
    document.getElementById("formModal").classList.add("hidden");
    document.getElementById("formModal").classList.remove("flex");
    document.getElementById("configForm").reset();
    this.isEditing = false;
    this.currentKey = null;
  }

  fillForm(config) {
    document.getElementById("formKey").value = this.currentKey;
    document.getElementById("formDomain").value = config.domain;
    document.getElementById("formAliases").value = (
      config.aliases || []
    ).join(", ");
    document.getElementById("formContent").value = config.selectors.content;
    document.getElementById("formTitle").value = config.selectors.title;
    document.getElementById("formNextCheerio").value =
      config.selectors.nextChapter?.cheerio || "";
    document.getElementById("formNextPuppeteer").value =
      config.selectors.nextChapter?.puppeteer || "";
    document.getElementById("formPrevCheerio").value =
      config.selectors.prevChapter?.cheerio || "";
    document.getElementById("formPrevPuppeteer").value =
      config.selectors.prevChapter?.puppeteer || "";

    // Handle method toggle
    if (config.chapterNumber) {
      document.getElementById("methodChapterNumber").click();
      document.getElementById("formChapterRegex").value =
        config.chapterNumber.pattern.regex;
      document.getElementById("formChapterGroup").value =
        config.chapterNumber.pattern.groupIndex;
    } else {
      document.getElementById("methodSelectors").click();
    }
  }

  getFormData() {
    const useChapterNumber = document.getElementById(
      "methodChapterNumber"
    ).checked;

    const formData = {
      key: document.getElementById("formKey").value.trim(),
      domain: document.getElementById("formDomain").value.trim(),
      aliases: document
        .getElementById("formAliases")
        .value.split(",")
        .map((alias) => alias.trim().toLowerCase())
        .filter((alias) => alias.length > 0),
      selectors: {
        content: document.getElementById("formContent").value.trim(),
        title: document.getElementById("formTitle").value.trim(),
      },
    };

    if (useChapterNumber) {
      formData.chapterNumber = {
        pattern: {
          regex: document.getElementById("formChapterRegex").value.trim(),
          groupIndex: parseInt(
            document.getElementById("formChapterGroup").value,
            10
          ),
        },
      };
    } else {
      formData.selectors.nextChapter = {};
      formData.selectors.prevChapter = {};

      formData.selectors.nextChapter.cheerio = document
        .getElementById("formNextCheerio")
        .value.trim();
      formData.selectors.nextChapter.puppeteer = document
        .getElementById("formNextPuppeteer")
        .value.trim();
      formData.selectors.prevChapter.cheerio = document
        .getElementById("formPrevCheerio")
        .value.trim();
      formData.selectors.prevChapter.puppeteer = document
        .getElementById("formPrevPuppeteer")
        .value.trim();
    }

    return formData;
  }

  validateForm(formData) {
    let isValid = true;
    const errors = [];
    const errorFields = new Set();

    // Reset error states
    document
      .querySelectorAll(".error-border")
      .forEach((el) => el.classList.remove("error-border"));
    document.querySelectorAll(".error-message").forEach((el) => el.remove());

    // Common validation
    if (!formData.key) {
      errors.push("Configuration key is required");
      errorFields.add("formKey");
    }
    if (!formData.domain) {
      errors.push("Domain is required");
      errorFields.add("formDomain");
    }
    if (!formData.selectors.content) {
      errors.push("Content selector is required");
      errorFields.add("formContent");
    }
    if (!formData.selectors.title) {
      errors.push("Title selector is required");
      errorFields.add("formTitle");
    }

    // Method-specific validation
    if (formData.chapterNumber) {
      if (!formData.chapterNumber.pattern.regex) {
        errors.push("Chapter regex pattern is required");
        errorFields.add("formChapterRegex");
      }
      if (isNaN(formData.chapterNumber.pattern.groupIndex)) {
        errors.push("Valid group index is required");
        errorFields.add("formChapterGroup");
      }
    } else {
      if (
        !formData.selectors.nextChapter.cheerio &&
        !formData.selectors.nextChapter.puppeteer
      ) {
        errors.push("Next chapter selector is required");
        errorFields.add("formNextCheerio");
        errorFields.add("formNextPuppeteer");
      }
      if (
        !formData.selectors.prevChapter.cheerio &&
        !formData.selectors.prevChapter.puppeteer
      ) {
        errors.push("Previous chapter selector is required");
        errorFields.add("formPrevCheerio");
        errorFields.add("formPrevPuppeteer");
      }
    }

    // Highlight error fields
    errorFields.forEach((fieldId) => {
      const field = document.getElementById(fieldId);
      if (field) {
        field.classList.add("error-border");
        const errorMessage = document.createElement("p");
        errorMessage.className = "error-message";
        errorMessage.textContent = "This field is required";
        field.parentNode.appendChild(errorMessage);
      }
    });

    // Show errors
    if (errors.length > 0) {
      isValid = false;
      const errorHtml = `
          <div class="mb-4 p-4 bg-red-100 text-red-700 rounded-md">
              <strong class="block font-medium">Please fix the following errors:</strong>
              <ul class="list-disc pl-4 mt-2">
                  ${errors.map((error) => `<li>${error}</li>`).join("")}
              </ul>
          </div>
      `;
      document.getElementById("errorContainer").innerHTML = errorHtml;
      document.getElementById("errorContainer").classList.remove("hidden");
    }

    return isValid;
  }

  async handleSubmit() {
    try {
      const formData = this.getFormData();

      if (!this.validateForm(formData)) {
        return;
      }

      const url = `/api/selectors/configs/${formData.key}`;
      const method = this.isEditing ? "PUT" : "POST";
      const body = {
        domain: formData.domain,
        aliases: formData.aliases,
        selectors: formData.selectors,
      };

      if (formData.chapterNumber) {
        body.chapterNumber = formData.chapterNumber;
      }

      const response = await fetch(url, {
        method,
        headers: this.getAuthHeaders(),
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        if (response.status === 401) {
          const success = await this.handleTokenRefresh();
          if (success) {
            return this.handleSubmit();
          }
          return;
        }
        const errorText = await response.text();
        throw new Error(`HTTP ${response.status}: ${errorText}`);
      }

      await this.loadConfigs();
      this.closeForm();
    } catch (error) {
      console.error("Error saving config:", error);
      alert(`Failed to save configuration: ${error.message}`);
    }
  }

  editConfig(key) {
    this.isEditing = true;
    this.currentKey = key;
    this.fillForm(this.configs[key]);
    this.showForm();
  }

  async deleteConfig(key) {
    if (confirm("Are you sure you want to delete this configuration?")) {
      try {
        const response = await fetch(`/api/selectors/configs/${key}`, {
          method: "DELETE",
          headers: this.getAuthHeaders(),
        });

        if (!response.ok) {
          if (response.status === 401) {
            const success = await this.handleTokenRefresh();
            if (success) {
              return this.deleteConfig(key);
            }
            return;
          }
          throw new Error("Failed to delete config");
        }

        await this.loadConfigs();
      } catch (error) {
        console.error("Error deleting config:", error);
        alert("Failed to delete configuration");
      }
    }
  }

  async handleTokenRefresh() {
    try {
      const refreshToken = localStorage.getItem("refreshToken");
      if (!refreshToken) {
        throw new Error("No refresh token available");
      }

      const response = await fetch("/api/auth/refresh-token", {
        method: "POST",
        body: JSON.stringify({ refreshToken }),
        headers: {
          "Content-Type": "application/json",
        },
      });

      if (!response.ok) {
        throw new Error(`Refresh failed with status ${response.status}`);
      }

      const { token: accessToken, refreshToken: newRefreshToken } =
        await response.json();

      localStorage.setItem("accessToken", accessToken);
      if (newRefreshToken) {
        localStorage.setItem("refreshToken", newRefreshToken);
      }

      return true;
    } catch (error) {
      console.error("Token refresh failed:", error);
      this.logout();
      return false;
    }
  }

  logout() {
    localStorage.removeItem("accessToken");
    localStorage.removeItem("refreshToken");
    localStorage.removeItem("user");
    window.location.href = "/";
  }
}

// Initialize the configuration manager when the DOM is loaded
document.addEventListener("DOMContentLoaded", () => {
  const loginButton = document.getElementById("loginButton");

  const checkAuthState = () => {
    const accessToken = localStorage.getItem("accessToken");
    const user = localStorage.getItem("user");

    if (!accessToken || !user || JSON.parse(user)?.role !== "admin") {
      window.location.href = "/";
    }
    loginButton.textContent = "Logout";
    loginButton.addEventListener("click", () => {
      localStorage.removeItem("accessToken");
      localStorage.removeItem("refreshToken");
      localStorage.removeItem("user");
      window.location.href = "/";
    });
  };

  checkAuthState();

  const themeManager = new ThemeManager();
  themeManager.init();
  new ConfigManager();
});
