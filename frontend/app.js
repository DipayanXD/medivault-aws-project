/**
 * MediVault — Hospital Data Backup & Recovery System
 * Vanilla JavaScript client wired directly to Amazon API Gateway (HTTP API).
 * No mock datasets, no hardcoded AWS credentials.
 */

// Paste your deployed Amazon API Gateway Invoke URL here (no trailing slash):
const API_BASE_URL = "https://YOUR-API-ID.execute-api.YOUR-REGION.amazonaws.com";

const MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024; // 2,097,152 bytes (strictly 2 MB)
const ALLOWED_EXTENSIONS = [".pdf", ".png", ".jpg", ".jpeg", ".txt", ".docx", ".xlsx", ".csv"];
const OVERSIZE_ERROR_MESSAGE =
  "The file size is too large; it cannot be uploaded. Please reduce your file size to under 2 MB.";

const VIEW_TITLES = {
  dashboard: "Dashboard",
  files: "Hospital Files",
  backup: "Backup Management",
  history: "Backup History",
  restore: "Restore Files",
  settings: "Settings",
};

const state = {
  activeView: "dashboard",
  searchQuery: "",
  selectedFile: null,
  selectedFileValid: false,
  selectedRestoreKey: null,
  isBusyBackup: false,
  isBusyUpload: false,
  data: {
    summary: null,
    files: [],
    retainedBackups: [],
    history: [],
    settings: null,
    awsInfo: null,
  },
  notifications: [],
};

const dom = {
  appShell: document.getElementById("appShell"),
  sidebarBackdrop: document.getElementById("sidebarBackdrop"),
  sidebarCollapseBtn: document.getElementById("sidebarCollapseBtn"),
  sidebarCloseBtn: document.getElementById("sidebarCloseBtn"),
  mobileMenuBtn: document.getElementById("mobileMenuBtn"),
  navItems: Array.from(document.querySelectorAll(".nav-item[data-view]")),
  views: Array.from(document.querySelectorAll(".view")),
  pageTitle: document.getElementById("pageTitle"),
  awsStatusPill: document.getElementById("awsStatusPill"),
  awsStatusText: document.getElementById("awsStatusText"),
  globalSearchInput: document.getElementById("globalSearchInput"),
  notificationToggleBtn: document.getElementById("notificationToggleBtn"),
  notificationCount: document.getElementById("notificationCount"),
  notificationDrawer: document.getElementById("notificationDrawer"),
  notificationList: document.getElementById("notificationList"),
  clearNotificationsBtn: document.getElementById("clearNotificationsBtn"),
  setupNoticeBanner: document.getElementById("setupNoticeBanner"),
  connectionErrorBanner: document.getElementById("connectionErrorBanner"),
  connectionErrorMessage: document.getElementById("connectionErrorMessage"),
  retryConnectionBtn: document.getElementById("retryConnectionBtn"),

  // Dashboard
  kpiTotalFiles: document.getElementById("kpiTotalFiles"),
  kpiTotalFilesSub: document.getElementById("kpiTotalFilesSub"),
  kpiStorageUsed: document.getElementById("kpiStorageUsed"),
  kpiStorageUsedSub: document.getElementById("kpiStorageUsedSub"),
  kpiLastBackup: document.getElementById("kpiLastBackup"),
  kpiLastBackupSub: document.getElementById("kpiLastBackupSub"),
  kpiNextBackup: document.getElementById("kpiNextBackup"),
  kpiNextBackupSub: document.getElementById("kpiNextBackupSub"),
  dashboardSystemBadge: document.getElementById("dashboardSystemBadge"),
  dashboardBucketPath: document.getElementById("dashboardBucketPath"),
  dashboardSyncSummary: document.getElementById("dashboardSyncSummary"),
  dashboardScheduleLabel: document.getElementById("dashboardScheduleLabel"),
  dashboardBackupNowBtn: document.getElementById("dashboardBackupNowBtn"),
  dashboardRefreshBtn: document.getElementById("dashboardRefreshBtn"),
  dashboardBackupFeedback: document.getElementById("dashboardBackupFeedback"),
  recentFilesTableBody: document.getElementById("recentFilesTableBody"),
  recentActivityTimeline: document.getElementById("recentActivityTimeline"),

  // Hospital Files
  uploadForm: document.getElementById("uploadForm"),
  uploadDepartment: document.getElementById("uploadDepartment"),
  uploadedByInput: document.getElementById("uploadedByInput"),
  uploadNotesInput: document.getElementById("uploadNotesInput"),
  fileDropzone: document.getElementById("fileDropzone"),
  fileInput: document.getElementById("fileInput"),
  selectedFileBar: document.getElementById("selectedFileBar"),
  selectedFileName: document.getElementById("selectedFileName"),
  selectedFileSizeBadge: document.getElementById("selectedFileSizeBadge"),
  removeSelectedFileBtn: document.getElementById("removeSelectedFileBtn"),
  uploadValidationBanner: document.getElementById("uploadValidationBanner"),
  uploadSubmitBtn: document.getElementById("uploadSubmitBtn"),
  filterDepartment: document.getElementById("filterDepartment"),
  filterFileStatus: document.getElementById("filterFileStatus"),
  allFilesTableBody: document.getElementById("allFilesTableBody"),

  // Backup Management
  pipeEventBridge: document.getElementById("pipeEventBridge"),
  pipeEventBridgeState: document.getElementById("pipeEventBridgeState"),
  pipeSourceBucket: document.getElementById("pipeSourceBucket"),
  pipeSourceStats: document.getElementById("pipeSourceStats"),
  pipeBackupBucket: document.getElementById("pipeBackupBucket"),
  pipeBackupStats: document.getElementById("pipeBackupStats"),
  pipeSnsTopic: document.getElementById("pipeSnsTopic"),
  pipeSnsStatus: document.getElementById("pipeSnsStatus"),
  scheduleForm: document.getElementById("scheduleForm"),
  scheduleTimeField: document.getElementById("scheduleTimeField"),
  scheduleTimeUtc: document.getElementById("scheduleTimeUtc"),
  scheduleFeedbackBanner: document.getElementById("scheduleFeedbackBanner"),
  saveScheduleBtn: document.getElementById("saveScheduleBtn"),
  mgmtBackupNowBtn: document.getElementById("mgmtBackupNowBtn"),
  mgmtRefreshBtn: document.getElementById("mgmtRefreshBtn"),
  mgmtBackupFeedback: document.getElementById("mgmtBackupFeedback"),

  // Backup History
  filterHistoryStatus: document.getElementById("filterHistoryStatus"),
  historyTableBody: document.getElementById("historyTableBody"),

  // Restore Files
  restoreCandidatesBody: document.getElementById("restoreCandidatesBody"),
  versionPanelTitle: document.getElementById("versionPanelTitle"),
  versionPanelSubtitle: document.getElementById("versionPanelSubtitle"),
  restoreFeedbackBanner: document.getElementById("restoreFeedbackBanner"),
  versionsTableBody: document.getElementById("versionsTableBody"),

  // Settings
  diagApiUrl: document.getElementById("diagApiUrl"),
  diagRegion: document.getElementById("diagRegion"),
  diagSourceBucket: document.getElementById("diagSourceBucket"),
  diagSourceVersioning: document.getElementById("diagSourceVersioning"),
  diagBackupBucket: document.getElementById("diagBackupBucket"),
  diagBackupVersioning: document.getElementById("diagBackupVersioning"),
  diagSchedule: document.getElementById("diagSchedule"),
  diagSnsTopic: document.getElementById("diagSnsTopic"),
  diagMaxUpload: document.getElementById("diagMaxUpload"),
};

