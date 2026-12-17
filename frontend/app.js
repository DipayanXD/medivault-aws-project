/**
 * MediVault — Internal Hospital Management, Automated Backup & Recovery System
 * Vanilla JavaScript client with Amazon Cognito SRP authentication, JWT Bearer calls,
 * and extensible RBAC (`ROLE_PERMISSIONS`) enforced server-side.
 * No mock datasets, no patient portal, no hardcoded secrets or credentials.
 */

// Configure your deployed AWS API Gateway & Amazon Cognito User Pool settings here:
const MEDIVAULT_CONFIG = {
  apiBaseUrl: "https://v5zi1c3ay8.execute-api.eu-north-1.amazonaws.com",
  cognitoRegion: "eu-north-1",
  cognitoUserPoolId: "eu-north-1_XXXXXXXXX",
  cognitoClientId: "YOUR_COGNITO_APP_CLIENT_ID",
};

const API_BASE_URL = MEDIVAULT_CONFIG.apiBaseUrl;

const MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024; // 2,097,152 bytes (strictly 2 MB)
const ALLOWED_EXTENSIONS = [".pdf", ".png", ".jpg", ".jpeg", ".txt", ".docx", ".xlsx"];
const OVERSIZE_ERROR_MESSAGE =
  "The file size is too large; it cannot be uploaded. Please reduce your file size to under 2 MB.";

// Extensible RBAC permission registry keyed by Cognito User Pool group names (UI convenience only; enforced in Lambda)
const ROLE_PERMISSIONS = {
  Doctor: new Set([
    "patients:view",
    "patients:create",
    "records:view",
    "records:upload",
    "prescriptions:view",
    "prescriptions:write",
  ]),
  Administrator: new Set([
    "patients:view",
    "patients:create",
    "patients:manage",
    "records:view",
    "records:upload",
    "prescriptions:view",
    "prescriptions:write",
    "backup:view",
    "backup:manage",
    "system:settings",
  ]),
};

const VIEW_CONFIG = {
  overview: { title: "Overview", permission: null },
  patients: { title: "Patients", permission: "patients:view" },
  prescriptions: { title: "Prescriptions", permission: "prescriptions:view" },
  records: { title: "Medical Records", permission: "records:view" },
  backup: { title: "Backup Management", permission: "backup:view" },
  history: { title: "Backup History", permission: "backup:view" },
  restore: { title: "Restore Files", permission: "backup:manage" },
  settings: { title: "System Settings", permission: "system:settings" },
};

const state = {
  role: null, // "Doctor" | "Administrator" | "Unassigned" | null
  groups: [], // Cognito groups from Access Token (UI convenience only)
  userEmail: "",
  cognitoUser: null,
  session: null,
  pendingChallengeUser: null,
  pendingRequiredAttributes: [],
  forgotPasswordEmail: "",
  activeView: "overview",
  searchQuery: "",
  selectedPatientId: null,
  editingPatientId: null,
  editingRxId: null,
  printRxId: null,
  selectedRecordFile: null,
  selectedRecordValid: false,
  backupCategoryFilter: "all",
  selectedRestoreKey: null,
  busy: {
    auth: false,
    upload: false,
    backup: false,
    patientSave: false,
    rxSave: false,
  },
  data: {
    patients: [],
    prescriptions: [],
    records: [],
    backupStatus: null,
  },
  notifications: [],
};

const dom = {
  // Auth Screen
  authScreen: document.getElementById("authScreen"),
  authSetupNotice: document.getElementById("authSetupNotice"),
  authBanner: document.getElementById("authBanner"),
  authSignInPanel: document.getElementById("authSignInPanel"),
  authSignInForm: document.getElementById("authSignInForm"),
  authEmailInput: document.getElementById("authEmailInput"),
  authPasswordInput: document.getElementById("authPasswordInput"),
  toggleAuthPasswordBtn: document.getElementById("toggleAuthPasswordBtn"),
  authSignInBtn: document.getElementById("authSignInBtn"),
  openForgotPasswordBtn: document.getElementById("openForgotPasswordBtn"),
  authNewPasswordPanel: document.getElementById("authNewPasswordPanel"),
  authNewPasswordForm: document.getElementById("authNewPasswordForm"),
  newPasswordEmailText: document.getElementById("newPasswordEmailText"),
  newPasswordRequiredAttrsContainer: document.getElementById("newPasswordRequiredAttrsContainer"),
  newPasswordInput: document.getElementById("newPasswordInput"),
  confirmNewPasswordInput: document.getElementById("confirmNewPasswordInput"),
  authNewPasswordBtn: document.getElementById("authNewPasswordBtn"),
  cancelNewPasswordBtn: document.getElementById("cancelNewPasswordBtn"),
  authForgotRequestPanel: document.getElementById("authForgotRequestPanel"),
  authForgotRequestForm: document.getElementById("authForgotRequestForm"),
  forgotEmailInput: document.getElementById("forgotEmailInput"),
  authForgotRequestBtn: document.getElementById("authForgotRequestBtn"),
  cancelForgotRequestBtn: document.getElementById("cancelForgotRequestBtn"),
  authForgotConfirmPanel: document.getElementById("authForgotConfirmPanel"),
  authForgotConfirmForm: document.getElementById("authForgotConfirmForm"),
  resetEmailText: document.getElementById("resetEmailText"),
  resetCodeInput: document.getElementById("resetCodeInput"),
  resetNewPasswordInput: document.getElementById("resetNewPasswordInput"),
  resetConfirmPasswordInput: document.getElementById("resetConfirmPasswordInput"),
  authForgotConfirmBtn: document.getElementById("authForgotConfirmBtn"),
  cancelForgotConfirmBtn: document.getElementById("cancelForgotConfirmBtn"),

  // App Shell
  appShell: document.getElementById("appShell"),
  sidebarBackdrop: document.getElementById("sidebarBackdrop"),
  sidebarCollapseBtn: document.getElementById("sidebarCollapseBtn"),
  sidebarCloseBtn: document.getElementById("sidebarCloseBtn"),
  mobileMenuBtn: document.getElementById("mobileMenuBtn"),
  brandHomeLink: document.getElementById("brandHomeLink"),
  adminNavSection: document.getElementById("adminNavSection"),
  navItems: Array.from(document.querySelectorAll(".nav-item[data-view]")),
  views: Array.from(document.querySelectorAll(".view")),
  roleHeaderBadge: document.getElementById("roleHeaderBadge"),
  userIdentityPill: document.getElementById("userIdentityPill"),
  userEmailDisplay: document.getElementById("userEmailDisplay"),
  logoutBtn: document.getElementById("logoutBtn"),
  pageTitle: document.getElementById("pageTitle"),
  globalSearchInput: document.getElementById("globalSearchInput"),
  awsStatusPill: document.getElementById("awsStatusPill"),
  awsStatusText: document.getElementById("awsStatusText"),
  notificationToggleBtn: document.getElementById("notificationToggleBtn"),
  notificationCount: document.getElementById("notificationCount"),
  notificationDrawer: document.getElementById("notificationDrawer"),
  notificationList: document.getElementById("notificationList"),
  clearNotificationsBtn: document.getElementById("clearNotificationsBtn"),
  setupNoticeBanner: document.getElementById("setupNoticeBanner"),
  connectionErrorBanner: document.getElementById("connectionErrorBanner"),
  connectionErrorMessage: document.getElementById("connectionErrorMessage"),
  retryConnectionBtn: document.getElementById("retryConnectionBtn"),

  // Overview (Doctor + Admin)
  overviewDoctorPanel: document.getElementById("overviewDoctorPanel"),
  overviewAdminPanel: document.getElementById("overviewAdminPanel"),
  docKpiPatients: document.getElementById("docKpiPatients"),
  docKpiRx: document.getElementById("docKpiRx"),
  docKpiRecords: document.getElementById("docKpiRecords"),
  docKpiAutoSave: document.getElementById("docKpiAutoSave"),
  docKpiAutoSaveSub: document.getElementById("docKpiAutoSaveSub"),
  quickNewPatientBtn: document.getElementById("quickNewPatientBtn"),
  quickWriteRxBtn: document.getElementById("quickWriteRxBtn"),
  quickUploadRecBtn: document.getElementById("quickUploadRecBtn"),
  docRecentPatientsBody: document.getElementById("docRecentPatientsBody"),
  docRecentRxBody: document.getElementById("docRecentRxBody"),

  admKpiTotalFiles: document.getElementById("admKpiTotalFiles"),
  admKpiFilesSub: document.getElementById("admKpiFilesSub"),
  admKpiStorage: document.getElementById("admKpiStorage"),
  admKpiStorageSub: document.getElementById("admKpiStorageSub"),
  admKpiLastBackup: document.getElementById("admKpiLastBackup"),
  admKpiLastBackupSub: document.getElementById("admKpiLastBackupSub"),
  admKpiNextBackup: document.getElementById("admKpiNextBackup"),
  admKpiNextBackupSub: document.getElementById("admKpiNextBackupSub"),
  admSystemBadge: document.getElementById("admSystemBadge"),
  admBucketPath: document.getElementById("admBucketPath"),
  admSyncSummary: document.getElementById("admSyncSummary"),
  admScheduleLabel: document.getElementById("admScheduleLabel"),
  admOverviewBackupBtn: document.getElementById("admOverviewBackupBtn"),
  admOverviewRefreshBtn: document.getElementById("admOverviewRefreshBtn"),
  admOverviewBackupFeedback: document.getElementById("admOverviewBackupFeedback"),
  admRecentFilesBody: document.getElementById("admRecentFilesBody"),
  admRecentTimeline: document.getElementById("admRecentTimeline"),

  // Patients
  openNewPatientModalBtn: document.getElementById("openNewPatientModalBtn"),
  patientsTableBody: document.getElementById("patientsTableBody"),
  patientDetailCard: document.getElementById("patientDetailCard"),
  detailPatientTitle: document.getElementById("detailPatientTitle"),
  detailPatientS3Key: document.getElementById("detailPatientS3Key"),
  detailAddRxBtn: document.getElementById("detailAddRxBtn"),
  detailUploadRecBtn: document.getElementById("detailUploadRecBtn"),
  detailAdminEditBtn: document.getElementById("detailAdminEditBtn"),
  detailAdminDeleteBtn: document.getElementById("detailAdminDeleteBtn"),
  detailCloseBtn: document.getElementById("detailCloseBtn"),
  patientDetailFeedback: document.getElementById("patientDetailFeedback"),
  detailMetaGrid: document.getElementById("detailMetaGrid"),
  detailRxBody: document.getElementById("detailRxBody"),
  detailRecordsBody: document.getElementById("detailRecordsBody"),

  // Patient Modal
  patientModalBackdrop: document.getElementById("patientModalBackdrop"),
  patientModalTitle: document.getElementById("patientModalTitle"),
  closePatientModalBtn: document.getElementById("closePatientModalBtn"),
  cancelPatientModalBtn: document.getElementById("cancelPatientModalBtn"),
  patientModalForm: document.getElementById("patientModalForm"),
  patFullNameInput: document.getElementById("patFullNameInput"),
  patMobileInput: document.getElementById("patMobileInput"),
  patAgeInput: document.getElementById("patAgeInput"),
  patGenderInput: document.getElementById("patGenderInput"),
  patBloodGroupInput: document.getElementById("patBloodGroupInput"),
  patDeptInput: document.getElementById("patDeptInput"),
  patNotesInput: document.getElementById("patNotesInput"),
  patientModalBanner: document.getElementById("patientModalBanner"),
  patientModalSubmitBtn: document.getElementById("patientModalSubmitBtn"),

  // Prescriptions
  rxEditorTitle: document.getElementById("rxEditorTitle"),
  rxCancelEditBtn: document.getElementById("rxCancelEditBtn"),
  rxForm: document.getElementById("rxForm"),
  rxPatientSelect: document.getElementById("rxPatientSelect"),
  rxDoctorInput: document.getElementById("rxDoctorInput"),
  rxDiagnosisInput: document.getElementById("rxDiagnosisInput"),
  rxFollowUpInput: document.getElementById("rxFollowUpInput"),
  addMedRowBtn: document.getElementById("addMedRowBtn"),
  medRowsContainer: document.getElementById("medRowsContainer"),
  rxInstructionsInput: document.getElementById("rxInstructionsInput"),
  rxComplaintsInput: document.getElementById("rxComplaintsInput"),
  rxInvestigationsInput: document.getElementById("rxInvestigationsInput"),
  rxBpInput: document.getElementById("rxBpInput"),
  rxPulseInput: document.getElementById("rxPulseInput"),
  rxTempInput: document.getElementById("rxTempInput"),
  rxWeightInput: document.getElementById("rxWeightInput"),
  downloadRxPdfBtn: document.getElementById("downloadRxPdfBtn"),
  downloadRxDocBtn: document.getElementById("downloadRxDocBtn"),
  rxFeedbackBanner: document.getElementById("rxFeedbackBanner"),
  rxSubmitBtn: document.getElementById("rxSubmitBtn"),
  filterRxPatient: document.getElementById("filterRxPatient"),
  prescriptionsTableBody: document.getElementById("prescriptionsTableBody"),

  // Print Modal
  rxPrintBackdrop: document.getElementById("rxPrintBackdrop"),
  closeRxPrintBtn: document.getElementById("closeRxPrintBtn"),
  doneRxPrintBtn: document.getElementById("doneRxPrintBtn"),
  printRxSheetBtn: document.getElementById("printRxSheetBtn"),
  rxPrintContent: document.getElementById("rxPrintContent"),

  // Medical Record Viewer Modal
  recordViewBackdrop: document.getElementById("recordViewBackdrop"),
  recordViewModalTitle: document.getElementById("recordViewModalTitle"),
  recordViewModalSubtitle: document.getElementById("recordViewModalSubtitle"),
  closeRecordViewBtn: document.getElementById("closeRecordViewBtn"),
  doneRecordViewBtn: document.getElementById("doneRecordViewBtn"),
  recordViewMetaGrid: document.getElementById("recordViewMetaGrid"),
  recordViewBanner: document.getElementById("recordViewBanner"),
  recordViewStage: document.getElementById("recordViewStage"),
  openRecordTabLink: document.getElementById("openRecordTabLink"),
  downloadRecordModalLink: document.getElementById("downloadRecordModalLink"),

  // Medical Records
  recordUploadForm: document.getElementById("recordUploadForm"),
  recordPatientSelect: document.getElementById("recordPatientSelect"),
  recordDepartmentSelect: document.getElementById("recordDepartmentSelect"),
  recordUploadedByInput: document.getElementById("recordUploadedByInput"),
  recordNotesInput: document.getElementById("recordNotesInput"),
  recordDropzone: document.getElementById("recordDropzone"),
  recordFileInput: document.getElementById("recordFileInput"),
  selectedRecordBar: document.getElementById("selectedRecordBar"),
  selectedRecordName: document.getElementById("selectedRecordName"),
  selectedRecordSizeBadge: document.getElementById("selectedRecordSizeBadge"),
  removeSelectedRecordBtn: document.getElementById("removeSelectedRecordBtn"),
  recordValidationBanner: document.getElementById("recordValidationBanner"),
  recordUploadSubmitBtn: document.getElementById("recordUploadSubmitBtn"),
  filterRecordsPatient: document.getElementById("filterRecordsPatient"),
  filterRecordsDept: document.getElementById("filterRecordsDept"),
  recordsTableBody: document.getElementById("recordsTableBody"),

  // Admin Backup, History, Restore & Settings Elements
  pipeEventBridge: document.getElementById("pipeEventBridge"),
  pipeEventBridgeState: document.getElementById("pipeEventBridgeState"),
  pipeSourceBucket: document.getElementById("pipeSourceBucket"),
  pipeSourceStats: document.getElementById("pipeSourceStats"),
  pipeBackupBucket: document.getElementById("pipeBackupBucket"),
  pipeBackupStats: document.getElementById("pipeBackupStats"),
  pipeSnsTopic: document.getElementById("pipeSnsTopic"),
  pipeSnsStatus: document.getElementById("pipeSnsStatus"),
  scheduleForm: document.getElementById("scheduleForm"),
  scheduleFeedbackBanner: document.getElementById("scheduleFeedbackBanner"),
  saveScheduleBtn: document.getElementById("saveScheduleBtn"),
  mgmtBackupNowBtn: document.getElementById("mgmtBackupNowBtn"),
  mgmtRefreshBtn: document.getElementById("mgmtRefreshBtn"),
  mgmtBackupFeedback: document.getElementById("mgmtBackupFeedback"),
  backupCategoryPills: document.getElementById("backupCategoryPills"),
  filterBackupSyncStatus: document.getElementById("filterBackupSyncStatus"),
  backupComparisonBody: document.getElementById("backupComparisonBody"),
  filterHistoryStatus: document.getElementById("filterHistoryStatus"),
  historyTableBody: document.getElementById("historyTableBody"),
  restoreCandidatesBody: document.getElementById("restoreCandidatesBody"),
  versionPanelTitle: document.getElementById("versionPanelTitle"),
  versionPanelSubtitle: document.getElementById("versionPanelSubtitle"),
  restoreFeedbackBanner: document.getElementById("restoreFeedbackBanner"),
  versionsTableBody: document.getElementById("versionsTableBody"),
  diagApiUrl: document.getElementById("diagApiUrl"),
  diagCognitoPool: document.getElementById("diagCognitoPool"),
  diagSignedInStaff: document.getElementById("diagSignedInStaff"),
  diagRegion: document.getElementById("diagRegion"),
  diagSourceBucket: document.getElementById("diagSourceBucket"),
  diagSourceVersioning: document.getElementById("diagSourceVersioning"),
  diagBackupBucket: document.getElementById("diagBackupBucket"),
  diagBackupVersioning: document.getElementById("diagBackupVersioning"),
  diagSchedule: document.getElementById("diagSchedule"),
  diagSnsTopic: document.getElementById("diagSnsTopic"),
  diagMaxUpload: document.getElementById("diagMaxUpload"),
};