function isApiConfigured() {
  const trimmed = (API_BASE_URL || "").trim();
  if (!trimmed) return false;
  return !trimmed.includes("YOUR-API-ID") && !trimmed.includes("YOUR-REGION");
}

function getApiBase() {
  return API_BASE_URL.trim().replace(/\/+$/, "");
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatBytes(bytes) {
  const num = Number(bytes) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(2)} KB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTimestamp(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function getStatusPillClass(status) {
  const normalized = String(status || "").toLowerCase();
  if (normalized === "success" || normalized === "backed up" || normalized === "enabled") {
    return "pill-success";
  }
  if (normalized === "pending") {
    return "pill-pending";
  }
  if (normalized === "failed" || normalized === "error") {
    return "pill-error";
  }
  if (normalized === "restored" || normalized === "retained in backup") {
    return "pill-info";
  }
  return "pill-neutral";
}

function setAwsConnectionState(status, message) {
  dom.awsStatusPill.dataset.state = status;
  if (status === "connected") {
    dom.awsStatusText.textContent = "Connected to AWS";
    dom.setupNoticeBanner.classList.add("hidden");
    dom.connectionErrorBanner.classList.add("hidden");
  } else if (status === "unconfigured") {
    dom.awsStatusText.textContent = "Setup Required";
    dom.setupNoticeBanner.classList.remove("hidden");
    dom.connectionErrorBanner.classList.add("hidden");
  } else {
    dom.awsStatusText.textContent = "Connection Error";
    dom.setupNoticeBanner.classList.add("hidden");
    dom.connectionErrorMessage.textContent = message || "Unable to reach Amazon API Gateway.";
    dom.connectionErrorBanner.classList.remove("hidden");
  }
}

function addNotification(title, message, level = "info") {
  state.notifications.unshift({
    id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
    title,
    message,
    level,
    time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
  });
  state.notifications = state.notifications.slice(0, 25);
  renderNotifications();
}

function renderNotifications() {
  const count = state.notifications.length;
  dom.notificationCount.textContent = String(count);
  dom.notificationCount.classList.toggle("hidden", count === 0);

  if (count === 0) {
    dom.notificationList.innerHTML =
      '<li class="notification-empty">No session events recorded yet.</li>';
    return;
  }

  dom.notificationList.innerHTML = state.notifications
    .map(
      (item) => `
      <li class="notification-item">
        <div class="notification-item-title">
          <span>${escapeHtml(item.title)}</span>
          <span class="notification-item-time">${escapeHtml(item.time)}</span>
        </div>
        <div class="notification-item-msg">${escapeHtml(item.message)}</div>
      </li>`
    )
    .join("");
}

async function apiRequest(path, options = {}) {
  const url = `${getApiBase()}${path}`;
  const response = await fetch(url, {
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
    ...options,
  });

  const text = await response.text();
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }

  if (!response.ok) {
    const err = new Error(data.error || `HTTP ${response.status} error from API Gateway`);
    err.status = response.status;
    err.payload = data;
    throw err;
  }
  return data;
}

function switchView(viewName) {
  if (!VIEW_TITLES[viewName]) return;
  state.activeView = viewName;
  dom.pageTitle.textContent = VIEW_TITLES[viewName];

  dom.navItems.forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === viewName);
  });
  dom.views.forEach((section) => {
    section.classList.toggle("active", section.id === `view-${viewName}`);
  });

  closeMobileNav();
}