/* ---------- Core Helpers & RBAC ---------- */
function hasPermission(permission) {
  if (!permission) return true;
  return state.groups.some((group) => ROLE_PERMISSIONS[group]?.has(permission));
}

function isPlaceholderConfig(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return true;
  const upper = trimmed.toUpperCase();
  return (
    upper.includes("XXXXXXXX") ||
    upper.includes("YOUR-") ||
    upper.startsWith("YOUR_") ||
    upper.startsWith("REPLACE_") ||
    upper.startsWith("<")
  );
}

function isApiConfigured() {
  return !isPlaceholderConfig(MEDIVAULT_CONFIG.apiBaseUrl);
}

function isCognitoConfigured() {
  const poolId = String(MEDIVAULT_CONFIG.cognitoUserPoolId || "").trim();
  const clientId = String(MEDIVAULT_CONFIG.cognitoClientId || "").trim();
  if (isPlaceholderConfig(poolId) || isPlaceholderConfig(clientId)) return false;
  return /^[\w-]+_[0-9a-zA-Z]+$/.test(poolId);
}

function getApiBase() {
  return String(MEDIVAULT_CONFIG.apiBaseUrl || "").trim().replace(/\/+$/, "");
}

function decodeJwtPayload(token) {
  if (!token || typeof token !== "string") return {};
  const parts = token.split(".");
  if (parts.length < 2) return {};
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    const decoded = JSON.parse(new TextDecoder().decode(bytes));
    return decoded && typeof decoded === "object" ? decoded : {};
  } catch {
    return {};
  }
}

function parseCognitoGroups(rawGroups) {
  if (!rawGroups) return [];
  if (Array.isArray(rawGroups)) {
    return rawGroups.map((g) => String(g).trim()).filter(Boolean);
  }
  const text = String(rawGroups).trim();
  if (!text || text === "[]") return [];
  if (text.startsWith("[") && text.endsWith("]")) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        return parsed.map((g) => String(g).trim()).filter(Boolean);
      }
    } catch {
      // Fallback for "[Doctor Administrator]" format
    }
    return text
      .slice(1, -1)
      .split(/[\s,]+/)
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ""))
      .filter(Boolean);
  }
  return text
    .split(/[\s,]+/)
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || "").trim());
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
  });
}

function getStatusPillClass(status) {
  const norm = String(status || "").toLowerCase();
  if (norm === "success" || norm === "backed up" || norm === "enabled") return "pill-success";
  if (norm === "pending") return "pill-pending";
  if (norm === "failed" || norm === "error") return "pill-error";
  if (norm === "restored" || norm === "retained in backup") return "pill-info";
  return "pill-neutral";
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
    if (!btn.dataset.originalHtml) btn.dataset.originalHtml = btn.innerHTML;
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

function addNotification(title, message) {
  state.notifications.unshift({
    title,
    message,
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
    dom.notificationList.innerHTML = '<li class="notification-empty">No session activity recorded yet.</li>';
    return;
  }
  dom.notificationList.innerHTML = state.notifications
    .map(
      (n) => `
      <li class="notification-item">
        <div class="notification-item-title">
          <span>${escapeHtml(n.title)}</span>
          <span class="notification-item-time">${escapeHtml(n.time)}</span>
        </div>
        <div class="notification-item-msg">${escapeHtml(n.message)}</div>
      </li>`
    )
    .join("");
}

function setAwsConnectionState(status, message = "") {
  dom.awsStatusPill.dataset.state = status;
  if (status === "connected") {
    dom.awsStatusText.textContent = "Connected";
    dom.setupNoticeBanner.classList.add("hidden");
    dom.connectionErrorBanner.classList.add("hidden");
  } else if (status === "unconfigured") {
    dom.awsStatusText.textContent = "Setup Required";
    dom.setupNoticeBanner.classList.remove("hidden");
    dom.connectionErrorBanner.classList.add("hidden");
  } else {
    dom.awsStatusText.textContent = "Error";
    dom.setupNoticeBanner.classList.add("hidden");
    dom.connectionErrorMessage.textContent = message || "Failed to reach Amazon API Gateway.";
    dom.connectionErrorBanner.classList.remove("hidden");
  }
}

function clearAuthStorage() {
  const wipePrefix = (store) => {
    try {
      const keys = [];
      for (let i = 0; i < store.length; i += 1) {
        const key = store.key(i);
        if (key && key.startsWith("CognitoIdentityServiceProvider.")) {
          keys.push(key);
        }
      }
      keys.forEach((key) => store.removeItem(key));
    } catch {
      // Ignore storage access errors in restricted frames
    }
  };
  wipePrefix(window.sessionStorage);
  wipePrefix(window.localStorage);
}

function getCognitoUserPool() {
  if (!isCognitoConfigured()) {
    throw new Error(
      "Cognito is not configured. Update MEDIVAULT_CONFIG in frontend/app.js with your User Pool ID and App Client ID."
    );
  }
  if (!window.AmazonCognitoIdentity?.CognitoUserPool) {
    throw new Error(
      "Amazon Cognito SDK failed to load from CDN. Check your internet connection and refresh the page."
    );
  }
  return new window.AmazonCognitoIdentity.CognitoUserPool({
    UserPoolId: MEDIVAULT_CONFIG.cognitoUserPoolId.trim(),
    ClientId: MEDIVAULT_CONFIG.cognitoClientId.trim(),
    Storage: window.sessionStorage,
  });
}

function createCognitoUser(email) {
  const pool = getCognitoUserPool();
  return new window.AmazonCognitoIdentity.CognitoUser({
    Username: String(email || "").trim().toLowerCase(),
    Pool: pool,
    Storage: window.sessionStorage,
  });
}

function formatCognitoError(err, context = "signin") {
  const code = err?.code || err?.name || "";
  const msg = String(err?.message || "");
  if (code === "NotAuthorizedException") {
    if (/disabled/i.test(msg)) return "This staff account has been disabled by an Administrator.";
    if (context === "forgot-confirm") return "Verification code is invalid or expired. Please request a new code.";
    return "Incorrect email or password.";
  }
  if (code === "UserNotFoundException") {
    return "No staff account found for this email. Contact your hospital administrator.";
  }
  if (code === "UserNotConfirmedException") {
    return "Your account is not confirmed yet. Contact your hospital administrator.";
  }
  if (code === "PasswordResetRequiredException") {
    return "Password reset required. Click 'Forgot password?' to set a new password.";
  }
  if (code === "InvalidPasswordException") {
    return msg || "Password does not satisfy the Cognito password policy.";
  }
  if (code === "CodeMismatchException") {
    return "Invalid verification code. Please check the code and try again.";
  }
  if (code === "ExpiredCodeException") {
    return "Verification code has expired. Please request a new code.";
  }
  if (code === "LimitExceededException" || code === "TooManyRequestsException") {
    return "Too many attempts. Please wait a moment and try again.";
  }
  return msg || "Authentication request failed. Please try again.";
}

function showAuthPanel(panelName) {
  dom.authSignInPanel.classList.toggle("hidden", panelName !== "signin");
  dom.authNewPasswordPanel.classList.toggle("hidden", panelName !== "new-password");
  dom.authForgotRequestPanel.classList.toggle("hidden", panelName !== "forgot-request");
  dom.authForgotConfirmPanel.classList.toggle("hidden", panelName !== "forgot-confirm");
}

function showAuthScreen({ panel = "signin", bannerType = null, bannerMessage = "" } = {}) {
  dom.appShell.classList.add("hidden");
  dom.authScreen.classList.remove("hidden");
  dom.appShell.classList.remove("mobile-nav-open");
  dom.patientModalBackdrop.classList.add("hidden");
  dom.rxPrintBackdrop.classList.add("hidden");
  dom.recordViewBackdrop.classList.add("hidden");
  dom.recordViewStage.innerHTML = "";
  dom.notificationDrawer.classList.add("hidden");
  dom.notificationToggleBtn.setAttribute("aria-expanded", "false");

  dom.authSetupNotice.classList.toggle("hidden", isCognitoConfigured());
  showAuthPanel(panel);

  if (bannerType && bannerMessage) {
    setBanner(dom.authBanner, bannerType, escapeHtml(bannerMessage));
  } else {
    hideBanner(dom.authBanner);
  }
}

function showDashboardShell() {
  dom.authScreen.classList.add("hidden");
  dom.appShell.classList.remove("hidden");
}

async function getValidAccessToken() {
  if (!state.session) return null;
  if (state.cognitoUser && typeof state.cognitoUser.getSession === "function") {
    return new Promise((resolve) => {
      state.cognitoUser.getSession((err, freshSession) => {
        if (err || !freshSession || !freshSession.isValid()) {
          resolve(null);
          return;
        }
        state.session = freshSession;
        const tokenObj = freshSession.getAccessToken?.();
        resolve(tokenObj?.getJwtToken ? tokenObj.getJwtToken() : null);
      });
    });
  }
  if (typeof state.session.isValid === "function" && !state.session.isValid()) {
    return null;
  }
  return state.session.getAccessToken?.().getJwtToken?.() || null;
}

async function apiRequest(path, options = {}) {
  const accessToken = await getValidAccessToken();
  if (!accessToken) {
    logoutUser({
      bannerType: "error",
      bannerMessage: "Your session has expired or is invalid. Please sign in again.",
    });
    const authErr = new Error("Session expired. Please sign in again.");
    authErr.status = 401;
    throw authErr;
  }

  const response = await fetch(`${getApiBase()}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
      ...(options.headers || {}),
    },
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
  if (response.status === 401) {
    if (state.session) {
      logoutUser({
        bannerType: "error",
        bannerMessage: data.error || "Session expired or unauthorized (HTTP 401). Please sign in again.",
      });
    }
    const err = new Error(data.error || "Unauthorized (HTTP 401)");
    err.status = 401;
    throw err;
  }
  if (!response.ok) {
    const err = new Error(data.error || `HTTP ${response.status} from API Gateway`);
    err.status = response.status;
    throw err;
  }
  return data;
}

/* ---------- Cognito Session & Navigation ---------- */
function applyAuthenticatedSession(cognitoUser, session, { isRestore = false } = {}) {
  state.cognitoUser = cognitoUser;
  state.session = session;
  state.pendingChallengeUser = null;
  state.pendingRequiredAttributes = [];

  // Read Access Token claims for UI convenience (tab visibility only; server enforces real auth)
  const accessTokenJwt = session.getAccessToken?.().getJwtToken?.() || "";
  const decodedAccess = decodeJwtPayload(accessTokenJwt);
  const accessPayload = Object.keys(decodedAccess).length
    ? decodedAccess
    : session.getAccessToken?.().payload || {};
  state.groups = parseCognitoGroups(accessPayload["cognito:groups"]);
  state.role = state.groups.includes("Administrator")
    ? "Administrator"
    : state.groups.includes("Doctor")
      ? "Doctor"
      : "Unassigned";

  // Read ID Token claims strictly for top-bar display only (never used for authorization)
  const idTokenJwt = session.getIdToken?.().getJwtToken?.() || "";
  const decodedId = decodeJwtPayload(idTokenJwt);
  const idPayload = Object.keys(decodedId).length
    ? decodedId
    : session.getIdToken?.().payload || {};
  const displayEmail =
    idPayload.email ||
    idPayload["cognito:username"] ||
    cognitoUser?.getUsername?.() ||
    "Authenticated Staff";
  const idGroups = parseCognitoGroups(idPayload["cognito:groups"]);
  const displayRole = idGroups.includes("Administrator")
    ? "Administrator"
    : idGroups.includes("Doctor")
      ? "Doctor"
      : "No Role Assigned";

  state.userEmail = displayEmail;
  dom.userEmailDisplay.textContent = displayEmail;
  dom.userIdentityPill.title = `${displayEmail} (${displayRole}) — read from ID token for display only`;
  dom.roleHeaderBadge.textContent = displayRole;
  dom.roleHeaderBadge.dataset.role =
    displayRole === "Administrator" ? "admin" : displayRole === "Doctor" ? "doctor" : "none";

  // Convenience UI hiding for non-admins (backend API Gateway + Lambda enforces real RBAC)
  dom.adminNavSection.classList.toggle("hidden", !hasPermission("backup:view"));

  // Clear password inputs so credentials never stay in DOM
  dom.authPasswordInput.value = "";
  dom.newPasswordInput.value = "";
  dom.confirmNewPasswordInput.value = "";
  dom.resetCodeInput.value = "";
  dom.resetNewPasswordInput.value = "";
  dom.resetConfirmPasswordInput.value = "";

  showDashboardShell();
  switchView("overview");
  renderAllViews();
  addNotification(
    isRestore ? "Session Restored" : "Signed In",
    `Authenticated as ${displayEmail} (${displayRole}).`
  );

  if (isApiConfigured()) {
    refreshAllData({ silent: true });
  } else {
    setAwsConnectionState("unconfigured");
  }
}

function logoutUser({ bannerType = null, bannerMessage = "" } = {}) {
  try {
    state.cognitoUser?.signOut?.();
  } catch {
    // Ignore SDK cleanup errors and clear storage directly
  }
  clearAuthStorage();

  state.cognitoUser = null;
  state.session = null;
  state.role = null;
  state.groups = [];
  state.userEmail = "";
  state.pendingChallengeUser = null;
  state.pendingRequiredAttributes = [];
  state.selectedPatientId = null;
  state.editingPatientId = null;
  state.editingRxId = null;
  state.printRxId = null;
  state.selectedRestoreKey = null;
  state.notifications = [];
  state.data = {
    patients: [],
    prescriptions: [],
    records: [],
    backupStatus: null,
  };

  dom.userEmailDisplay.textContent = "Not signed in";
  dom.roleHeaderBadge.textContent = "Doctor";
  dom.roleHeaderBadge.dataset.role = "none";
  dom.adminNavSection.classList.add("hidden");
  dom.authPasswordInput.value = "";

  renderNotifications();
  renderAllViews();
  showAuthScreen({ panel: "signin", bannerType, bannerMessage });
}

function restoreExistingSession() {
  if (!isCognitoConfigured()) {
    showAuthScreen({ panel: "signin" });
    return;
  }
  if (!window.AmazonCognitoIdentity?.CognitoUserPool) {
    showAuthScreen({
      panel: "signin",
      bannerType: "error",
      bannerMessage: "Amazon Cognito SDK failed to load from CDN. Check your network and refresh.",
    });
    return;
  }

  let currentUser = null;
  try {
    const pool = getCognitoUserPool();
    currentUser = pool.getCurrentUser();
  } catch {
    clearAuthStorage();
    showAuthScreen({ panel: "signin" });
    return;
  }

  if (!currentUser) {
    showAuthScreen({ panel: "signin" });
    return;
  }

  currentUser.getSession((err, session) => {
    if (err || !session || !session.isValid()) {
      clearAuthStorage();
      showAuthScreen({ panel: "signin" });
      return;
    }
    applyAuthenticatedSession(currentUser, session, { isRestore: true });
  });
}

function switchView(viewName) {
  const cfg = VIEW_CONFIG[viewName];
  if (!cfg) return;
  if (cfg.permission && !hasPermission(cfg.permission)) {
    addNotification("Access Denied (RBAC)", `View '${cfg.title}' requires Administrator role.`);
    viewName = "overview";
  }
  state.activeView = viewName;
  dom.pageTitle.textContent = VIEW_CONFIG[viewName].title;
  dom.navItems.forEach((btn) => btn.classList.toggle("active", btn.dataset.view === viewName));
  dom.views.forEach((sec) => sec.classList.toggle("active", sec.id === `view-${viewName}`));
  dom.appShell.classList.remove("mobile-nav-open");
}

/* ---------- Live Data Loading ---------- */
async function refreshAllData({ silent = false } = {}) {
  if (!state.session) return;
  if (!isApiConfigured()) {
    setAwsConnectionState("unconfigured");
    renderAllViews();
    return;
  }

  try {
    const requests = [
      apiRequest("/patients"),
      apiRequest("/prescriptions"),
      apiRequest("/records"),
    ];
    if (hasPermission("backup:view")) {
      requests.push(apiRequest("/backup/status"));
    }

    const [patRes, rxRes, recRes, bkpRes] = await Promise.all(requests);
    state.data.patients = Array.isArray(patRes.patients) ? patRes.patients : [];
    state.data.prescriptions = Array.isArray(rxRes.prescriptions) ? rxRes.prescriptions : [];
    state.data.records = Array.isArray(recRes.records) ? recRes.records : [];
    state.data.backupStatus = bkpRes || null;

    setAwsConnectionState("connected");
    renderAllViews();
    if (!silent) {
      addNotification(
        "AWS Synced",
        `Loaded ${state.data.patients.length} patient(s), ${state.data.prescriptions.length} Rx, and ${state.data.records.length} record(s).`
      );
    }
  } catch (err) {
    if (err.status === 401) return;
    setAwsConnectionState("error", err.message);
    renderAllViews();
    addNotification("AWS Sync Error", err.message);
  }
}

/* ---------- Render Views ---------- */
function renderAllViews() {
  populatePatientDropdowns();
  renderOverview();
  renderPatientsView();
  renderPrescriptionsView();
  renderRecordsView();
  if (hasPermission("backup:view")) {
    renderAdminBackupViews();
  }
}

function populatePatientDropdowns() {
  const patients = state.data.patients;
  const optionHtml = patients
    .map((p) => `<option value="${escapeHtml(p.patientId)}">${escapeHtml(p.patientId)} — ${escapeHtml(p.fullName)}</option>`)
    .join("");

  const syncSelect = (sel, defaultLabel) => {
    const prev = sel.value;
    sel.innerHTML = `<option value="">${escapeHtml(defaultLabel)}</option>${optionHtml}`;
    if (prev && patients.some((p) => p.patientId === prev)) sel.value = prev;
  };
  const syncFilterSelect = (sel) => {
    const prev = sel.value || "all";
    sel.innerHTML = `<option value="all">All Patients</option>${optionHtml}`;
    if (prev === "all" || patients.some((p) => p.patientId === prev)) sel.value = prev;
  };

  syncSelect(dom.rxPatientSelect, "Select a patient...");
  syncSelect(dom.recordPatientSelect, "Select a patient...");
  syncFilterSelect(dom.filterRxPatient);
  syncFilterSelect(dom.filterRecordsPatient);
}

function renderOverview() {
  const isAdmin = hasPermission("backup:view");
  dom.overviewDoctorPanel.classList.toggle("hidden", isAdmin);
  dom.overviewAdminPanel.classList.toggle("hidden", !isAdmin);

  if (!isAdmin) {
    dom.docKpiPatients.textContent = String(state.data.patients.length);
    dom.docKpiRx.textContent = String(state.data.prescriptions.length);
    dom.docKpiRecords.textContent = String(state.data.records.length);
    dom.docKpiAutoSave.textContent = isApiConfigured() ? "Active (Source S3)" : "Awaiting API";
    dom.docKpiAutoSaveSub.textContent = isApiConfigured()
      ? "Writes auto-sync to input/"
      : "Configure API_BASE_URL";

    const q = state.searchQuery.trim().toLowerCase();
    const recentPats = state.data.patients
      .filter((p) => !q || `${p.patientId} ${p.fullName} ${p.department}`.toLowerCase().includes(q))
      .slice(0, 5);
    dom.docRecentPatientsBody.innerHTML = recentPats.length
      ? recentPats
          .map(
            (p) => `
          <tr>
            <td class="mono">${escapeHtml(p.patientId)}</td>
            <td>${escapeHtml(p.fullName)}</td>
            <td>${escapeHtml(p.department)}</td>
            <td>${escapeHtml(p.recordsCount ?? 0)} / ${escapeHtml(p.prescriptionsCount ?? 0)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="4" class="empty-cell">${isApiConfigured() ? "No patients yet." : "Connect API Gateway to view patients."}</td></tr>`;

    const recentRx = state.data.prescriptions
      .filter((r) => !q || `${r.prescriptionId} ${r.patientName} ${r.diagnosis}`.toLowerCase().includes(q))
      .slice(0, 5);
    dom.docRecentRxBody.innerHTML = recentRx.length
      ? recentRx
          .map(
            (r) => `
          <tr>
            <td class="mono">${escapeHtml(r.prescriptionId)}</td>
            <td>${escapeHtml(r.patientName || r.patientId)}</td>
            <td>${escapeHtml(r.diagnosis)}</td>
            <td>${escapeHtml(r.doctorName)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="4" class="empty-cell">${isApiConfigured() ? "No prescriptions yet." : "Connect API Gateway to view Rx."}</td></tr>`;
  } else {
    renderAdminOverview();
  }
}

/* ---------- Administrator Overview, Backup, History, Restore & Settings ---------- */
function renderAdminOverview() {
  const statusData = state.data.backupStatus;
  const summary = statusData?.summary;
  const aws = statusData?.awsInfo;
  const configured = isApiConfigured();

  if (!configured || !summary) {
    dom.admKpiTotalFiles.textContent = "0";
    dom.admKpiFilesSub.textContent = configured ? "Loading..." : "Awaiting AWS connection";
    dom.admKpiStorage.textContent = "0 B";
    dom.admKpiStorageSub.textContent = "Source + Backup S3";
    dom.admKpiLastBackup.textContent = "Never";
    dom.admKpiLastBackupSub.textContent = "No completed run yet";
    dom.admKpiNextBackup.textContent = "Unscheduled";
    dom.admKpiNextBackupSub.textContent = "EventBridge Schedule";
    dom.admSystemBadge.className = "status-pill pill-neutral";
    dom.admSystemBadge.textContent = configured ? "Disconnected" : "Setup Required";
    dom.admBucketPath.textContent = "input/ \u2192 output/";
    dom.admSyncSummary.textContent = "0 backed up \u2022 0 pending";
    dom.admScheduleLabel.textContent = "Every 5 Minutes (Testing)";
  } else {
    dom.admKpiTotalFiles.textContent = String(summary.totalFiles ?? 0);
    dom.admKpiFilesSub.textContent = `${summary.sourceCount ?? 0} source \u2022 ${summary.retainedCount ?? 0} retained`;
    dom.admKpiStorage.textContent = formatBytes(summary.totalStorageBytes ?? 0);
    dom.admKpiStorageSub.textContent = `Source ${formatBytes(summary.sourceStorageBytes ?? 0)} \u2022 Backup ${formatBytes(summary.backupStorageBytes ?? 0)}`;
    dom.admKpiLastBackup.textContent = summary.lastSuccessfulBackup
      ? formatTimestamp(summary.lastSuccessfulBackup)
      : "Never";
    dom.admKpiLastBackupSub.textContent = summary.lastSuccessfulBackup
      ? `${summary.backupCount ?? 0} object(s) in output/`
      : "Click Backup Now to run";
    dom.admKpiNextBackup.textContent = summary.nextScheduledBackup
      ? formatTimestamp(summary.nextScheduledBackup)
      : "Active";
    dom.admKpiNextBackupSub.textContent = summary.activeSchedule || "EventBridge";

    const hasPending = (summary.pendingCount ?? 0) > 0;
    dom.admSystemBadge.className = `status-pill ${hasPending ? "pill-pending" : "pill-success"}`;
    dom.admSystemBadge.textContent = hasPending ? `${summary.pendingCount} Pending Backup` : "All Synced";
    dom.admBucketPath.textContent = aws
      ? `s3://${aws.sourceBucket}/${aws.sourcePrefix} \u2192 s3://${aws.backupBucket}/${aws.backupPrefix}`
      : "input/ \u2192 output/";
    dom.admSyncSummary.textContent = `${summary.syncedCount ?? 0} backed up \u2022 ${summary.pendingCount ?? 0} pending`;
    dom.admScheduleLabel.textContent = summary.activeSchedule || "Unconfigured";
  }

  const q = state.searchQuery.trim().toLowerCase();
  const files = (statusData?.files || [])
    .filter((f) => !q || `${f.relativeKey} ${f.category} ${f.patientId}`.toLowerCase().includes(q))
    .slice(0, 6);

  dom.admRecentFilesBody.innerHTML = files.length
    ? files
        .map(
          (f) => `
        <tr>
          <td class="mono">${escapeHtml(f.relativeKey)}</td>
          <td>${escapeHtml(f.category)}</td>
          <td>${escapeHtml(formatBytes(f.sizeBytes))}</td>
          <td><span class="status-pill ${getStatusPillClass(f.backupStatus)}">${escapeHtml(f.backupStatus)}</span></td>
        </tr>`
        )
        .join("")
    : `<tr><td colspan="4" class="empty-cell">${configured ? "No objects in Source S3 yet." : "Connect API Gateway to inspect S3 objects."}</td></tr>`;

  const history = (statusData?.history || []).slice(0, 5);
  dom.admRecentTimeline.innerHTML = history.length
    ? history
        .map(
          (item) => `
        <li class="timeline-item">
          <div class="timeline-main">
            <strong>${escapeHtml(item.operation || "Backup")} (${escapeHtml(item.triggerType || "Automated")})</strong>
            <span>${escapeHtml(item.details || `${item.filesCopied ?? 0} object(s) processed`)}</span>
            <div class="timeline-time">${escapeHtml(formatTimestamp(item.timestamp))}</div>
          </div>
          <span class="status-pill ${getStatusPillClass(item.status)}">${escapeHtml(item.status)}</span>
        </li>`
        )
        .join("")
    : '<li class="timeline-empty">No backup or restore runs recorded yet.</li>';
}

function renderAdminBackupViews() {
  const statusData = state.data.backupStatus;
  const summary = statusData?.summary;
  const aws = statusData?.awsInfo;
  const settings = statusData?.settings;

  // Sync schedule radio selection
  if (settings?.frequency) {
    const radio = dom.scheduleForm.querySelector(`input[name="scheduleFrequency"][value="${settings.frequency}"]`);
    if (radio) radio.checked = true;
  }

  // Pipeline diagram
  dom.pipeEventBridge.textContent = settings?.scheduleExpression || "rate(5 minutes)";
  dom.pipeEventBridgeState.textContent = settings?.eventBridgeRuleName
    ? `${settings.eventBridgeRuleName} (${settings.eventBridgeRuleState || "ENABLED"})`
    : "Rule state: Not configured";
  dom.pipeSourceBucket.textContent = aws?.sourceBucket || "Unconfigured";
  dom.pipeSourceStats.textContent = `${summary?.sourceCount ?? 0} objects`;
  dom.pipeBackupBucket.textContent = aws?.backupBucket || "Unconfigured";
  dom.pipeBackupStats.textContent = `${summary?.backupCount ?? 0} objects \u2022 Versioning: ${aws?.backupVersioning || "Unknown"}`;
  dom.pipeSnsTopic.textContent = aws?.snsTopicName || "BackupAlerts";
  dom.pipeSnsStatus.textContent = aws?.snsConfigured ? "SNS Email Alerts Active" : "SNS Unconfigured";

  // Source vs Backup Comparison Table (3 categories)
  const q = state.searchQuery.trim().toLowerCase();
  const catFilter = state.backupCategoryFilter;
  const syncFilter = dom.filterBackupSyncStatus.value || "all";
  const allSourceFiles = statusData?.files || [];
  const filteredFiles = allSourceFiles.filter((f) => {
    const matchCat = catFilter === "all" || f.category === catFilter;
    const matchSync = syncFilter === "all" || f.backupStatus === syncFilter;
    const matchSearch = !q || `${f.relativeKey} ${f.category} ${f.patientId}`.toLowerCase().includes(q);
    return matchCat && matchSync && matchSearch;
  });

  dom.backupComparisonBody.innerHTML = filteredFiles.length
    ? filteredFiles
        .map(
          (f) => `
        <tr>
          <td class="mono">${escapeHtml(f.relativeKey)}</td>
          <td>${escapeHtml(f.category)}</td>
          <td class="mono">${escapeHtml(f.patientId || "—")}</td>
          <td>${escapeHtml(formatBytes(f.sizeBytes))}</td>
          <td>${escapeHtml(formatTimestamp(f.lastModified))}</td>
          <td>${escapeHtml(formatTimestamp(f.lastBackedUpAt))}</td>
          <td><span class="status-pill ${getStatusPillClass(f.backupStatus)}">${escapeHtml(f.backupStatus)}</span></td>
          <td>
            ${
              f.inBackup
                ? `<button type="button" class="btn btn-secondary btn-sm" data-inspect-versions="${escapeHtml(f.relativeKey)}">Versions</button>`
                : '<span class="muted-text">Pending</span>'
            }
          </td>
        </tr>`
        )
        .join("")
    : `<tr><td colspan="8" class="empty-cell">${isApiConfigured() ? "No matching S3 objects found." : "Connect API Gateway and switch to Admin to inspect Source vs. Backup S3 objects."}</td></tr>`;

  // Backup History Table
  const histFilter = dom.filterHistoryStatus.value || "all";
  const historyRows = (statusData?.history || []).filter((entry) => {
    const matchStatus = histFilter === "all" || entry.status === histFilter;
    const blob = `${entry.operation || ""} ${entry.triggerType || ""} ${entry.details || ""} ${entry.snsMessageId || ""} ${entry.error || ""}`.toLowerCase();
    return matchStatus && (!q || blob.includes(q));
  });

  dom.historyTableBody.innerHTML = historyRows.length
    ? historyRows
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
        .join("")
    : '<tr><td colspan="8" class="empty-cell">No matching backup or restore history entries.</td></tr>';

  // Restore Candidates (Backed up + Retained Backup-Only)
  const backedUp = (statusData?.files || []).filter((f) => f.inBackup);
  const retained = statusData?.retainedBackups || [];
  const candidates = [
    ...retained.map((item) => ({ ...item, sourceState: "Deleted from Source (Retained)" })),
    ...backedUp.map((item) => ({ ...item, sourceState: "Present in Source & Backup" })),
  ].filter((item) => !q || `${item.relativeKey} ${item.category} ${item.patientId}`.toLowerCase().includes(q));

  dom.restoreCandidatesBody.innerHTML = candidates.length
    ? candidates
        .map(
          (item) => `
        <tr>
          <td class="mono">${escapeHtml(item.relativeKey)}</td>
          <td>${escapeHtml(item.category)}</td>
          <td>${escapeHtml(formatBytes(item.sizeBytes))}</td>
          <td><span class="status-pill ${item.inSource ? "pill-success" : "pill-info"}">${escapeHtml(item.sourceState)}</span></td>
          <td>
            <button type="button" class="btn btn-secondary btn-sm" data-load-versions="${escapeHtml(item.relativeKey)}">View Versions</button>
          </td>
        </tr>`
        )
        .join("")
    : '<tr><td colspan="5" class="empty-cell">No backed-up objects available in Backup S3 yet.</td></tr>';

  // System Settings Diagnostics
  dom.diagApiUrl.textContent = isApiConfigured() ? getApiBase() : "Unconfigured placeholder (update frontend/app.js)";
  dom.diagCognitoPool.textContent = isCognitoConfigured()
    ? `${MEDIVAULT_CONFIG.cognitoUserPoolId} (${MEDIVAULT_CONFIG.cognitoRegion})`
    : "Unconfigured placeholder (update frontend/app.js)";
  dom.diagSignedInStaff.textContent = state.userEmail
    ? `${state.userEmail} (${state.role || "Unassigned"})`
    : "—";
  dom.diagRegion.textContent = aws?.region || "—";
  dom.diagSourceBucket.textContent = aws ? `${aws.sourceBucket} (${aws.sourcePrefix})` : "—";
  dom.diagSourceVersioning.innerHTML = aws
    ? `<span class="status-pill ${getStatusPillClass(aws.sourceVersioning)}">${escapeHtml(aws.sourceVersioning)}</span>`
    : "—";
  dom.diagBackupBucket.textContent = aws ? `${aws.backupBucket} (${aws.backupPrefix})` : "—";
  dom.diagBackupVersioning.innerHTML = aws
    ? `<span class="status-pill ${getStatusPillClass(aws.backupVersioning)}">${escapeHtml(aws.backupVersioning)}</span>`
    : "—";
  dom.diagSchedule.textContent = settings ? `${settings.label || "Active"} (${settings.scheduleExpression || "N/A"})` : "—";
  dom.diagSnsTopic.textContent = aws?.snsTopicName || "—";
  dom.diagMaxUpload.textContent = `${formatBytes(aws?.maxFileSizeBytes || MAX_FILE_SIZE_BYTES)} (${(aws?.maxFileSizeBytes || MAX_FILE_SIZE_BYTES).toLocaleString()} bytes)`;
}

async function triggerManualBackup(feedbackEl, triggerBtn) {
  if (state.busy.backup || !hasPermission("backup:manage")) return;

  if (!isApiConfigured()) {
    const msg = "Configure MEDIVAULT_CONFIG.apiBaseUrl in frontend/app.js first.";
    if (feedbackEl === dom.admOverviewBackupFeedback) {
      feedbackEl.className = "inline-feedback error";
      feedbackEl.textContent = msg;
      feedbackEl.classList.remove("hidden");
    } else {
      setBanner(feedbackEl, "warning", escapeHtml(msg));
    }
    return;
  }

  state.busy.backup = true;
  setButtonLoading(triggerBtn, true, "Running Backup...");
  try {
    const res = await apiRequest("/backup", { method: "POST", body: "{}" });
    const summaryMsg = `Backup succeeded: ${res.filesCopied ?? 0} object(s) (${formatBytes(res.totalBytesCopied ?? 0)}) in ${res.durationMs ?? 0} ms.${res.snsMessageId ? ` SNS ID: ${res.snsMessageId}` : ""}`;
    if (feedbackEl === dom.admOverviewBackupFeedback) {
      feedbackEl.className = "inline-feedback success";
      feedbackEl.textContent = summaryMsg;
      feedbackEl.classList.remove("hidden");
    } else {
      setBanner(feedbackEl, "success", escapeHtml(summaryMsg));
    }
    addNotification("Backup Completed", summaryMsg);
    await refreshAllData({ silent: true });
  } catch (err) {
    if (err.status === 401) return;
    if (feedbackEl === dom.admOverviewBackupFeedback) {
      feedbackEl.className = "inline-feedback error";
      feedbackEl.textContent = err.message;
      feedbackEl.classList.remove("hidden");
    } else {
      setBanner(feedbackEl, "error", escapeHtml(err.message));
    }
    addNotification("Backup Failed", err.message);
    await refreshAllData({ silent: true });
  } finally {
    state.busy.backup = false;
    setButtonLoading(triggerBtn, false);
  }
}

async function handleScheduleSubmit(event) {
  event.preventDefault();
  if (!hasPermission("backup:manage")) return;
  if (!isApiConfigured()) {
    setBanner(dom.scheduleFeedbackBanner, "warning", "Configure <code>MEDIVAULT_CONFIG.apiBaseUrl</code> in <code>frontend/app.js</code> first.");
    return;
  }

  const checked = dom.scheduleForm.querySelector('input[name="scheduleFrequency"]:checked');
  const frequency = checked ? checked.value : "testing_5min";
  setButtonLoading(dom.saveScheduleBtn, true, "Saving...");
  try {
    const res = await apiRequest("/schedule", {
      method: "POST",
      body: JSON.stringify({ frequency }),
    });
    const type = res.warning ? "warning" : "success";
    setBanner(dom.scheduleFeedbackBanner, type, escapeHtml(res.warning ? `${res.message} ${res.warning}` : res.message));
    addNotification("Schedule Updated", res.message);
    await refreshAllData({ silent: true });
  } catch (err) {
    setBanner(dom.scheduleFeedbackBanner, "error", escapeHtml(err.message));
    addNotification("Schedule Error", err.message);
  } finally {
    setButtonLoading(dom.saveScheduleBtn, false);
  }
}

async function loadVersionsForKey(relativeKey) {
  if (!hasPermission("backup:manage")) return;
  if (!isApiConfigured()) {
    setBanner(dom.restoreFeedbackBanner, "warning", "Configure API_BASE_URL first to load S3 versions.");
    return;
  }

  state.selectedRestoreKey = relativeKey;
  dom.versionPanelTitle.textContent = `Versions: ${relativeKey}`;
  dom.versionPanelSubtitle.textContent = "Querying Amazon S3 Object Versions in Backup S3...";
  dom.versionsTableBody.innerHTML = '<tr><td colspan="5" class="empty-cell">Loading S3 versions...</td></tr>';
  hideBanner(dom.restoreFeedbackBanner);

  try {
    const res = await apiRequest(`/versions?key=${encodeURIComponent(relativeKey)}`);
    const versions = Array.isArray(res.versions) ? res.versions : [];
    dom.versionPanelSubtitle.textContent = `${versions.length} version(s) at s3://${res.bucket}/${res.backupKey}`;

    dom.versionsTableBody.innerHTML = versions.length
      ? versions
          .map(
            (v) => `
          <tr>
            <td class="mono">${escapeHtml(v.versionId || "null")}</td>
            <td>${escapeHtml(formatTimestamp(v.lastModified))}</td>
            <td>${escapeHtml(formatBytes(v.sizeBytes))}</td>
            <td>${v.isLatest ? '<span class="status-pill pill-success">Latest</span>' : '<span class="status-pill pill-neutral">Previous</span>'}</td>
            <td>
              <button
                type="button"
                class="btn btn-primary btn-sm"
                data-restore-key="${escapeHtml(res.relativeKey)}"
                data-restore-version="${escapeHtml(v.versionId || "latest")}"
              >
                Restore Version
              </button>
            </td>
          </tr>`
          )
          .join("")
      : '<tr><td colspan="5" class="empty-cell">No S3 versions found for this key.</td></tr>';
  } catch (err) {
    dom.versionPanelSubtitle.textContent = "Unable to inspect S3 versions.";
    dom.versionsTableBody.innerHTML = `<tr><td colspan="5" class="empty-cell">${escapeHtml(err.message)}</td></tr>`;
    setBanner(dom.restoreFeedbackBanner, "error", escapeHtml(err.message));
  }
}

async function restoreObjectVersion(relativeKey, versionId, btnEl) {
  if (!hasPermission("backup:manage")) return;
  setButtonLoading(btnEl, true, "Restoring...");
  try {
    const res = await apiRequest("/restore", {
      method: "POST",
      body: JSON.stringify({ relativeKey, versionId }),
    });
    const msg = `Restored <code>${escapeHtml(res.relativeKey)}</code> (Backup Version: <code>${escapeHtml(res.restoredFromVersionId)}</code>) into Source S3 <code>${escapeHtml(res.sourceKey)}</code>.${res.snsMessageId ? ` SNS Alert ID: <code>${escapeHtml(res.snsMessageId)}</code>` : ""}`;
    setBanner(dom.restoreFeedbackBanner, "success", msg);
    addNotification("Data Restored", `${res.relativeKey} restored to Source S3 (${res.sourceKey}).`);
    await refreshAllData({ silent: true });
    await loadVersionsForKey(relativeKey);
  } catch (err) {
    setBanner(dom.restoreFeedbackBanner, "error", escapeHtml(err.message));
    addNotification("Restore Failed", err.message);
    setButtonLoading(btnEl, false);
  }
}

function bindAdminBackupEvents() {
  dom.admOverviewBackupBtn.addEventListener("click", () =>
    triggerManualBackup(dom.admOverviewBackupFeedback, dom.admOverviewBackupBtn)
  );
  dom.admOverviewRefreshBtn.addEventListener("click", () => refreshAllData());
  dom.mgmtBackupNowBtn.addEventListener("click", () =>
    triggerManualBackup(dom.mgmtBackupFeedback, dom.mgmtBackupNowBtn)
  );
  dom.mgmtRefreshBtn.addEventListener("click", () => refreshAllData());
  dom.scheduleForm.addEventListener("submit", handleScheduleSubmit);

  dom.backupCategoryPills.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-category]");
    if (!btn) return;
    state.backupCategoryFilter = btn.dataset.category;
    dom.backupCategoryPills.querySelectorAll(".filter-pill-btn").forEach((pill) => {
      pill.classList.toggle("active", pill.dataset.category === state.backupCategoryFilter);
    });
    renderAdminBackupViews();
  });
  dom.filterBackupSyncStatus.addEventListener("change", renderAdminBackupViews);
  dom.filterHistoryStatus.addEventListener("change", renderAdminBackupViews);

  dom.backupComparisonBody.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-inspect-versions]");
    if (!btn) return;
    switchView("restore");
    loadVersionsForKey(btn.dataset.inspectVersions);
  });
  dom.restoreCandidatesBody.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-load-versions]");
    if (!btn) return;
    loadVersionsForKey(btn.dataset.loadVersions);
  });
  dom.versionsTableBody.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-restore-key]");
    if (!btn) return;
    restoreObjectVersion(btn.dataset.restoreKey, btn.dataset.restoreVersion, btn);
  });
}