function closeMobileNav() {
  dom.appShell.classList.remove("mobile-nav-open");
}

function setBanner(el, type, htmlMessage) {
  el.className = `inline-banner banner-${type}`;
  el.innerHTML = htmlMessage;
  el.classList.remove("hidden");
}

function hideBanner(el) {
  el.classList.add("hidden");
  el.innerHTML = "";
}

function setButtonLoading(btn, isLoading, loadingLabel) {
  if (isLoading) {
    if (!btn.dataset.originalHtml) {
      btn.dataset.originalHtml = btn.innerHTML;
    }
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner" aria-hidden="true"></span><span>${escapeHtml(loadingLabel)}</span>`;
  } else {
    btn.disabled = false;
    if (btn.dataset.originalHtml) {
      btn.innerHTML = btn.dataset.originalHtml;
      delete btn.dataset.originalHtml;
    }
  }
}

/* ---------- Live Data Loading ---------- */
async function refreshDashboardData({ silent = false } = {}) {
  if (!isApiConfigured()) {
    setAwsConnectionState("unconfigured");
    renderAllViews();
    return;
  }

  try {
    const payload = await apiRequest("/files", { method: "GET" });
    state.data = {
      summary: payload.summary || null,
      files: Array.isArray(payload.files) ? payload.files : [],
      retainedBackups: Array.isArray(payload.retainedBackups) ? payload.retainedBackups : [],
      history: Array.isArray(payload.history) ? payload.history : [],
      settings: payload.settings || null,
      awsInfo: payload.awsInfo || null,
    };
    setAwsConnectionState("connected");
    syncScheduleFormFromSettings();
    renderAllViews();
    if (!silent) {
      addNotification(
        "AWS Synced",
        `Loaded ${state.data.summary?.sourceCount ?? 0} source and ${state.data.summary?.backupCount ?? 0} backup object(s).`,
        "success"
      );
    }
  } catch (err) {
    setAwsConnectionState("error", err.message);
    renderAllViews();
    addNotification("AWS Sync Failed", err.message, "error");
  }
}

function syncScheduleFormFromSettings() {
  const freq = state.data.settings?.frequency;
  if (!freq) return;
  const radio = dom.scheduleForm.querySelector(`input[name="scheduleFrequency"][value="${freq}"]`);
  if (radio) radio.checked = true;
  if (state.data.settings?.timeUtc) {
    dom.scheduleTimeUtc.value = state.data.settings.timeUtc;
  }
  updateScheduleTimeFieldVisibility();
}

function updateScheduleTimeFieldVisibility() {
  const checked = dom.scheduleForm.querySelector('input[name="scheduleFrequency"]:checked');
  const freq = checked ? checked.value : "testing_5min";
  dom.scheduleTimeField.classList.toggle("hidden", freq === "testing_5min");
}

/* ---------- Render Functions ---------- */
function renderAllViews() {
  renderDashboard();
  renderHospitalFiles();
  renderBackupManagement();
  renderBackupHistory();
  renderRestoreCandidates();
  renderSettingsDiagnostics();
}