function renderPatientsView() {
  const q = state.searchQuery.trim().toLowerCase();
  const filtered = state.data.patients.filter(
    (p) =>
      !q ||
      `${p.patientId} ${p.fullName} ${p.mobileNumber} ${p.department}`.toLowerCase().includes(q)
  );

  dom.patientsTableBody.innerHTML = filtered.length
    ? filtered
        .map(
          (p) => `
        <tr>
          <td class="mono">${escapeHtml(p.patientId)}</td>
          <td><strong>${escapeHtml(p.fullName)}</strong></td>
          <td class="mono">${escapeHtml(p.mobileNumber)}</td>
          <td>${escapeHtml(p.age || "—")} / ${escapeHtml(p.gender || "—")}</td>
          <td>${escapeHtml(p.department || "General")}</td>
          <td>${escapeHtml(p.recordsCount ?? 0)} rec &bull; ${escapeHtml(p.prescriptionsCount ?? 0)} rx</td>
          <td>
            <button type="button" class="btn btn-secondary btn-sm" data-open-patient="${escapeHtml(p.patientId)}">Open Profile</button>
          </td>
        </tr>`
        )
        .join("")
    : `<tr><td colspan="7" class="empty-cell">${isApiConfigured() ? "No matching patient profiles in Source S3." : "Connect API Gateway to create and view patients."}</td></tr>`;

  renderPatientDetailCard();
}

function renderPatientDetailCard() {
  if (!state.selectedPatientId) {
    dom.patientDetailCard.classList.add("hidden");
    return;
  }
  const patient = state.data.patients.find((p) => p.patientId === state.selectedPatientId);
  if (!patient) {
    state.selectedPatientId = null;
    dom.patientDetailCard.classList.add("hidden");
    return;
  }

  dom.patientDetailCard.classList.remove("hidden");
  dom.detailPatientTitle.textContent = `${patient.fullName} (${patient.patientId})`;
  dom.detailPatientS3Key.textContent = patient.s3Key || `input/patients/${patient.patientId}.json`;

  const canManage = hasPermission("patients:manage");
  dom.detailAdminEditBtn.classList.toggle("hidden", !canManage);
  dom.detailAdminDeleteBtn.classList.toggle("hidden", !canManage);

  dom.detailMetaGrid.innerHTML = `
    <div class="meta-item"><span class="meta-label">Mobile</span><span class="meta-value mono">${escapeHtml(patient.mobileNumber)}</span></div>
    <div class="meta-item"><span class="meta-label">Age / Gender</span><span class="meta-value">${escapeHtml(patient.age || "—")} / ${escapeHtml(patient.gender || "—")}</span></div>
    <div class="meta-item"><span class="meta-label">Blood Group</span><span class="meta-value">${escapeHtml(patient.bloodGroup || "Unknown")}</span></div>
    <div class="meta-item"><span class="meta-label">Department</span><span class="meta-value">${escapeHtml(patient.department || "General")}</span></div>
    <div class="meta-item" style="grid-column:1/-1;"><span class="meta-label">Clinical Notes</span><span class="meta-value">${escapeHtml(patient.notes || "No clinical notes recorded.")}</span></div>
  `;

  const patRx = state.data.prescriptions.filter((r) => r.patientId === patient.patientId);
  dom.detailRxBody.innerHTML = patRx.length
    ? patRx
        .map(
          (rx) => `
        <tr>
          <td class="mono">${escapeHtml(rx.prescriptionId)}</td>
          <td>${escapeHtml(rx.diagnosis)}</td>
          <td>${escapeHtml(rx.doctorName)}</td>
          <td>
            <div class="row-actions">
              <button type="button" class="btn btn-ghost btn-sm" data-edit-rx="${escapeHtml(rx.prescriptionId)}">Edit</button>
              <button type="button" class="btn btn-ghost btn-sm" data-print-rx="${escapeHtml(rx.prescriptionId)}">View / Print</button>
              <button type="button" class="btn btn-ghost btn-sm" data-pdf-rx="${escapeHtml(rx.prescriptionId)}">PDF</button>
              <button type="button" class="btn btn-ghost btn-sm" data-doc-rx="${escapeHtml(rx.prescriptionId)}">DOC</button>
            </div>
          </td>
        </tr>`
        )
        .join("")
    : '<tr><td colspan="4" class="empty-cell">No prescriptions yet.</td></tr>';

  const patRecs = state.data.records.filter((r) => r.patientId === patient.patientId);
  dom.detailRecordsBody.innerHTML = patRecs.length
    ? patRecs
        .map((rec) => {
          const recKey = rec.relativeKey || rec.s3Key || "";
          return `
        <tr>
          <td class="mono">${escapeHtml(rec.fileName)}</td>
          <td>${escapeHtml(rec.department)}</td>
          <td>${escapeHtml(formatBytes(rec.sizeBytes))}</td>
          <td>
            <div class="row-actions">
              <button type="button" class="btn btn-ghost btn-sm" data-view-record="${escapeHtml(recKey)}">View</button>
              <button type="button" class="btn btn-ghost btn-sm" data-download-record="${escapeHtml(recKey)}">Download</button>
            </div>
          </td>
        </tr>`;
        })
        .join("")
    : '<tr><td colspan="4" class="empty-cell">No medical records uploaded yet.</td></tr>';
}

function renderPrescriptionsView() {
  const q = state.searchQuery.trim().toLowerCase();
  const patFilter = dom.filterRxPatient.value || "all";
  const filtered = state.data.prescriptions.filter((rx) => {
    const matchesPat = patFilter === "all" || rx.patientId === patFilter;
    const matchesSearch =
      !q ||
      `${rx.prescriptionId} ${rx.patientId} ${rx.patientName} ${rx.doctorName} ${rx.diagnosis}`
        .toLowerCase()
        .includes(q);
    return matchesPat && matchesSearch;
  });

  dom.prescriptionsTableBody.innerHTML = filtered.length
    ? filtered
        .map(
          (rx) => `
        <tr>
          <td class="mono">${escapeHtml(rx.prescriptionId)}</td>
          <td>${escapeHtml(rx.patientName || rx.patientId)} <span class="muted-text mono">(${escapeHtml(rx.patientId)})</span></td>
          <td>${escapeHtml(rx.doctorName)}</td>
          <td>${escapeHtml(rx.diagnosis)}</td>
          <td>${escapeHtml((rx.medications || []).map((m) => m.name).join(", ") || "—")}</td>
          <td>${escapeHtml(formatTimestamp(rx.updatedAt || rx.createdAt))}</td>
          <td>
            <div class="card-actions-row">
              <button type="button" class="btn btn-secondary btn-sm" data-edit-rx="${escapeHtml(rx.prescriptionId)}">Edit</button>
              <button type="button" class="btn btn-ghost btn-sm" data-print-rx="${escapeHtml(rx.prescriptionId)}">View / Print</button>
              <button type="button" class="btn btn-ghost btn-sm" data-pdf-rx="${escapeHtml(rx.prescriptionId)}">PDF</button>
              <button type="button" class="btn btn-ghost btn-sm" data-doc-rx="${escapeHtml(rx.prescriptionId)}">DOC</button>
            </div>
          </td>
        </tr>`
        )
        .join("")
    : `<tr><td colspan="7" class="empty-cell">${isApiConfigured() ? "No matching prescriptions found." : "Connect API Gateway to save and view prescriptions."}</td></tr>`;
}

function renderRecordsView() {
  const q = state.searchQuery.trim().toLowerCase();
  const patFilter = dom.filterRecordsPatient.value || "all";
  const deptFilter = dom.filterRecordsDept.value || "all";

  const filtered = state.data.records.filter((rec) => {
    const matchesPat = patFilter === "all" || rec.patientId === patFilter;
    const matchesDept = deptFilter === "all" || rec.department === deptFilter;
    const matchesSearch =
      !q || `${rec.fileName} ${rec.patientId} ${rec.department} ${rec.s3Key}`.toLowerCase().includes(q);
    return matchesPat && matchesDept && matchesSearch;
  });

  dom.recordsTableBody.innerHTML = filtered.length
    ? filtered
        .map((rec) => {
          const recKey = rec.relativeKey || rec.s3Key || "";
          return `
        <tr>
          <td class="mono">${escapeHtml(rec.fileName)}</td>
          <td class="mono">${escapeHtml(rec.patientId)}</td>
          <td>${escapeHtml(rec.department)}</td>
          <td>${escapeHtml(rec.fileType)}</td>
          <td>${escapeHtml(formatBytes(rec.sizeBytes))}</td>
          <td>${escapeHtml(formatTimestamp(rec.uploadedAt))}</td>
          <td class="mono">${escapeHtml(rec.s3Key)}</td>
          <td>
            <div class="row-actions">
              <button type="button" class="btn btn-ghost btn-sm" data-view-record="${escapeHtml(recKey)}">View</button>
              <button type="button" class="btn btn-ghost btn-sm" data-download-record="${escapeHtml(recKey)}">Download</button>
            </div>
          </td>
        </tr>`;
        })
        .join("")
    : `<tr><td colspan="8" class="empty-cell">${isApiConfigured() ? "No matching medical records found." : "Connect API Gateway or test 2 MB file validation above."}</td></tr>`;
}

/* ---------- Patient Modal (Create & Admin Edit/Delete) ---------- */
function openPatientModal(patientToEdit = null) {
  hideBanner(dom.patientModalBanner);
  if (patientToEdit) {
    state.editingPatientId = patientToEdit.patientId;
    dom.patientModalTitle.textContent = `Edit Patient (${patientToEdit.patientId})`;
    dom.patFullNameInput.value = patientToEdit.fullName || "";
    dom.patMobileInput.value = patientToEdit.mobileNumber || "";
    dom.patAgeInput.value = patientToEdit.age || "";
    dom.patGenderInput.value = patientToEdit.gender || "Unspecified";
    dom.patBloodGroupInput.value = patientToEdit.bloodGroup || "Unknown";
    dom.patDeptInput.value = patientToEdit.department || "General Medicine";
    dom.patNotesInput.value = patientToEdit.notes || "";
    dom.patientModalSubmitBtn.textContent = "Update Patient in Source S3";
  } else {
    state.editingPatientId = null;
    dom.patientModalTitle.textContent = "New Patient Profile";
    dom.patientModalForm.reset();
    dom.patientModalSubmitBtn.textContent = "Save Patient to Source S3";
  }
  dom.patientModalBackdrop.classList.remove("hidden");
}

function closePatientModal() {
  dom.patientModalBackdrop.classList.add("hidden");
  state.editingPatientId = null;
}

async function handlePatientModalSubmit(event) {
  event.preventDefault();
  if (state.busy.patientSave) return;

  const fullName = dom.patFullNameInput.value.trim();
  const mobileNumber = dom.patMobileInput.value.trim();
  if (!fullName || !mobileNumber) {
    setBanner(dom.patientModalBanner, "error", "Full Name and Mobile Number are required.");
    return;
  }

  if (!isApiConfigured()) {
    setBanner(
      dom.patientModalBanner,
      "warning",
      "Configure <code>MEDIVAULT_CONFIG.apiBaseUrl</code> in <code>frontend/app.js</code> to save patients to Source S3."
    );
    return;
  }

  const payload = {
    fullName,
    mobileNumber,
    age: dom.patAgeInput.value.trim(),
    gender: dom.patGenderInput.value,
    bloodGroup: dom.patBloodGroupInput.value,
    department: dom.patDeptInput.value,
    notes: dom.patNotesInput.value.trim(),
  };

  state.busy.patientSave = true;
  setButtonLoading(dom.patientModalSubmitBtn, true, "Saving to S3...");
  try {
    const isEdit = Boolean(state.editingPatientId);
    const res = await apiRequest(
      isEdit ? `/patients/${encodeURIComponent(state.editingPatientId)}` : "/patients",
      { method: isEdit ? "PUT" : "POST", body: JSON.stringify(payload) }
    );
    addNotification(isEdit ? "Patient Updated" : "Patient Created", res.message);
    state.selectedPatientId = res.patient?.patientId || state.selectedPatientId;
    closePatientModal();
    await refreshAllData({ silent: true });
  } catch (err) {
    setBanner(dom.patientModalBanner, "error", escapeHtml(err.message));
    addNotification("Patient Save Blocked", err.message);
  } finally {
    state.busy.patientSave = false;
    setButtonLoading(dom.patientModalSubmitBtn, false);
  }
}

async function handleDeletePatient() {
  if (!state.selectedPatientId || !hasPermission("patients:manage")) return;
  if (!isApiConfigured()) return;

  setButtonLoading(dom.detailAdminDeleteBtn, true, "Deleting...");
  try {
    const res = await apiRequest(`/patients/${encodeURIComponent(state.selectedPatientId)}`, {
      method: "DELETE",
    });
    addNotification("Patient Deleted (Source S3)", res.message);
    state.selectedPatientId = null;
    await refreshAllData({ silent: true });
  } catch (err) {
    setBanner(dom.patientDetailFeedback, "error", escapeHtml(err.message));
    addNotification("Delete Failed", err.message);
  } finally {
    setButtonLoading(dom.detailAdminDeleteBtn, false);
  }
}

/* ---------- Prescription Dynamic Medications & CRUD ---------- */
function createMedRow(med = {}) {
  const row = document.createElement("div");
  row.className = "med-row";
  row.innerHTML = `
    <input type="text" class="med-name" placeholder="Medication (e.g., Amoxicillin)" value="${escapeHtml(med.name || "")}" required>
    <input type="text" class="med-dosage" placeholder="Dosage (e.g., 500mg)" value="${escapeHtml(med.dosage || "")}">
    <input type="text" class="med-freq" placeholder="Frequency (e.g., 1-0-1)" value="${escapeHtml(med.frequency || "")}">
    <select class="med-timing" aria-label="Timing with food">
      ${["", "Before food", "After food", "With food", "Bedtime"]
        .map((t) => `<option value="${t}"${(med.timing || "") === t ? " selected" : ""}>${t || "Timing"}</option>`)
        .join("")}
    </select>
    <input type="text" class="med-dur" placeholder="Duration (e.g., 5 days)" value="${escapeHtml(med.duration || "")}">
    <button type="button" class="btn btn-ghost btn-sm remove-med-btn" aria-label="Remove medication">&times;</button>
  `;
  row.querySelector(".remove-med-btn").addEventListener("click", () => {
    if (dom.medRowsContainer.children.length > 1) row.remove();
  });
  return row;
}

function resetRxEditor() {
  state.editingRxId = null;
  dom.rxEditorTitle.textContent = "Create Prescription";
  dom.rxCancelEditBtn.classList.add("hidden");
  dom.rxSubmitBtn.textContent = "Save Prescription to Source S3";
  dom.rxPatientSelect.disabled = false;
  dom.rxDiagnosisInput.value = "";
  dom.rxFollowUpInput.value = "";
  dom.rxInstructionsInput.value = "";
  [dom.rxComplaintsInput, dom.rxInvestigationsInput, dom.rxBpInput, dom.rxPulseInput, dom.rxTempInput, dom.rxWeightInput].forEach(
    (el) => (el.value = "")
  );
  dom.medRowsContainer.innerHTML = "";
  dom.medRowsContainer.appendChild(createMedRow());
}

function loadRxIntoEditor(rxId) {
  const rx = state.data.prescriptions.find((item) => item.prescriptionId === rxId);
  if (!rx) return;
  state.editingRxId = rx.prescriptionId;
  dom.rxEditorTitle.textContent = `Edit Prescription (${rx.prescriptionId})`;
  dom.rxCancelEditBtn.classList.remove("hidden");
  dom.rxSubmitBtn.textContent = `Update ${rx.prescriptionId} in Source S3`;
  dom.rxPatientSelect.value = rx.patientId;
  dom.rxPatientSelect.disabled = true;
  dom.rxDoctorInput.value = rx.doctorName || "Dr. Meera Iyer";
  dom.rxDiagnosisInput.value = rx.diagnosis || "";
  dom.rxFollowUpInput.value = rx.followUpDate || "";
  dom.rxInstructionsInput.value = rx.instructions || "";
  dom.rxComplaintsInput.value = rx.complaints || "";
  dom.rxInvestigationsInput.value = rx.investigations || "";
  dom.rxBpInput.value = rx.vitals?.bp || "";
  dom.rxPulseInput.value = rx.vitals?.pulse || "";
  dom.rxTempInput.value = rx.vitals?.temperature || "";
  dom.rxWeightInput.value = rx.vitals?.weight || "";
  dom.medRowsContainer.innerHTML = "";
  const meds = Array.isArray(rx.medications) && rx.medications.length ? rx.medications : [{}];
  meds.forEach((m) => dom.medRowsContainer.appendChild(createMedRow(m)));
  hideBanner(dom.rxFeedbackBanner);
  switchView("prescriptions");
}

async function handleRxSubmit(event) {
  event.preventDefault();
  if (state.busy.rxSave) return;

  const patientId = dom.rxPatientSelect.value;
  const doctorName = dom.rxDoctorInput.value.trim();
  const diagnosis = dom.rxDiagnosisInput.value.trim();
  const medications = Array.from(dom.medRowsContainer.querySelectorAll(".med-row"))
    .map((row) => ({
      name: row.querySelector(".med-name").value.trim(),
      dosage: row.querySelector(".med-dosage").value.trim(),
      frequency: row.querySelector(".med-freq").value.trim(),
      timing: row.querySelector(".med-timing").value,
      duration: row.querySelector(".med-dur").value.trim(),
    }))
    .filter((m) => m.name);

  if (!patientId || !doctorName || !diagnosis || medications.length === 0) {
    setBanner(dom.rxFeedbackBanner, "error", "Select a patient and provide Doctor Name, Diagnosis, and at least one Medication.");
    return;
  }

  if (!isApiConfigured()) {
    setBanner(dom.rxFeedbackBanner, "warning", "Configure <code>MEDIVAULT_CONFIG.apiBaseUrl</code> in <code>frontend/app.js</code> to save prescriptions to Source S3.");
    return;
  }

  const payload = {
    patientId,
    doctorName,
    diagnosis,
    medications,
    instructions: dom.rxInstructionsInput.value.trim(),
    followUpDate: dom.rxFollowUpInput.value,
    complaints: dom.rxComplaintsInput.value.trim(),
    investigations: dom.rxInvestigationsInput.value.trim(),
    vitals: {
      bp: dom.rxBpInput.value.trim(),
      pulse: dom.rxPulseInput.value.trim(),
      temperature: dom.rxTempInput.value.trim(),
      weight: dom.rxWeightInput.value.trim(),
    },
  };

  state.busy.rxSave = true;
  setButtonLoading(dom.rxSubmitBtn, true, "Auto-Saving to S3...");
  try {
    const isEdit = Boolean(state.editingRxId);
    const res = await apiRequest(
      isEdit ? `/prescriptions/${encodeURIComponent(state.editingRxId)}` : "/prescriptions",
      { method: isEdit ? "PUT" : "POST", body: JSON.stringify(payload) }
    );
    // Generate the prescription PDF and store it next to the JSON in Source S3 (so it is backed up too).
    let pdfNote = "";
    try {
      await saveRxPdfToS3(res.prescription);
      pdfNote = " PDF copy saved to S3.";
    } catch (pdfErr) {
      if (pdfErr.status === 401) throw pdfErr;
      pdfNote = ` (PDF copy not saved: ${pdfErr.message})`;
    }
    res.message += pdfNote;
    setBanner(dom.rxFeedbackBanner, "success", escapeHtml(res.message));
    addNotification(isEdit ? "Prescription Updated" : "Prescription Auto-Saved", res.message);
    resetRxEditor();
    await refreshAllData({ silent: true });
  } catch (err) {
    setBanner(dom.rxFeedbackBanner, "error", escapeHtml(err.message));
    addNotification("Prescription Error", err.message);
  } finally {
    state.busy.rxSave = false;
    setButtonLoading(dom.rxSubmitBtn, false);
  }
}

/* ---------- Prescription document (template view, PDF, editable DOC) ---------- */
function getRxView(rxId) {
  const rx = state.data.prescriptions.find((item) => item.prescriptionId === rxId);
  if (!rx) return null;
  const patient = state.data.patients.find((p) => p.patientId === rx.patientId);
  return window.RxDoc.buildView(rx, patient);
}

function rxLibsReady(kind) {
  if (!window.RxDoc) return false;
  if (kind === "pdf") return Boolean(window.jspdf);
  if (kind === "docx") return Boolean(window.docx);
  return true;
}

function openRxPrintModal(rxId) {
  const view = getRxView(rxId);
  if (!view || !window.RxDoc) return;
  state.printRxId = rxId;
  dom.rxPrintContent.innerHTML = window.RxDoc.renderHtml(view);
  dom.rxPrintBackdrop.classList.remove("hidden");
}

async function downloadRxFile(rxId, kind) {
  const view = getRxView(rxId);
  if (!view) return;
  if (!rxLibsReady(kind)) {
    addNotification("Download Unavailable", "The document library could not be loaded. Check your internet connection and refresh.");
    return;
  }
  try {
    if (kind === "pdf") {
      window.RxDoc.download(window.RxDoc.pdfBlob(view), `${window.RxDoc.fileBase(view)}.pdf`);
    } else {
      window.RxDoc.download(await window.RxDoc.docxBlob(view), `${window.RxDoc.fileBase(view)}.docx`);
    }
  } catch (err) {
    addNotification("Download Failed", err.message);
  }
}

/** Generates the PDF for a saved prescription and stores it beside its JSON in Source S3. */
async function saveRxPdfToS3(rx) {
  if (!rx || !rxLibsReady("pdf")) throw new Error("PDF library not loaded");
  const patient = state.data.patients.find((p) => p.patientId === rx.patientId);
  const view = window.RxDoc.buildView(rx, patient);
  const base64 = await window.RxDoc.blobToBase64(window.RxDoc.pdfBlob(view));
  await apiRequest(`/prescriptions/${encodeURIComponent(rx.prescriptionId)}`, {
    method: "PUT",
    body: JSON.stringify({ patientId: rx.patientId, pdfBase64: base64 }),
  });
}

/* ---------- Medical Record Viewing & Download (Presigned S3 URLs) ---------- */
function findRecordByKey(recordKey) {
  if (!recordKey) return null;
  return (
    state.data.records.find(
      (r) => r.relativeKey === recordKey || r.s3Key === recordKey
    ) || null
  );
}

async function resolveRecordUrls(recordKey) {
  const localRec = findRecordByKey(recordKey) || {};
  if (isApiConfigured()) {
    const fresh = await apiRequest(`/records?key=${encodeURIComponent(recordKey)}`);
    return { ...localRec, ...fresh };
  }
  return localRec;
}

function closeRecordViewModal() {
  dom.recordViewBackdrop.classList.add("hidden");
  dom.recordViewStage.innerHTML = "";
  hideBanner(dom.recordViewBanner);
}