function renderDashboard() {
  const summary = state.data.summary;
  const aws = state.data.awsInfo;
  const configured = isApiConfigured();

  if (!configured || !summary) {
    dom.kpiTotalFiles.textContent = "0";
    dom.kpiTotalFilesSub.textContent = configured ? "Loading..." : "Awaiting AWS connection";
    dom.kpiStorageUsed.textContent = "0 B";
    dom.kpiStorageUsedSub.textContent = "Source + Backup S3";
    dom.kpiLastBackup.textContent = "Never";
    dom.kpiLastBackupSub.textContent = "No completed run yet";
    dom.kpiNextBackup.textContent = "Unscheduled";
    dom.kpiNextBackupSub.textContent = "Connect API Gateway first";

    dom.dashboardSystemBadge.className = "status-pill pill-neutral";
    dom.dashboardSystemBadge.textContent = configured ? "Disconnected" : "Setup Required";
    dom.dashboardBucketPath.textContent = "input/ \u2192 output/";
    dom.dashboardSyncSummary.textContent = "0 backed up \u2022 0 pending";
    dom.dashboardScheduleLabel.textContent = "Every 5 Minutes (Testing)";
  } else {
    dom.kpiTotalFiles.textContent = String(summary.totalFiles ?? 0);
    dom.kpiTotalFilesSub.textContent = `${summary.sourceCount ?? 0} in Source \u2022 ${summary.retainedCount ?? 0} retained`;
    dom.kpiStorageUsed.textContent = formatBytes(summary.totalStorageBytes ?? 0);
    dom.kpiStorageUsedSub.textContent = `Source ${formatBytes(summary.sourceStorageBytes ?? 0)} \u2022 Backup ${formatBytes(summary.backupStorageBytes ?? 0)}`;
    dom.kpiLastBackup.textContent = summary.lastSuccessfulBackup
      ? formatTimestamp(summary.lastSuccessfulBackup)
      : "Never";
    dom.kpiLastBackupSub.textContent = summary.lastSuccessfulBackup
      ? `${summary.backupCount ?? 0} object(s) in output/`
      : "Run Backup Now to initialize";
    dom.kpiNextBackup.textContent = summary.nextScheduledBackup
      ? formatTimestamp(summary.nextScheduledBackup)
      : "Active";
    dom.kpiNextBackupSub.textContent = summary.activeSchedule || "EventBridge schedule";

    const hasPending = (summary.pendingCount ?? 0) > 0;
    dom.dashboardSystemBadge.className = `status-pill ${hasPending ? "pill-pending" : "pill-success"}`;
    dom.dashboardSystemBadge.textContent = hasPending ? `${summary.pendingCount} Pending Backup` : "System Active";
    dom.dashboardBucketPath.textContent = aws
      ? `s3://${aws.sourceBucket}/${aws.sourcePrefix} \u2192 s3://${aws.backupBucket}/${aws.backupPrefix}`
      : "input/ \u2192 output/";
    dom.dashboardSyncSummary.textContent = `${summary.syncedCount ?? 0} backed up \u2022 ${summary.pendingCount ?? 0} pending`;
    dom.dashboardScheduleLabel.textContent = summary.activeSchedule || "Unconfigured";
  }

  // Recent Files Table
  const query = state.searchQuery.trim().toLowerCase();
  const filteredRecent = state.data.files
    .filter((f) =>
      !query ||
      f.fileName.toLowerCase().includes(query) ||
      f.department.toLowerCase().includes(query)
    )
    .slice(0, 6);

  if (filteredRecent.length === 0) {
    const emptyMsg = !configured
      ? "Connect API Gateway to view live Source S3 documents."
      : "No hospital documents found in Source S3 (input/).";
    dom.recentFilesTableBody.innerHTML = `<tr><td colspan="5" class="empty-cell">${emptyMsg}</td></tr>`;
  } else {
    dom.recentFilesTableBody.innerHTML = filteredRecent
      .map(
        (file) => `
        <tr>
          <td class="mono">${escapeHtml(file.fileName)}</td>
          <td>${escapeHtml(file.department)}</td>
          <td>${escapeHtml(file.fileType)}</td>
          <td>${escapeHtml(formatTimestamp(file.uploadDate))}</td>
          <td><span class="status-pill ${getStatusPillClass(file.backupStatus)}">${escapeHtml(file.backupStatus)}</span></td>
        </tr>`
      )
      .join("");
  }

  // Recent Activity Timeline
  const recentLogs = state.data.history.slice(0, 6);
  if (recentLogs.length === 0) {
    dom.recentActivityTimeline.innerHTML =
      '<li class="timeline-empty">No backup or restore events recorded yet.</li>';
  } else {
    dom.recentActivityTimeline.innerHTML = recentLogs
      .map(
        (item) => `
        <li class="timeline-item">
          <div class="timeline-main">
            <strong>${escapeHtml(item.operation || "Backup")} (${escapeHtml(item.triggerType || "Automated")})</strong>
            <span>${escapeHtml(item.details || `${item.filesCopied ?? 0} file(s) processed`)}</span>
            <div class="timeline-time">${escapeHtml(formatTimestamp(item.timestamp))}</div>
          </div>
          <span class="status-pill ${getStatusPillClass(item.status)}">${escapeHtml(item.status)}</span>
        </li>`
      )
      .join("");
  }
}

function renderHospitalFiles() {
  const query = state.searchQuery.trim().toLowerCase();
  const deptFilter = dom.filterDepartment.value;
  const statusFilter = dom.filterFileStatus.value;

  const filtered = state.data.files.filter((file) => {
    const matchesSearch =
      !query ||
      file.fileName.toLowerCase().includes(query) ||
      file.department.toLowerCase().includes(query) ||
      (file.uploadedBy || "").toLowerCase().includes(query);
    const matchesDept = deptFilter === "all" || file.department === deptFilter;
    const matchesStatus = statusFilter === "all" || file.backupStatus === statusFilter;
    return matchesSearch && matchesDept && matchesStatus;
  });

  if (filtered.length === 0) {
    const emptyText = isApiConfigured()
      ? "No matching documents in Source S3 (input/)."
      : "No documents loaded. Connect API Gateway or test 2 MB upload validation above.";
    dom.allFilesTableBody.innerHTML = `<tr><td colspan="8" class="empty-cell">${emptyText}</td></tr>`;
    return;
  }

  dom.allFilesTableBody.innerHTML = filtered
    .map(
      (file) => `
      <tr>
        <td class="mono">${escapeHtml(file.fileName)}</td>
        <td>${escapeHtml(file.department)}</td>
        <td>${escapeHtml(file.fileType)}</td>
        <td>${escapeHtml(formatBytes(file.sizeBytes))}</td>
        <td>${escapeHtml(file.uploadedBy)}</td>
        <td>${escapeHtml(formatTimestamp(file.uploadDate))}</td>
        <td><span class="status-pill ${getStatusPillClass(file.backupStatus)}">${escapeHtml(file.backupStatus)}</span></td>
        <td>
          ${
            file.inBackup
              ? `<button type="button" class="btn btn-secondary btn-sm" data-inspect-versions="${escapeHtml(file.fileName)}">Versions</button>`
              : '<span class="muted-text">Awaiting backup</span>'
          }
        </td>
      </tr>`
    )
    .join("");
}