function renderRecordPreviewStage(rec) {
  const fileType = String(rec.fileType || "").toUpperCase();
  const contentType = String(rec.contentType || "").toLowerCase();
  const viewUrl = rec.viewUrl || "";

  dom.recordViewStage.innerHTML = "";
  if (!viewUrl) {
    const fallback = document.createElement("div");
    fallback.className = "record-preview-fallback";
    fallback.innerHTML = "<strong>Preview URL unavailable</strong><span>Use Download or check AWS connection.</span>";
    dom.recordViewStage.appendChild(fallback);
    return;
  }

  const isImage =
    ["PNG", "JPG", "JPEG", "GIF", "WEBP"].includes(fileType) ||
    contentType.startsWith("image/");
  const isFramePreviewable =
    fileType === "PDF" ||
    fileType === "TXT" ||
    contentType === "application/pdf" ||
    contentType.startsWith("text/");

  if (isImage) {
    const img = document.createElement("img");
    img.className = "record-preview-image";
    img.src = viewUrl;
    img.alt = rec.fileName || "Medical Record";
    img.addEventListener("error", () => {
      setBanner(
        dom.recordViewBanner,
        "warning",
        "Unable to render image inline. Use Open in New Tab or Download."
      );
    });
    dom.recordViewStage.appendChild(img);
    return;
  }

  if (isFramePreviewable) {
    const frame = document.createElement("iframe");
    frame.className = "record-preview-frame";
    frame.src = viewUrl;
    frame.title = rec.fileName || "Medical Record Preview";
    dom.recordViewStage.appendChild(frame);
    return;
  }

  const fallback = document.createElement("div");
  fallback.className = "record-preview-fallback";
  fallback.innerHTML = `
    <strong>${escapeHtml(rec.fileName || "Medical Record")} (${escapeHtml(fileType || "FILE")})</strong>
    <span>Inline browser preview is not supported for ${escapeHtml(fileType || "this")} files. Click Download below to open locally.</span>
  `;
  dom.recordViewStage.appendChild(fallback);
}

async function openRecordViewerModal(recordKey) {
  const localRec = findRecordByKey(recordKey);
  if (!localRec) return;

  hideBanner(dom.recordViewBanner);
  dom.openRecordTabLink.classList.add("hidden");
  dom.downloadRecordModalLink.classList.add("hidden");
  dom.recordViewModalTitle.textContent = localRec.fileName || "Medical Record";
  dom.recordViewModalSubtitle.textContent = `${localRec.fileType || "FILE"} • ${formatBytes(localRec.sizeBytes)} • ${localRec.s3Key || localRec.relativeKey || ""}`;
  dom.recordViewMetaGrid.innerHTML = `
    <div class="meta-item"><span class="meta-label">Patient ID</span><span class="meta-value mono">${escapeHtml(localRec.patientId || "—")}</span></div>
    <div class="meta-item"><span class="meta-label">Department</span><span class="meta-value">${escapeHtml(localRec.department || "General")}</span></div>
    <div class="meta-item"><span class="meta-label">Uploaded By</span><span class="meta-value">${escapeHtml(localRec.uploadedBy || "Hospital Staff")}</span></div>
    <div class="meta-item"><span class="meta-label">Uploaded</span><span class="meta-value">${escapeHtml(formatTimestamp(localRec.uploadedAt))}</span></div>
    <div class="meta-item" style="grid-column:1/-1;"><span class="meta-label">Clinical Notes</span><span class="meta-value">${escapeHtml(localRec.notes || "No notes recorded.")}</span></div>
  `;
  dom.recordViewStage.innerHTML =
    '<div class="record-preview-fallback"><strong>Loading medical record...</strong><span>Generating secure Source S3 link.</span></div>';
  dom.recordViewBackdrop.classList.remove("hidden");

  try {
    const resolved = await resolveRecordUrls(recordKey);
    if (dom.recordViewBackdrop.classList.contains("hidden")) return;

    if (resolved.viewUrl) {
      dom.openRecordTabLink.href = resolved.viewUrl;
      dom.openRecordTabLink.classList.remove("hidden");
    }
    if (resolved.downloadUrl) {
      dom.downloadRecordModalLink.href = resolved.downloadUrl;
      dom.downloadRecordModalLink.download = resolved.fileName || "medical-record";
      dom.downloadRecordModalLink.classList.remove("hidden");
    }
    renderRecordPreviewStage(resolved);
  } catch (err) {
    if (err.status === 401) return;
    dom.recordViewStage.innerHTML = "";
    setBanner(dom.recordViewBanner, "error", escapeHtml(err.message));
    addNotification("Record View Error", err.message);
  }
}

async function downloadMedicalRecord(recordKey, feedbackEl) {
  try {
    const resolved = await resolveRecordUrls(recordKey);
    const url = resolved.downloadUrl || resolved.viewUrl;
    if (!url) {
      throw new Error("Download link unavailable. Ensure API Gateway is connected.");
    }
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = resolved.fileName || "medical-record";
    anchor.rel = "noopener noreferrer";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    addNotification("Record Download", `Downloading ${resolved.fileName || recordKey}.`);
  } catch (err) {
    if (err.status === 401) return;
    if (feedbackEl) setBanner(feedbackEl, "error", escapeHtml(err.message));
    addNotification("Download Error", err.message);
  }
}

function handleRecordActionClick(e, feedbackEl) {
  const viewBtn = e.target.closest("[data-view-record]");
  if (viewBtn) return openRecordViewerModal(viewBtn.dataset.viewRecord);
  const dlBtn = e.target.closest("[data-download-record]");
  if (dlBtn) return downloadMedicalRecord(dlBtn.dataset.downloadRecord, feedbackEl);
}

/* ---------- Medical Record Validation (> 2 MB Negative Testing) ---------- */
function validateMedicalFile(file) {
  if (!file) return { valid: false, message: "" };
  if (file.size === 0) {
    return { valid: false, oversize: false, message: "Empty files (0 bytes) cannot be uploaded." };
  }
  if (file.size > MAX_FILE_SIZE_BYTES) {
    return { valid: false, oversize: true, message: OVERSIZE_ERROR_MESSAGE };
  }
  const dot = file.name.lastIndexOf(".");
  const ext = dot >= 0 ? file.name.slice(dot).toLowerCase() : "";
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    return {
      valid: false,
      oversize: false,
      message: `Unsupported file type '${ext || "none"}'. Allowed: ${ALLOWED_EXTENSIONS.join(", ")}.`,
    };
  }
  return { valid: true, oversize: false, message: "" };
}

function handleRecordFileSelected(file) {
  if (!file) {
    clearSelectedRecordFile();
    return;
  }
  state.selectedRecordFile = file;
  const check = validateMedicalFile(file);
  state.selectedRecordValid = check.valid;

  dom.selectedRecordName.textContent = file.name;
  dom.selectedRecordSizeBadge.textContent = `${formatBytes(file.size)} / 2.00 MB`;
  dom.selectedRecordSizeBadge.classList.toggle("oversize", Boolean(check.oversize));
  dom.selectedRecordBar.classList.remove("hidden");

  if (!check.valid) {
    setBanner(dom.recordValidationBanner, "error", escapeHtml(check.message));
    dom.recordUploadSubmitBtn.disabled = true;
    addNotification("Upload Blocked (Validation)", `${file.name}: ${check.message}`);
  } else {
    hideBanner(dom.recordValidationBanner);
    dom.recordUploadSubmitBtn.disabled = false;
  }
}

function clearSelectedRecordFile() {
  state.selectedRecordFile = null;
  state.selectedRecordValid = false;
  dom.recordFileInput.value = "";
  dom.selectedRecordBar.classList.add("hidden");
  dom.recordUploadSubmitBtn.disabled = true;
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      resolve(result.includes(",") ? result.split(",", 2)[1] : result);
    };
    reader.onerror = () => reject(new Error("Failed to read file in browser."));
    reader.readAsDataURL(file);
  });
}

async function handleRecordUploadSubmit(event) {
  event.preventDefault();
  if (state.busy.upload) return;

  if (!state.selectedRecordFile) {
    setBanner(dom.recordValidationBanner, "error", "Please select a medical record file.");
    return;
  }
  const check = validateMedicalFile(state.selectedRecordFile);
  if (!check.valid) {
    setBanner(dom.recordValidationBanner, "error", escapeHtml(check.message));
    dom.recordUploadSubmitBtn.disabled = true;
    return;
  }

  const patientId = dom.recordPatientSelect.value;
  if (!patientId) {
    setBanner(dom.recordValidationBanner, "error", "Please select a Patient Profile for this medical record.");
    return;
  }

  if (!isApiConfigured()) {
    setBanner(
      dom.recordValidationBanner,
      "warning",
      "Configure <code>MEDIVAULT_CONFIG.apiBaseUrl</code> in <code>frontend/app.js</code> to upload to Source S3."
    );
    return;
  }

  state.busy.upload = true;
  setButtonLoading(dom.recordUploadSubmitBtn, true, "Uploading to Source S3...");
  try {
    const base64 = await readFileAsBase64(state.selectedRecordFile);
    const res = await apiRequest("/records/upload", {
      method: "POST",
      body: JSON.stringify({
        patientId,
        department: dom.recordDepartmentSelect.value,
        uploadedBy: dom.recordUploadedByInput.value.trim() || "Attending Physician",
        notes: dom.recordNotesInput.value.trim(),
        fileName: state.selectedRecordFile.name,
        contentType: state.selectedRecordFile.type || "application/octet-stream",
        fileContent: base64,
      }),
    });
    setBanner(dom.recordValidationBanner, "success", escapeHtml(res.message));
    addNotification("Medical Record Uploaded", res.message);
    clearSelectedRecordFile();
    dom.recordNotesInput.value = "";
    await refreshAllData({ silent: true });
  } catch (err) {
    setBanner(dom.recordValidationBanner, "error", escapeHtml(err.message));
    addNotification("Upload Rejected", err.message);
  } finally {
    state.busy.upload = false;
    setButtonLoading(dom.recordUploadSubmitBtn, false);
    dom.recordUploadSubmitBtn.disabled = !state.selectedRecordValid;
  }
}

/* ---------- Auth Form Handlers & Event Wiring ---------- */
function renderRequiredChallengeAttributes(requiredAttributes) {
  const attrs = Array.isArray(requiredAttributes) ? requiredAttributes : [];
  dom.newPasswordRequiredAttrsContainer.innerHTML = "";
  dom.newPasswordRequiredAttrsContainer.classList.toggle("hidden", attrs.length === 0);
  attrs.forEach((attr) => {
    const field = document.createElement("div");
    field.className = "field";
    const id = `challengeAttr_${attr}`;
    const label = attr.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    field.innerHTML = `
      <label for="${escapeHtml(id)}">${escapeHtml(label)} *</label>
      <input type="text" id="${escapeHtml(id)}" data-challenge-attr="${escapeHtml(attr)}" required>
    `;
    dom.newPasswordRequiredAttrsContainer.appendChild(field);
  });
}

function handleSignInSubmit(event) {
  event.preventDefault();
  if (state.busy.auth) return;
  hideBanner(dom.authBanner);

  const email = dom.authEmailInput.value.trim().toLowerCase();
  const password = dom.authPasswordInput.value;

  if (!email || !isValidEmail(email)) {
    setBanner(dom.authBanner, "error", "Please enter a valid staff email address.");
    return;
  }
  if (!password) {
    setBanner(dom.authBanner, "error", "Please enter your password.");
    return;
  }
  if (!isCognitoConfigured()) {
    setBanner(
      dom.authBanner,
      "warning",
      "Configure <code>MEDIVAULT_CONFIG</code> in <code>frontend/app.js</code> with your Cognito User Pool ID and App Client ID."
    );
    return;
  }

  let cognitoUser;
  let authDetails;
  try {
    cognitoUser = createCognitoUser(email);
    authDetails = new window.AmazonCognitoIdentity.AuthenticationDetails({
      Username: email,
      Password: password,
    });
  } catch (err) {
    setBanner(dom.authBanner, "error", escapeHtml(err.message));
    return;
  }

  state.busy.auth = true;
  setButtonLoading(dom.authSignInBtn, true, "Signing in...");

  cognitoUser.authenticateUser(authDetails, {
    onSuccess: (session) => {
      state.busy.auth = false;
      setButtonLoading(dom.authSignInBtn, false);
      applyAuthenticatedSession(cognitoUser, session, { isRestore: false });
    },
    newPasswordRequired: (_userAttributes, requiredAttributes) => {
      state.busy.auth = false;
      setButtonLoading(dom.authSignInBtn, false);
      state.pendingChallengeUser = cognitoUser;
      state.pendingRequiredAttributes = Array.isArray(requiredAttributes) ? requiredAttributes : [];
      dom.newPasswordEmailText.textContent = email;
      dom.authPasswordInput.value = "";
      dom.newPasswordInput.value = "";
      dom.confirmNewPasswordInput.value = "";
      renderRequiredChallengeAttributes(state.pendingRequiredAttributes);
      showAuthPanel("new-password");
      setBanner(
        dom.authBanner,
        "warning",
        "Temporary password accepted. Please set a permanent password to continue."
      );
      dom.newPasswordInput.focus();
    },
    mfaRequired: () => {
      state.busy.auth = false;
      setButtonLoading(dom.authSignInBtn, false);
      setBanner(
        dom.authBanner,
        "error",
        "MFA challenge required on this User Pool, which is not enabled in this portal."
      );
    },
    totpRequired: () => {
      state.busy.auth = false;
      setButtonLoading(dom.authSignInBtn, false);
      setBanner(
        dom.authBanner,
        "error",
        "TOTP MFA challenge required on this User Pool, which is not enabled in this portal."
      );
    },
    onFailure: (err) => {
      state.busy.auth = false;
      setButtonLoading(dom.authSignInBtn, false);
      setBanner(dom.authBanner, "error", escapeHtml(formatCognitoError(err, "signin")));
    },
  });
}

function handleNewPasswordSubmit(event) {
  event.preventDefault();
  if (state.busy.auth) return;
  hideBanner(dom.authBanner);

  if (!state.pendingChallengeUser) {
    showAuthPanel("signin");
    setBanner(dom.authBanner, "error", "Login challenge expired. Please sign in again.");
    return;
  }

  const newPassword = dom.newPasswordInput.value;
  const confirmPassword = dom.confirmNewPasswordInput.value;

  if (!newPassword || newPassword.length < 8) {
    setBanner(dom.authBanner, "error", "New password must be at least 8 characters long.");
    return;
  }
  if (newPassword !== confirmPassword) {
    setBanner(dom.authBanner, "error", "New password and confirmation do not match.");
    return;
  }

  const attrData = {};
  const attrInputs = dom.newPasswordRequiredAttrsContainer.querySelectorAll("[data-challenge-attr]");
  for (const input of attrInputs) {
    const val = input.value.trim();
    if (!val) {
      setBanner(dom.authBanner, "error", "Please fill in all required profile fields.");
      return;
    }
    attrData[input.dataset.challengeAttr] = val;
  }

  state.busy.auth = true;
  setButtonLoading(dom.authNewPasswordBtn, true, "Updating password...");

  const challengeUser = state.pendingChallengeUser;
  challengeUser.completeNewPasswordChallenge(newPassword, attrData, {
    onSuccess: (session) => {
      state.busy.auth = false;
      setButtonLoading(dom.authNewPasswordBtn, false);
      applyAuthenticatedSession(challengeUser, session, { isRestore: false });
    },
    mfaRequired: () => {
      state.busy.auth = false;
      setButtonLoading(dom.authNewPasswordBtn, false);
      setBanner(dom.authBanner, "error", "MFA challenge is not supported in this portal.");
    },
    totpRequired: () => {
      state.busy.auth = false;
      setButtonLoading(dom.authNewPasswordBtn, false);
      setBanner(dom.authBanner, "error", "TOTP MFA challenge is not supported in this portal.");
    },
    onFailure: (err) => {
      state.busy.auth = false;
      setButtonLoading(dom.authNewPasswordBtn, false);
      setBanner(dom.authBanner, "error", escapeHtml(formatCognitoError(err, "new-password")));
    },
  });
}