function renderBackupManagement() {
  const aws = state.data.awsInfo;
  const summary = state.data.summary;
  const settings = state.data.settings;

  dom.pipeEventBridge.textContent = settings?.scheduleExpression || "rate(5 minutes)";
  dom.pipeEventBridgeState.textContent = settings?.eventBridgeRuleName
    ? `${settings.eventBridgeRuleName} (${settings.eventBridgeRuleState || "ENABLED"})`
    : "Rule state: Not configured";

  dom.pipeSourceBucket.textContent = aws?.sourceBucket || "Unconfigured";
  dom.pipeSourceStats.textContent = `${summary?.sourceCount ?? 0} objects`;

  dom.pipeBackupBucket.textContent = aws?.backupBucket || "Unconfigured";
  dom.pipeBackupStats.textContent = `${summary?.backupCount ?? 0} objects \u2022 Versioning: ${aws?.backupVersioning || "Unknown"}`;

  dom.pipeSnsTopic.textContent = aws?.snsTopicName || "BackupAlerts";
  dom.pipeSnsStatus.textContent = aws?.snsConfigured ? "SNS Alerts Active" : "SNS Topic Unconfigured";
}

function renderBackupHistory() {
  const query = state.searchQuery.trim().toLowerCase();
  const statusFilter = dom.filterHistoryStatus.value;

  const filtered = state.data.history.filter((entry) => {
    const matchesStatus = statusFilter === "all" || entry.status === statusFilter;
    const textBlob = [
      entry.operation,
      entry.triggerType,
      entry.details,
      entry.snsMessageId,
      entry.error,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    const matchesSearch = !query || textBlob.includes(query);
    return matchesStatus && matchesSearch;
  });

  if (filtered.length === 0) {
    dom.historyTableBody.innerHTML =
      '<tr><td colspan="8" class="empty-cell">No matching backup or restore history entries.</td></tr>';
    return;
  }

  dom.historyTableBody.innerHTML = filtered
    .map(
      (entry) => `
      <tr>
        <td class="mono">${escapeHtml(formatTimestamp(entry.timestamp))}</td>
        <td><strong>${escapeHtml(entry.operation || "Backup")}</strong><br><span class="muted-text">${escapeHtml(entry.triggerType || "Automated")}</span></td>
        <td>${escapeHtml(entry.filesCopied ?? 0)}</td>
        <td>${escapeHtml(formatBytes(entry.totalBytes ?? 0))}</td>
        <td>${escapeHtml(entry.durationMs != null ? `${entry.durationMs} ms` : "—")}</td>
        <td><span class="status-pill ${getStatusPillClass(entry.status)}">${escapeHtml(entry.status)}</span></td>
        <td class="mono">${escapeHtml(entry.snsMessageId || "—")}</td>
        <td>${escapeHtml(entry.error || entry.details || "—")}</td>
      </tr>`
    )
    .join("");
}

function renderRestoreCandidates() {
  const query = state.searchQuery.trim().toLowerCase();
  const backedUpFromSource = state.data.files.filter((f) => f.inBackup);
  const combined = [
    ...state.data.retainedBackups.map((item) => ({ ...item, sourceState: "Deleted from Source (Retained)" })),
    ...backedUpFromSource.map((item) => ({ ...item, sourceState: "Present in Source & Backup" })),
  ].filter(
    (item) =>
      !query ||
      item.fileName.toLowerCase().includes(query) ||
      (item.department || "").toLowerCase().includes(query)
  );

  if (combined.length === 0) {
    dom.restoreCandidatesBody.innerHTML =
      '<tr><td colspan="5" class="empty-cell">No backed-up documents available in Backup S3 (output/).</td></tr>';
    return;
  }

  dom.restoreCandidatesBody.innerHTML = combined
    .map((item) => {
      const isRetainedOnly = !item.inSource;
      const badgeClass = isRetainedOnly ? "pill-info" : "pill-success";
      return `
      <tr>
        <td class="mono">${escapeHtml(item.fileName)}</td>
        <td>${escapeHtml(item.department || "General")}</td>
        <td>${escapeHtml(formatBytes(item.sizeBytes))}</td>
        <td><span class="status-pill ${badgeClass}">${escapeHtml(item.sourceState)}</span></td>
        <td>
          <button type="button" class="btn btn-secondary btn-sm" data-load-versions="${escapeHtml(item.fileName)}">View Versions</button>
        </td>
      </tr>`;
    })
    .join("");
}

function renderSettingsDiagnostics() {
  const aws = state.data.awsInfo;
  const settings = state.data.settings;

  dom.diagApiUrl.textContent = isApiConfigured() ? getApiBase() : "Unconfigured placeholder (update frontend/app.js)";
  dom.diagRegion.textContent = aws?.region || "—";
  dom.diagSourceBucket.textContent = aws ? `${aws.sourceBucket} (${aws.sourcePrefix})` : "—";
  dom.diagSourceVersioning.innerHTML = aws
    ? `<span class="status-pill ${getStatusPillClass(aws.sourceVersioning)}">${escapeHtml(aws.sourceVersioning)}</span>`
    : "—";
  dom.diagBackupBucket.textContent = aws ? `${aws.backupBucket} (${aws.backupPrefix})` : "—";
  dom.diagBackupVersioning.innerHTML = aws
    ? `<span class="status-pill ${getStatusPillClass(aws.backupVersioning)}">${escapeHtml(aws.backupVersioning)}</span>`
    : "—";
  dom.diagSchedule.textContent = settings
    ? `${settings.label || "Active"} (${settings.scheduleExpression || "N/A"})`
    : "—";
  dom.diagSnsTopic.textContent = aws?.snsTopicName || "—";
  dom.diagMaxUpload.textContent = `${formatBytes(aws?.maxFileSizeBytes || MAX_FILE_SIZE_BYTES)} (${(aws?.maxFileSizeBytes || MAX_FILE_SIZE_BYTES).toLocaleString()} bytes)`;
}

/* ---------- File Upload & Negative Testing ---------- */
function validateSelectedFile(file) {
  if (!file) {
    return { valid: false, message: "" };
  }

  if (file.size === 0) {
    return {
      valid: false,
      oversize: false,
      message: "Empty files (0 bytes) cannot be uploaded. Please choose a valid hospital document.",
    };
  }

  if (file.size > MAX_FILE_SIZE_BYTES) {
    return {
      valid: false,
      oversize: true,
      message: OVERSIZE_ERROR_MESSAGE,
    };
  }

  const dotIdx = file.name.lastIndexOf(".");
  const ext = dotIdx >= 0 ? file.name.slice(dotIdx).toLowerCase() : "";
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    return {
      valid: false,
      oversize: false,
      message: `Unsupported file type '${ext || "none"}'. Allowed formats: ${ALLOWED_EXTENSIONS.join(", ")}.`,
    };
  }

  return { valid: true, oversize: false, message: "" };
}

function handleFileSelection(file) {
  if (!file) {
    clearSelectedFile();
    return;
  }

  state.selectedFile = file;
  const check = validateSelectedFile(file);
  state.selectedFileValid = check.valid;

  dom.selectedFileName.textContent = file.name;
  dom.selectedFileSizeBadge.textContent = `${formatBytes(file.size)} / 2.00 MB`;
  dom.selectedFileSizeBadge.classList.toggle("oversize", Boolean(check.oversize));
  dom.selectedFileBar.classList.remove("hidden");

  if (!check.valid) {
    setBanner(dom.uploadValidationBanner, "error", escapeHtml(check.message));
    dom.uploadSubmitBtn.disabled = true;
    addNotification("Upload Validation Blocked", `${file.name}: ${check.message}`, "error");
  } else {
    hideBanner(dom.uploadValidationBanner);
    dom.uploadSubmitBtn.disabled = false;
  }
}

function clearSelectedFile() {
  state.selectedFile = null;
  state.selectedFileValid = false;
  dom.fileInput.value = "";
  dom.selectedFileBar.classList.add("hidden");
  dom.uploadSubmitBtn.disabled = true;
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const base64 = result.includes(",") ? result.split(",", 2)[1] : result;
      resolve(base64);
    };
    reader.onerror = () => reject(new Error("Failed to read file in browser."));
    reader.readAsDataURL(file);
  });
}

async function handleUploadSubmit(event) {
  event.preventDefault();
  if (state.isBusyUpload) return;

  if (!state.selectedFile) {
    setBanner(dom.uploadValidationBanner, "error", "Please select a hospital document first.");
    return;
  }

  const check = validateSelectedFile(state.selectedFile);
  if (!check.valid) {
    setBanner(dom.uploadValidationBanner, "error", escapeHtml(check.message));
    dom.uploadSubmitBtn.disabled = true;
    return;
  }

  if (!isApiConfigured()) {
    setBanner(
      dom.uploadValidationBanner,
      "warning",
      "AWS API Gateway URL is not configured in <code>frontend/app.js</code>. Configure <code>API_BASE_URL</code> to upload directly to Source S3."
    );
    return;
  }

  state.isBusyUpload = true;
  dom.uploadSubmitBtn.disabled = true;
  dom.uploadSubmitBtn.innerHTML = '<span class="spinner" aria-hidden="true"></span><span>Uploading to Source S3...</span>';

  try {
    const base64Content = await readFileAsBase64(state.selectedFile);
    const res = await apiRequest("/upload", {
      method: "POST",
      body: JSON.stringify({
        fileName: state.selectedFile.name,
        department: dom.uploadDepartment.value,
        uploadedBy: dom.uploadedByInput.value.trim() || "Hospital Administrator",
        notes: dom.uploadNotesInput.value.trim(),
        contentType: state.selectedFile.type || "application/octet-stream",
        fileContent: base64Content,
      }),
    });

    const snsText = res.snsMessageId ? ` | SNS ID: <code>${escapeHtml(res.snsMessageId)}</code>` : "";
    setBanner(
      dom.uploadValidationBanner,
      "success",
      `<strong>Upload Complete:</strong> Stored at <code>${escapeHtml(res.key)}</code> (Version: <code>${escapeHtml(res.versionId || "N/A")}</code>)${snsText}. Queued for backup.`
    );
    addNotification("Document Uploaded", `${res.fileName} stored in Source S3 (${res.key}).`, "success");
    clearSelectedFile();
    dom.uploadNotesInput.value = "";
    await refreshDashboardData({ silent: true });
  } catch (err) {
    setBanner(dom.uploadValidationBanner, "error", escapeHtml(err.message));
    addNotification("Upload Rejected", err.message, "error");
  } finally {
    state.isBusyUpload = false;
    dom.uploadSubmitBtn.textContent = "Upload to Source S3";
    dom.uploadSubmitBtn.disabled = !state.selectedFileValid;
  }
}