function handleForgotRequestSubmit(event) {
  event.preventDefault();
  if (state.busy.auth) return;
  hideBanner(dom.authBanner);

  const email = dom.forgotEmailInput.value.trim().toLowerCase();
  if (!email || !isValidEmail(email)) {
    setBanner(dom.authBanner, "error", "Please enter a valid staff email address.");
    return;
  }
  if (!isCognitoConfigured()) {
    setBanner(
      dom.authBanner,
      "warning",
      "Configure <code>MEDIVAULT_CONFIG</code> in <code>frontend/app.js</code> first."
    );
    return;
  }

  let cognitoUser;
  try {
    cognitoUser = createCognitoUser(email);
  } catch (err) {
    setBanner(dom.authBanner, "error", escapeHtml(err.message));
    return;
  }

  state.busy.auth = true;
  setButtonLoading(dom.authForgotRequestBtn, true, "Sending code...");

  const moveToConfirmStep = (data) => {
    state.busy.auth = false;
    setButtonLoading(dom.authForgotRequestBtn, false);
    state.forgotPasswordEmail = email;
    dom.resetEmailText.textContent = email;
    dom.resetCodeInput.value = "";
    dom.resetNewPasswordInput.value = "";
    dom.resetConfirmPasswordInput.value = "";
    const dest = data?.CodeDeliveryDetails?.Destination || email;
    showAuthPanel("forgot-confirm");
    setBanner(
      dom.authBanner,
      "success",
      escapeHtml(`Verification code sent to ${dest}. Enter the code and choose a new password.`)
    );
    dom.resetCodeInput.focus();
  };

  cognitoUser.forgotPassword({
    inputVerificationCode: moveToConfirmStep,
    onSuccess: moveToConfirmStep,
    onFailure: (err) => {
      state.busy.auth = false;
      setButtonLoading(dom.authForgotRequestBtn, false);
      setBanner(dom.authBanner, "error", escapeHtml(formatCognitoError(err, "forgot-request")));
    },
  });
}

function handleForgotConfirmSubmit(event) {
  event.preventDefault();
  if (state.busy.auth) return;
  hideBanner(dom.authBanner);

  const email = (state.forgotPasswordEmail || dom.forgotEmailInput.value || "").trim().toLowerCase();
  const code = dom.resetCodeInput.value.trim();
  const newPassword = dom.resetNewPasswordInput.value;
  const confirmPassword = dom.resetConfirmPasswordInput.value;

  if (!email || !isValidEmail(email)) {
    showAuthPanel("forgot-request");
    setBanner(dom.authBanner, "error", "Please enter your staff email first.");
    return;
  }
  if (!code) {
    setBanner(dom.authBanner, "error", "Please enter the verification code sent to your email.");
    return;
  }
  if (!newPassword || newPassword.length < 8) {
    setBanner(dom.authBanner, "error", "New password must be at least 8 characters long.");
    return;
  }
  if (newPassword !== confirmPassword) {
    setBanner(dom.authBanner, "error", "New password and confirmation do not match.");
    return;
  }

  let cognitoUser;
  try {
    cognitoUser = createCognitoUser(email);
  } catch (err) {
    setBanner(dom.authBanner, "error", escapeHtml(err.message));
    return;
  }

  state.busy.auth = true;
  setButtonLoading(dom.authForgotConfirmBtn, true, "Resetting password...");

  cognitoUser.confirmPassword(code, newPassword, {
    onSuccess: () => {
      state.busy.auth = false;
      setButtonLoading(dom.authForgotConfirmBtn, false);
      state.forgotPasswordEmail = "";
      dom.authEmailInput.value = email;
      dom.authPasswordInput.value = "";
      dom.resetCodeInput.value = "";
      dom.resetNewPasswordInput.value = "";
      dom.resetConfirmPasswordInput.value = "";
      showAuthPanel("signin");
      setBanner(
        dom.authBanner,
        "success",
        "Password reset successful. Sign in with your new password."
      );
      dom.authPasswordInput.focus();
    },
    onFailure: (err) => {
      state.busy.auth = false;
      setButtonLoading(dom.authForgotConfirmBtn, false);
      setBanner(dom.authBanner, "error", escapeHtml(formatCognitoError(err, "forgot-confirm")));
    },
  });
}

function bindAuthEvents() {
  dom.authSignInForm.addEventListener("submit", handleSignInSubmit);
  dom.authNewPasswordForm.addEventListener("submit", handleNewPasswordSubmit);
  dom.authForgotRequestForm.addEventListener("submit", handleForgotRequestSubmit);
  dom.authForgotConfirmForm.addEventListener("submit", handleForgotConfirmSubmit);

  dom.toggleAuthPasswordBtn.addEventListener("click", () => {
    const isHidden = dom.authPasswordInput.type === "password";
    dom.authPasswordInput.type = isHidden ? "text" : "password";
    dom.toggleAuthPasswordBtn.textContent = isHidden ? "Hide" : "Show";
    dom.toggleAuthPasswordBtn.setAttribute("aria-label", isHidden ? "Hide password" : "Show password");
  });

  dom.openForgotPasswordBtn.addEventListener("click", () => {
    hideBanner(dom.authBanner);
    const typedEmail = dom.authEmailInput.value.trim();
    if (typedEmail) dom.forgotEmailInput.value = typedEmail;
    showAuthPanel("forgot-request");
    dom.forgotEmailInput.focus();
  });

  const backToSignIn = () => {
    state.pendingChallengeUser = null;
    state.pendingRequiredAttributes = [];
    hideBanner(dom.authBanner);
    showAuthPanel("signin");
  };

  dom.cancelNewPasswordBtn.addEventListener("click", backToSignIn);
  dom.cancelForgotRequestBtn.addEventListener("click", backToSignIn);
  dom.cancelForgotConfirmBtn.addEventListener("click", backToSignIn);
}

/* ---------- Event Wiring ---------- */
function bindCoreEvents() {
  dom.navItems.forEach((btn) => btn.addEventListener("click", () => switchView(btn.dataset.view)));
  dom.brandHomeLink.addEventListener("click", (e) => {
    e.preventDefault();
    switchView("overview");
  });
  document.querySelectorAll("[data-jump]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.jump));
  });

  dom.logoutBtn.addEventListener("click", () => {
    logoutUser({ bannerType: "success", bannerMessage: "You have signed out of MediVault." });
  });

  dom.sidebarCollapseBtn.addEventListener("click", () => dom.appShell.classList.toggle("sidebar-collapsed"));
  dom.mobileMenuBtn.addEventListener("click", () => dom.appShell.classList.add("mobile-nav-open"));
  dom.sidebarCloseBtn.addEventListener("click", () => dom.appShell.classList.remove("mobile-nav-open"));
  dom.sidebarBackdrop.addEventListener("click", () => dom.appShell.classList.remove("mobile-nav-open"));

  dom.globalSearchInput.addEventListener("input", (e) => {
    state.searchQuery = e.target.value;
    renderAllViews();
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

  dom.retryConnectionBtn.addEventListener("click", () => refreshAllData());
  dom.quickNewPatientBtn.addEventListener("click", () => openPatientModal());
  dom.quickWriteRxBtn.addEventListener("click", () => switchView("prescriptions"));
  dom.quickUploadRecBtn.addEventListener("click", () => switchView("records"));

  // Patients
  dom.openNewPatientModalBtn.addEventListener("click", () => openPatientModal());
  dom.closePatientModalBtn.addEventListener("click", closePatientModal);
  dom.cancelPatientModalBtn.addEventListener("click", closePatientModal);
  dom.patientModalForm.addEventListener("submit", handlePatientModalSubmit);
  dom.patientsTableBody.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-open-patient]");
    if (!btn) return;
    state.selectedPatientId = btn.dataset.openPatient;
    hideBanner(dom.patientDetailFeedback);
    renderPatientDetailCard();
  });
  dom.detailCloseBtn.addEventListener("click", () => {
    state.selectedPatientId = null;
    renderPatientDetailCard();
  });
  dom.detailAddRxBtn.addEventListener("click", () => {
    if (state.selectedPatientId) dom.rxPatientSelect.value = state.selectedPatientId;
    switchView("prescriptions");
  });
  dom.detailUploadRecBtn.addEventListener("click", () => {
    if (state.selectedPatientId) dom.recordPatientSelect.value = state.selectedPatientId;
    switchView("records");
  });
  dom.detailAdminEditBtn.addEventListener("click", () => {
    const pat = state.data.patients.find((p) => p.patientId === state.selectedPatientId);
    if (pat) openPatientModal(pat);
  });
  dom.detailAdminDeleteBtn.addEventListener("click", handleDeletePatient);

  // Prescriptions
  dom.addMedRowBtn.addEventListener("click", () => dom.medRowsContainer.appendChild(createMedRow()));
  dom.rxCancelEditBtn.addEventListener("click", resetRxEditor);
  dom.rxForm.addEventListener("submit", handleRxSubmit);
  dom.filterRxPatient.addEventListener("change", renderPrescriptionsView);
  dom.prescriptionsTableBody.addEventListener("click", (e) => {
    const editBtn = e.target.closest("[data-edit-rx]");
    if (editBtn) return loadRxIntoEditor(editBtn.dataset.editRx);
    return handleRxDocClick(e);
  });
  dom.detailRxBody.addEventListener("click", (e) => {
    const editBtn = e.target.closest("[data-edit-rx]");
    if (editBtn) return loadRxIntoEditor(editBtn.dataset.editRx);
    return handleRxDocClick(e);
  });
  dom.detailRecordsBody.addEventListener("click", (e) =>
    handleRecordActionClick(e, dom.patientDetailFeedback)
  );
  dom.closeRxPrintBtn.addEventListener("click", () => dom.rxPrintBackdrop.classList.add("hidden"));
  dom.doneRxPrintBtn.addEventListener("click", () => dom.rxPrintBackdrop.classList.add("hidden"));
  dom.printRxSheetBtn.addEventListener("click", () => window.print());
  dom.downloadRxPdfBtn.addEventListener("click", () => downloadRxFile(state.printRxId, "pdf"));
  dom.downloadRxDocBtn.addEventListener("click", () => downloadRxFile(state.printRxId, "docx"));
  dom.closeRecordViewBtn.addEventListener("click", closeRecordViewModal);
  dom.doneRecordViewBtn.addEventListener("click", closeRecordViewModal);

  // Medical Records Upload & Negative Testing
  dom.recordDropzone.addEventListener("click", () => dom.recordFileInput.click());
  dom.recordDropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      dom.recordFileInput.click();
    }
  });
  dom.recordDropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dom.recordDropzone.classList.add("drag-over");
  });
  dom.recordDropzone.addEventListener("dragleave", () => dom.recordDropzone.classList.remove("drag-over"));
  dom.recordDropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dom.recordDropzone.classList.remove("drag-over");
    const file = e.dataTransfer?.files?.[0];
    if (file) handleRecordFileSelected(file);
  });
  dom.recordFileInput.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (file) handleRecordFileSelected(file);
  });
  dom.removeSelectedRecordBtn.addEventListener("click", () => {
    clearSelectedRecordFile();
    hideBanner(dom.recordValidationBanner);
  });
  dom.recordUploadForm.addEventListener("submit", handleRecordUploadSubmit);
  dom.filterRecordsPatient.addEventListener("change", renderRecordsView);
  dom.filterRecordsDept.addEventListener("change", renderRecordsView);
  dom.recordsTableBody.addEventListener("click", (e) =>
    handleRecordActionClick(e, dom.recordValidationBanner)
  );
}

function handleRxDocClick(e) {
  const printBtn = e.target.closest("[data-print-rx]");
  if (printBtn) return openRxPrintModal(printBtn.dataset.printRx);
  const pdfBtn = e.target.closest("[data-pdf-rx]");
  if (pdfBtn) return downloadRxFile(pdfBtn.dataset.pdfRx, "pdf");
  const docBtn = e.target.closest("[data-doc-rx]");
  if (docBtn) return downloadRxFile(docBtn.dataset.docRx, "docx");
}

function init() {
  resetRxEditor();
  bindAuthEvents();
  bindCoreEvents();
  bindAdminBackupEvents();
  renderNotifications();
  restoreExistingSession();
}

document.addEventListener("DOMContentLoaded", init);

// ---------------------------------------------------------------------------
// Prescription document generator (clinic template preview, PDF and DOCX)
// ---------------------------------------------------------------------------
/**
 * MediVault — Prescription document generator
 * Builds a prescription (HTML preview, PDF, editable DOCX) in the clinic's letterhead layout.
 * Runs entirely in the browser: no extra AWS service is needed.
 *
 * Libraries (loaded in index.html):  window.jspdf (jsPDF)  and  window.docx (docx)
 * Edit CLINIC_PROFILE below to change the letterhead / footer on every prescription.
 */