/* ---------- Manual Backup & Schedule ---------- */
async function triggerManualBackup(sourceFeedbackEl, triggerButton) {
  if (state.isBusyBackup) return;

  if (!isApiConfigured()) {
    if (sourceFeedbackEl === dom.dashboardBackupFeedback) {
      sourceFeedbackEl.className = "inline-feedback error";
      sourceFeedbackEl.textContent = "Configure API_BASE_URL in frontend/app.js first.";
      sourceFeedbackEl.classList.remove("hidden");
    } else {
      setBanner(sourceFeedbackEl, "warning", "Configure <code>API_BASE_URL</code> in <code>frontend/app.js</code> first.");
    }
    return;
  }

  state.isBusyBackup = true;
  setButtonLoading(triggerButton, true, "Running Backup...");

  try {
    const res = await apiRequest("/backup", { method: "POST", body: "{}" });
    const summaryMsg = `Backup complete: ${res.filesCopied ?? 0} file(s) copied (${formatBytes(res.totalBytesCopied ?? 0)}) in ${res.durationMs ?? 0} ms.${res.snsMessageId ? ` SNS MessageId: ${res.snsMessageId}` : ""}`;

    if (sourceFeedbackEl === dom.dashboardBackupFeedback) {
      sourceFeedbackEl.className = "inline-feedback success";
      sourceFeedbackEl.textContent = summaryMsg;
      sourceFeedbackEl.classList.remove("hidden");
    } else {
      setBanner(sourceFeedbackEl, "success", escapeHtml(summaryMsg));
    }

    addNotification("Backup Completed", summaryMsg, "success");
    await refreshDashboardData({ silent: true });
  } catch (err) {
    if (sourceFeedbackEl === dom.dashboardBackupFeedback) {
      sourceFeedbackEl.className = "inline-feedback error";
      sourceFeedbackEl.textContent = err.message;
      sourceFeedbackEl.classList.remove("hidden");
    } else {
      setBanner(sourceFeedbackEl, "error", escapeHtml(err.message));
    }
    addNotification("Backup Failed", err.message, "error");
    await refreshDashboardData({ silent: true });
  } finally {
    state.isBusyBackup = false;
    setButtonLoading(triggerButton, false);
  }
}

async function handleScheduleSubmit(event) {
  event.preventDefault();
  if (!isApiConfigured()) {
    setBanner(
      dom.scheduleFeedbackBanner,
      "warning",
      "Configure <code>API_BASE_URL</code> in <code>frontend/app.js</code> before saving schedule to AWS."
    );
    return;
  }

  const checked = dom.scheduleForm.querySelector('input[name="scheduleFrequency"]:checked');
  const frequency = checked ? checked.value : "testing_5min";
  const timeUtc = frequency !== "testing_5min" && dom.scheduleTimeUtc.value ? dom.scheduleTimeUtc.value : undefined;

  setButtonLoading(dom.saveScheduleBtn, true, "Saving...");
  try {
    const res = await apiRequest("/schedule", {
      method: "POST",
      body: JSON.stringify({ frequency, timeUtc }),
    });
    const bannerType = res.warning ? "warning" : "success";
    const msg = res.warning ? `${res.message} ${res.warning}` : res.message;
    setBanner(dom.scheduleFeedbackBanner, bannerType, escapeHtml(msg));
    addNotification("Backup Schedule Updated", res.message, bannerType);
    await refreshDashboardData({ silent: true });
  } catch (err) {
    setBanner(dom.scheduleFeedbackBanner, "error", escapeHtml(err.message));
    addNotification("Schedule Update Failed", err.message, "error");
  } finally {
    setButtonLoading(dom.saveScheduleBtn, false);
  }
}

/* ---------- Version Inspection & Disaster Recovery Restore ---------- */
async function loadVersionsForFile(fileName) {
  if (!isApiConfigured()) {
    setBanner(dom.restoreFeedbackBanner, "warning", "Connect API Gateway first to load S3 versions.");
    return;
  }

  state.selectedRestoreKey = fileName;
  dom.versionPanelTitle.textContent = `Versions: ${fileName}`;
  dom.versionPanelSubtitle.textContent = "Querying Amazon S3 Object Versions in Backup S3...";
  dom.versionsTableBody.innerHTML = '<tr><td colspan="5" class="empty-cell">Loading versions from S3...</td></tr>';
  hideBanner(dom.restoreFeedbackBanner);

  try {
    const res = await apiRequest(`/versions?key=${encodeURIComponent(fileName)}`, { method: "GET" });
    const versions = Array.isArray(res.versions) ? res.versions : [];
    dom.versionPanelSubtitle.textContent = `${versions.length} version(s) found at s3://${res.bucket}/${res.backupKey}`;

    if (versions.length === 0) {
      dom.versionsTableBody.innerHTML =
        '<tr><td colspan="5" class="empty-cell">No S3 versions found for this object.</td></tr>';
      return;
    }

    dom.versionsTableBody.innerHTML = versions
      .map(
        (ver) => `
        <tr>
          <td class="mono">${escapeHtml(ver.versionId || "null")}</td>
          <td>${escapeHtml(formatTimestamp(ver.lastModified))}</td>
          <td>${escapeHtml(formatBytes(ver.sizeBytes))}</td>
          <td>${ver.isLatest ? '<span class="status-pill pill-success">Latest</span>' : '<span class="status-pill pill-neutral">Previous</span>'}</td>
          <td>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              data-restore-file="${escapeHtml(res.fileName)}"
              data-restore-version="${escapeHtml(ver.versionId || "latest")}"
            >
              Restore Selected Version
            </button>
          </td>
        </tr>`
      )
      .join("");
  } catch (err) {
    dom.versionPanelSubtitle.textContent = "Unable to inspect S3 versions.";
    dom.versionsTableBody.innerHTML = `<tr><td colspan="5" class="empty-cell">${escapeHtml(err.message)}</td></tr>`;
    setBanner(dom.restoreFeedbackBanner, "error", escapeHtml(err.message));
  }
}

async function restoreFileVersion(fileName, versionId, buttonEl) {
  setButtonLoading(buttonEl, true, "Restoring...");
  try {
    const res = await apiRequest("/restore", {
      method: "POST",
      body: JSON.stringify({ fileName, versionId }),
    });

    const msg = `Restored <code>${escapeHtml(res.fileName)}</code> (Backup Version: <code>${escapeHtml(res.restoredFromVersionId)}</code>) into Source S3 <code>${escapeHtml(res.sourceKey)}</code>.${res.snsMessageId ? ` SNS Alert ID: <code>${escapeHtml(res.snsMessageId)}</code>` : ""}`;
    setBanner(dom.restoreFeedbackBanner, "success", msg);
    addNotification("File Restored", `${res.fileName} restored to Source S3 (${res.sourceKey}).`, "success");
    await refreshDashboardData({ silent: true });
    await loadVersionsForFile(fileName);
  } catch (err) {
    setBanner(dom.restoreFeedbackBanner, "error", escapeHtml(err.message));
    addNotification("Restore Failed", err.message, "error");
    setButtonLoading(buttonEl, false);
  }
}

/* ---------- Event Wiring ---------- */
function bindEvents() {
  dom.navItems.forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  document.querySelectorAll("[data-jump]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.jump));
  });

  dom.sidebarCollapseBtn.addEventListener("click", () => {
    dom.appShell.classList.toggle("sidebar-collapsed");
  });

  dom.mobileMenuBtn.addEventListener("click", () => {
    dom.appShell.classList.add("mobile-nav-open");
  });

  dom.sidebarCloseBtn.addEventListener("click", closeMobileNav);
  dom.sidebarBackdrop.addEventListener("click", closeMobileNav);

  dom.globalSearchInput.addEventListener("input", (e) => {
    state.searchQuery = e.target.value;
    renderDashboard();
    renderHospitalFiles();
    renderBackupHistory();
    renderRestoreCandidates();
  });

  dom.notificationToggleBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const isHidden = dom.notificationDrawer.classList.toggle("hidden");
    dom.notificationToggleBtn.setAttribute("aria-expanded", String(!isHidden));
  });

  dom.clearNotificationsBtn.addEventListener("click", () => {
    state.notifications = [];
    renderNotifications();
  });

  document.addEventListener("click", (e) => {
    if (!dom.notificationDrawer.contains(e.target) && !dom.notificationToggleBtn.contains(e.target)) {
      dom.notificationDrawer.classList.add("hidden");
      dom.notificationToggleBtn.setAttribute("aria-expanded", "false");
    }
  });

  dom.retryConnectionBtn.addEventListener("click", () => refreshDashboardData());
  dom.dashboardRefreshBtn.addEventListener("click", () => refreshDashboardData());
  dom.mgmtRefreshBtn.addEventListener("click", () => refreshDashboardData());

  dom.dashboardBackupNowBtn.addEventListener("click", () =>
    triggerManualBackup(dom.dashboardBackupFeedback, dom.dashboardBackupNowBtn)
  );
  dom.mgmtBackupNowBtn.addEventListener("click", () =>
    triggerManualBackup(dom.mgmtBackupFeedback, dom.mgmtBackupNowBtn)
  );

  // Dropzone & File Input
  dom.fileDropzone.addEventListener("click", () => dom.fileInput.click());
  dom.fileDropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      dom.fileInput.click();
    }
  });
  dom.fileDropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dom.fileDropzone.classList.add("drag-over");
  });
  dom.fileDropzone.addEventListener("dragleave", () => {
    dom.fileDropzone.classList.remove("drag-over");
  });
  dom.fileDropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dom.fileDropzone.classList.remove("drag-over");
    const file = e.dataTransfer?.files?.[0];
    if (file) handleFileSelection(file);
  });
  dom.fileInput.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (file) handleFileSelection(file);
  });
  dom.removeSelectedFileBtn.addEventListener("click", () => {
    clearSelectedFile();
    hideBanner(dom.uploadValidationBanner);
  });
  dom.uploadForm.addEventListener("submit", handleUploadSubmit);

  dom.filterDepartment.addEventListener("change", renderHospitalFiles);
  dom.filterFileStatus.addEventListener("change", renderHospitalFiles);
  dom.filterHistoryStatus.addEventListener("change", renderBackupHistory);

  dom.allFilesTableBody.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-inspect-versions]");
    if (!btn) return;
    switchView("restore");
    loadVersionsForFile(btn.dataset.inspectVersions);
  });

  dom.restoreCandidatesBody.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-load-versions]");
    if (!btn) return;
    loadVersionsForFile(btn.dataset.loadVersions);
  });

  dom.versionsTableBody.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-restore-file]");
    if (!btn) return;
    restoreFileVersion(btn.dataset.restoreFile, btn.dataset.restoreVersion, btn);
  });

  dom.scheduleForm.addEventListener("change", updateScheduleTimeFieldVisibility);
  dom.scheduleForm.addEventListener("submit", handleScheduleSubmit);
}

function init() {
  bindEvents();
  updateScheduleTimeFieldVisibility();
  renderNotifications();
  refreshDashboardData({ silent: true });
}

document.addEventListener("DOMContentLoaded", init);