(function (root) {
  "use strict";

  const CLINIC_PROFILE = {
    clinicName: "MediVault Clinic & Diagnostics",
    clinicShortLines: ["MEDIVAULT", "CLINIC"],
    addressLine1: "Plot 12, Sector V",
    addressLine2: "Salt Lake, Kolkata — 700091",
    phone: "+91 98300 00000",
    email: "clinic@medivault.example",
    doctorCredentials: "MBBS, MD (General Medicine)",
    doctorTitle: "Senior Consultant — General Medicine",
    registration: "Reg. No.: WBMC-00000",
    visitingHours: "9:00 AM – 3:00 PM (Friday Closed)",
    mobile: "+91 98300 00000",
    footerNote: "Please bring this prescription on your next visit.",
    disclaimer: "Fictional data — academic project",
  };

  const GREEN = [74, 125, 82];
  const BAND = [220, 234, 218];
  const NAVY = [30, 41, 59];
  const GREY = [100, 116, 139];

  /* ---------- helpers ---------- */
  function esc(v) {
    return String(v ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtDate(iso) {
    if (!iso) return "";
    const raw = String(iso);
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
    // Date-only values (e.g. follow-up date) must not shift a day in other time zones.
    const d = dateOnly
      ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))
      : new Date(raw);
    if (Number.isNaN(d.getTime())) return raw;
    return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
  }

  function withDr(name) {
    const n = String(name || "").trim();
    if (!n) return "Dr. ____________";
    return /^dr\.?\s/i.test(n) ? n : `Dr. ${n}`;
  }

  /** Normalise a stored prescription + patient profile into one flat object used by all renderers. */
  function buildView(rx, patient) {
    const p = patient || {};
    const v = rx.vitals || {};
    const vitals = [
      ["BP", v.bp, "mmHg"],
      ["Pulse", v.pulse, "bpm"],
      ["Temp", v.temperature, "°F"],
      ["Weight", v.weight, "kg"],
    ]
      .filter((x) => x[1])
      .map(([l, val, u]) => `${l}: ${val} ${u}`);

    const medications = (rx.medications || []).map((m, i) => ({
      no: i + 1,
      title: [m.name, m.dosage].filter(Boolean).join("  "),
      detail: [m.frequency, m.timing, m.duration].filter(Boolean).join("  •  "),
    }));

    const gender = p.gender && p.gender !== "Unspecified" ? p.gender : "";
    return {
      rxId: rx.prescriptionId || "",
      doctorName: withDr(rx.doctorName),
      patientName: rx.patientName || p.fullName || rx.patientId || "",
      patientId: rx.patientId || p.patientId || "",
      ageSex: [p.age ? `${p.age} yrs` : "", gender].filter(Boolean).join(" / "),
      date: fmtDate(rx.createdAt || rx.updatedAt),
      complaints: rx.complaints || "",
      vitals,
      diagnosis: rx.diagnosis || "",
      investigations: rx.investigations || "",
      medications,
      instructions: rx.instructions || "",
      followUp: rx.followUpDate ? fmtDate(rx.followUpDate) : "",
      clinic: CLINIC_PROFILE,
    };
  }

  function fileBase(view) {
    return `${view.rxId || "Prescription"}_${view.patientId || "patient"}`.replace(/[^A-Za-z0-9._-]/g, "_");
  }

  /* ---------- HTML preview / print ---------- */
  function renderHtml(view) {
    const c = view.clinic;
    const leftBlock = (title, body) =>
      body ? `<div class="rx-sec"><h4>${esc(title)}</h4><p>${esc(body).replace(/\n/g, "<br>")}</p></div>` : "";
    const meds = view.medications
      .map(
        (m) => `<li><strong>${esc(m.title)}</strong>${m.detail ? `<span>${esc(m.detail)}</span>` : ""}</li>`
      )
      .join("");
    return `
    <div class="rx-paper">
      <div class="rx-head">
        <div class="rx-head-l">
          <div class="rx-doc-name">${esc(view.doctorName)}</div>
          <div class="rx-small strong">${esc(c.doctorCredentials)}</div>
          <div class="rx-small strong">${esc(c.doctorTitle)}</div>
          <div class="rx-small">${esc(c.registration)}</div>
        </div>
        <div class="rx-logo">
          <div class="rx-logo-circle"><span></span></div>
          <div class="rx-logo-text">${c.clinicShortLines.map(esc).join("<br>")}</div>
        </div>
        <div class="rx-head-r">
          <div class="rx-clinic-name">Chamber : ${esc(c.clinicName)}</div>
          <div class="rx-small">${esc(c.addressLine1)}</div>
          <div class="rx-small">${esc(c.addressLine2)}</div>
          <div class="rx-small">Phone : ${esc(c.phone)}</div>
          <div class="rx-small">Email : ${esc(c.email)}</div>
        </div>
      </div>
      <div class="rx-bar">
        <span><b>Name :</b> ${esc(view.patientName)} <em>(${esc(view.patientId)})</em></span>
        <span><b>Age / Sex :</b> ${esc(view.ageSex || "—")}</span>
        <span><b>Date :</b> ${esc(view.date)}</span>
      </div>
      <div class="rx-body">
        <aside class="rx-left">
          ${leftBlock("Complaints", view.complaints)}
          ${leftBlock("Vitals", view.vitals.join("\n"))}
          ${leftBlock("Diagnosis", view.diagnosis)}
          ${leftBlock("Investigations", view.investigations)}
        </aside>
        <section class="rx-right">
          <div class="rx-symbol">Rx</div>
          <ol class="rx-meds">${meds}</ol>
          ${view.instructions ? `<div class="rx-sec"><h4>Advice / Instructions</h4><p>${esc(view.instructions).replace(/\n/g, "<br>")}</p></div>` : ""}
          ${view.followUp ? `<p class="rx-follow"><b>Follow-up on:</b> ${esc(view.followUp)}</p>` : ""}
          <div class="rx-sign"><div class="rx-sign-line"></div>Doctor's Signature</div>
        </section>
      </div>
      <div class="rx-foot">
        <div>Visiting Hours : ${esc(c.visitingHours)} &nbsp;|&nbsp; Mobile : ${esc(c.mobile)}</div>
        <div>${esc(c.footerNote)}</div>
      </div>
      <div class="rx-meta">${esc(view.rxId)} &bull; Generated by MediVault &bull; ${esc(c.disclaimer)}</div>
    </div>`;
  }

  /* ---------- PDF (jsPDF, vector text) ---------- */
  function buildPdf(view) {
    const { jsPDF } = root.jspdf;
    const doc = new jsPDF({ unit: "mm", format: "a4" });
    const c = view.clinic;
    const L = 12; // left text margin
    const R = 198; // right text edge
    const DIV = 62; // vertical divider x
    const BODY_TOP = 50;
    const BODY_BOTTOM = 268;

    const color = (rgb) => doc.setTextColor(rgb[0], rgb[1], rgb[2]);

    function frame() {
      // header
      color(NAVY);
      doc.setFont("helvetica", "bold").setFontSize(14);
      doc.text(view.doctorName, L, 17);
      doc.setFontSize(7.5);
      doc.text(c.doctorCredentials, L, 22.5);
      doc.text(c.doctorTitle, L, 26.5);
      doc.setFont("helvetica", "normal").setFontSize(7);
      color(GREY);
      doc.text(c.registration, L, 30.5);

      // logo
      doc.setDrawColor(...GREEN).setLineWidth(0.6);
      doc.circle(105, 19, 7);
      doc.setFillColor(...GREEN);
      doc.rect(103.7, 14.8, 2.6, 8.4, "F");
      doc.rect(100.8, 17.7, 8.4, 2.6, "F");
      doc.setFont("helvetica", "bold").setFontSize(6.5);
      color(NAVY);
      c.clinicShortLines.forEach((ln, i) => doc.text(ln, 105, 29.5 + i * 3, { align: "center" }));

      // chamber
      color(GREEN);
      doc.setFont("helvetica", "bold").setFontSize(10);
      doc.text(`Chamber : ${c.clinicName}`, R, 16, { align: "right" });
      color(GREY);
      doc.setFont("helvetica", "normal").setFontSize(7.5);
      doc.text(c.addressLine1, R, 22, { align: "right" });
      doc.text(c.addressLine2, R, 26, { align: "right" });
      doc.text(`Phone : ${c.phone}`, R, 30, { align: "right" });
      doc.text(`Email : ${c.email}`, R, 34, { align: "right" });

      // rules + patient bar
      doc.setDrawColor(...NAVY).setLineWidth(0.3);
      doc.line(10, 40, 200, 40);
      color(NAVY);
      doc.setFontSize(9);
      doc.setFont("helvetica", "bold");
      doc.text("Name :", L, 45.5);
      doc.text("Age / Sex :", 116, 45.5);
      doc.text("Date :", 160, 45.5);
      doc.setFont("helvetica", "normal");
      const nameTxt = `${view.patientName} (${view.patientId})`;
      doc.text(doc.splitTextToSize(nameTxt, 78)[0], L + 12, 45.5);
      doc.text(view.ageSex || "-", 116 + 19, 45.5);
      doc.text(view.date, 160 + 10, 45.5);
      doc.line(10, 49, 200, 49);

      // divider
      doc.line(DIV, 49, DIV, BODY_BOTTOM);

      // footer band
      doc.setFillColor(...BAND);
      doc.rect(10, 270, 190, 11, "F");
      color(NAVY);
      doc.setFontSize(7.5);
      doc.text(`Visiting Hours : ${c.visitingHours}   |   Mobile : ${c.mobile}`, 105, 274.5, { align: "center" });
      doc.text(c.footerNote, 105, 278.2, { align: "center" });
    }

    frame();

    // left column (page 1 only)
    let ly = BODY_TOP + 6;
    const leftW = DIV - L - 4;
    const leftSection = (title, text) => {
      if (!text || ly > BODY_BOTTOM - 6) return;
      doc.setFont("helvetica", "bold").setFontSize(7.5);
      color(GREEN);
      doc.text(title.toUpperCase(), L, ly);
      ly += 4;
      doc.setFont("helvetica", "normal").setFontSize(8.5);
      color(NAVY);
      const lines = doc.splitTextToSize(text, leftW);
      for (const ln of lines) {
        if (ly > BODY_BOTTOM - 4) return;
        doc.text(ln, L, ly);
        ly += 4;
      }
      ly += 3;
    };
    leftSection("Complaints", view.complaints);
    leftSection("Vitals", view.vitals.join("\n"));
    leftSection("Diagnosis", view.diagnosis);
    leftSection("Investigations", view.investigations);

    // right column
    const RX = DIV + 6;
    const rightW = R - RX;
    let y = BODY_TOP + 14;
    color(NAVY);
    doc.setFont("times", "bolditalic").setFontSize(28);
    doc.text("Rx", RX, y);
    y += 11;

    const newPage = () => {
      doc.addPage();
      frame();
      y = BODY_TOP + 8;
    };

    for (const m of view.medications) {
      const titleLines = doc.splitTextToSize(`${m.no}.  ${m.title}`, rightW);
      const detailLines = m.detail ? doc.splitTextToSize(m.detail, rightW - 6) : [];
      const need = titleLines.length * 5 + detailLines.length * 4.2 + 4;
      if (y + need > 250) newPage();
      doc.setFont("helvetica", "bold").setFontSize(10.5);
      color(NAVY);
      doc.text(titleLines, RX, y);
      y += titleLines.length * 5;
      if (detailLines.length) {
        doc.setFont("helvetica", "normal").setFontSize(9);
        color(GREY);
        doc.text(detailLines, RX + 6, y);
        y += detailLines.length * 4.2;
      }
      y += 4;
    }

    if (view.instructions) {
      const lines = doc.splitTextToSize(view.instructions, rightW);
      if (y + 6 + lines.length * 4.4 > 250) newPage();
      y += 2;
      doc.setFont("helvetica", "bold").setFontSize(7.5);
      color(GREEN);
      doc.text("ADVICE / INSTRUCTIONS", RX, y);
      y += 4.5;
      doc.setFont("helvetica", "normal").setFontSize(9.5);
      color(NAVY);
      doc.text(lines, RX, y);
      y += lines.length * 4.4 + 2;
    }

    if (view.followUp) {
      if (y > 248) newPage();
      doc.setFont("helvetica", "bold").setFontSize(9.5);
      color(NAVY);
      doc.text(`Follow-up on: ${view.followUp}`, RX, y + 3);
    }

    // signature on the last page
    doc.setDrawColor(...NAVY).setLineWidth(0.3);
    doc.line(150, 258, 196, 258);
    doc.setFont("helvetica", "normal").setFontSize(7.5);
    color(GREY);
    doc.text("Doctor's Signature", 173, 262, { align: "center" });

    // meta line + page numbers
    const total = doc.getNumberOfPages();
    for (let i = 1; i <= total; i++) {
      doc.setPage(i);
      doc.setFont("helvetica", "normal").setFontSize(6.5);
      color(GREY);
      doc.text(`${view.rxId} • Generated by MediVault • ${c.disclaimer}`, 105, 286, { align: "center" });
      if (total > 1) doc.text(`Page ${i} of ${total}`, 198, 286, { align: "right" });
    }
    return doc;
  }

  /* ---------- DOCX (editable in Word / Google Docs / LibreOffice) ---------- */
  function buildDocx(view) {
    const d = root.docx;
    const {
      Document, Paragraph, TextRun, Table, TableRow, TableCell,
      WidthType, BorderStyle, AlignmentType, ShadingType, HeightRule,
    } = d;
    const c = view.clinic;
    const G = "4A7D52", N = "1E293B", GR = "64748B", BANDHEX = "DCEADA";

    const none = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
    const line = { style: BorderStyle.SINGLE, size: 6, color: N };
    const noB = { top: none, bottom: none, left: none, right: none };

    const run = (text, o = {}) =>
      new TextRun({ text: String(text ?? ""), font: "Calibri", size: o.size || 18, bold: o.bold, italics: o.italics, color: o.color || N, break: o.br });
    const para = (kids, o = {}) =>
      new Paragraph({
        children: Array.isArray(kids) ? kids : [kids],
        alignment: o.align,
        spacing: { before: o.before || 0, after: o.after ?? 40 },
        shading: o.shading,
      });
    const cell = (children, width, o = {}) =>
      new TableCell({
        children,
        width: { size: width, type: WidthType.DXA },
        borders: o.borders || noB,
        margins: { top: 80, bottom: 80, left: 120, right: 120 },
        verticalAlign: o.valign,
      });

    // header
    const header = new Table({
      width: { size: 10772, type: WidthType.DXA },
      columnWidths: [4300, 2000, 4472],
      rows: [
        new TableRow({
          children: [
            cell(
              [
                para(run(view.doctorName, { size: 28, bold: true })),
                para(run(c.doctorCredentials, { size: 15, bold: true })),
                para(run(c.doctorTitle, { size: 15, bold: true })),
                para(run(c.registration, { size: 14, color: GR })),
              ],
              4300
            ),
            cell(
              [
                para(run("✚", { size: 44, bold: true, color: G }), { align: AlignmentType.CENTER, after: 0 }),
                ...c.clinicShortLines.map((t) => para(run(t, { size: 13, bold: true }), { align: AlignmentType.CENTER, after: 0 })),
              ],
              2000
            ),
            cell(
              [
                para(run(`Chamber : ${c.clinicName}`, { size: 20, bold: true, color: G }), { align: AlignmentType.RIGHT }),
                para(run(c.addressLine1, { size: 15, color: GR }), { align: AlignmentType.RIGHT, after: 10 }),
                para(run(c.addressLine2, { size: 15, color: GR }), { align: AlignmentType.RIGHT, after: 10 }),
                para(run(`Phone : ${c.phone}`, { size: 15, color: GR }), { align: AlignmentType.RIGHT, after: 10 }),
                para(run(`Email : ${c.email}`, { size: 15, color: GR }), { align: AlignmentType.RIGHT, after: 10 }),
              ],
              4472
            ),
          ],
        }),
      ],
    });

    // patient bar
    const barB = { top: line, bottom: line, left: none, right: none };
    const bar = new Table({
      width: { size: 10772, type: WidthType.DXA },
      columnWidths: [5200, 2900, 2672],
      rows: [
        new TableRow({
          children: [
            cell([para([run("Name :  ", { bold: true, size: 19 }), run(`${view.patientName} (${view.patientId})`, { size: 19 })], { after: 0 })], 5200, { borders: barB }),
            cell([para([run("Age / Sex :  ", { bold: true, size: 19 }), run(view.ageSex || "-", { size: 19 })], { after: 0 })], 2900, { borders: barB }),
            cell([para([run("Date :  ", { bold: true, size: 19 }), run(view.date, { size: 19 })], { after: 0 })], 2672, { borders: barB }),
          ],
        }),
      ],
    });

    // body
    const secTitle = (t) => para(run(t.toUpperCase(), { size: 15, bold: true, color: G }), { before: 120, after: 30 });
    const secText = (t) =>
      String(t)
        .split("\n")
        .map((ln) => para(run(ln, { size: 17 }), { after: 20 }));
    const leftKids = [];
    const addLeft = (title, text) => {
      if (!text) return;
      leftKids.push(secTitle(title), ...secText(text));
    };
    addLeft("Complaints", view.complaints);
    addLeft("Vitals", view.vitals.join("\n"));
    addLeft("Diagnosis", view.diagnosis);
    addLeft("Investigations", view.investigations);
    if (!leftKids.length) leftKids.push(para(run(" ")));

    const rightKids = [para(run("Rx", { size: 56, bold: true, italics: true }), { after: 80 })];
    for (const m of view.medications) {
      rightKids.push(para(run(`${m.no}.  ${m.title}`, { size: 21, bold: true }), { before: 80, after: 10 }));
      if (m.detail) rightKids.push(para(run(`      ${m.detail}`, { size: 18, color: GR }), { after: 40 }));
    }
    if (view.instructions) {
      rightKids.push(secTitle("Advice / Instructions"), ...secText(view.instructions));
    }
    if (view.followUp) {
      rightKids.push(para([run("Follow-up on: ", { bold: true, size: 19 }), run(view.followUp, { size: 19 })], { before: 160 }));
    }
    rightKids.push(
      para(run("______________________________", { color: N }), { align: AlignmentType.RIGHT, before: 700, after: 0 }),
      para(run("Doctor's Signature", { size: 15, color: GR }), { align: AlignmentType.RIGHT })
    );

    const body = new Table({
      width: { size: 10772, type: WidthType.DXA },
      columnWidths: [2500, 8272],
      rows: [
        new TableRow({
          height: { value: 10800, rule: HeightRule.ATLEAST },
          children: [
            cell(leftKids, 2500, { borders: { ...noB, right: line } }),
            cell(rightKids, 8272),
          ],
        }),
      ],
    });

    const footer = new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 120, after: 60 },
      shading: { type: ShadingType.CLEAR, fill: BANDHEX, color: "auto" },
      children: [
        run(`Visiting Hours : ${c.visitingHours}   |   Mobile : ${c.mobile}`, { size: 15 }),
        run(c.footerNote, { size: 15, br: 1 }),
      ],
    });
    const meta = para(run(`${view.rxId} • Generated by MediVault • ${c.disclaimer}`, { size: 13, color: GR }), { align: AlignmentType.CENTER });

    return new Document({
      creator: "MediVault",
      title: `Prescription ${view.rxId}`,
      sections: [
        {
          properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 500, bottom: 500, left: 567, right: 567 } } },
          children: [header, bar, body, footer, meta],
        },
      ],
    });
  }

  /* ---------- outputs ---------- */
  function pdfBlob(view) {
    return buildPdf(view).output("blob");
  }
  async function docxBlob(view) {
    return root.docx.Packer.toBlob(buildDocx(view));
  }
  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result || "").split(",", 2)[1] || "");
      r.onerror = () => reject(new Error("Could not read generated PDF."));
      r.readAsDataURL(blob);
    });
  }
  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  const api = { CLINIC_PROFILE, buildView, fileBase, renderHtml, buildPdf, buildDocx, pdfBlob, docxBlob, blobToBase64, download };
  root.RxDoc = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : window);
