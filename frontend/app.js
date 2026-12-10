/**
 * MediVault — Internal Hospital Management, Automated Backup & Recovery System
 * Vanilla JavaScript client with extensible RBAC (`ROLE_PERMISSIONS`) and real AWS API calls.
 * No mock datasets, no patient portal, no hardcoded AWS credentials.
 */

// Paste your deployed Amazon API Gateway HTTP API Invoke URL here (no trailing slash):
const API_BASE_URL = "https://YOUR-API-ID.execute-api.YOUR-REGION.amazonaws.com";

const MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024; // 2,097,152 bytes (strictly 2 MB)
const ALLOWED_EXTENSIONS = [".pdf", ".png", ".jpg", ".jpeg", ".txt", ".docx", ".xlsx"];
const OVERSIZE_ERROR_MESSAGE =
  "The file size is too large; it cannot be uploaded. Please reduce your file size to under 2 MB.";

// Extensible RBAC permission registry (plug Cognito / JWT roles here in Future Scope)
const ROLE_PERMISSIONS = {
  doctor: new Set([
    "patients:view",
    "patients:create",
    "records:view",
    "records:upload",
    "prescriptions:view",
    "prescriptions:write",
  ]),
  admin: new Set([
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
  role: "doctor", // "doctor" | "admin"
  activeView: "overview",
  searchQuery: "",
  selectedPatientId: null,
  editingPatientId: null,
  editingRxId: null,
  selectedRecordFile: null,
  selectedRecordValid: false,
  backupCategoryFilter: "all",
  selectedRestoreKey: null,
  busy: {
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
  appShell: document.getElementById("appShell"),
  sidebarBackdrop: document.getElementById("sidebarBackdrop"),
  sidebarCollapseBtn: document.getElementById("sidebarCollapseBtn"),
  sidebarCloseBtn: document.getElementById("sidebarCloseBtn"),
  mobileMenuBtn: document.getElementById("mobileMenuBtn"),
  brandHomeLink: document.getElementById("brandHomeLink"),
  adminNavSection: document.getElementById("adminNavSection"),
  navItems: Array.from(document.querySelectorAll(".nav-item[data-view]")),
  views: Array.from(document.querySelectorAll(".view")),
  roleBtnDoctor: document.getElementById("roleBtnDoctor"),
  roleBtnAdmin: document.getElementById("roleBtnAdmin"),
  roleHeaderBadge: document.getElementById("roleHeaderBadge"),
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

  // Admin Mount Containers
  backupViewMount: document.getElementById("backupViewMount"),
  historyViewMount: document.getElementById("historyViewMount"),
  restoreViewMount: document.getElementById("restoreViewMount"),
  settingsViewMount: document.getElementById("settingsViewMount"),
};

/* ---------- Core Helpers & RBAC ---------- */
function hasPermission(permission) {
  if (!permission) return true;
  const perms = ROLE_PERMISSIONS[state.role];
  return Boolean(perms && perms.has(permission));
}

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

async function apiRequest(path, options = {}) {
  const response = await fetch(`${getApiBase()}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-User-Role": state.role,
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
  if (!response.ok) {
    const err = new Error(data.error || `HTTP ${response.status} from API Gateway`);
    err.status = response.status;
    throw err;
  }
  return data;
}

/* ---------- Role Switching & Navigation ---------- */
function applyRoleWorkspace(newRole, { skipRefresh = false } = {}) {
  state.role = newRole === "admin" ? "admin" : "doctor";
  const isAdmin = state.role === "admin";

  dom.roleBtnDoctor.classList.toggle("active", !isAdmin);
  dom.roleBtnAdmin.classList.toggle("active", isAdmin);
  dom.roleHeaderBadge.dataset.role = state.role;
  dom.roleHeaderBadge.textContent = isAdmin ? "Hospital Administrator" : "Dr. Clinical Mode";
  dom.adminNavSection.classList.toggle("hidden", !isAdmin);

  const currentViewPerm = VIEW_CONFIG[state.activeView]?.permission;
  if (currentViewPerm && !hasPermission(currentViewPerm)) {
    switchView("overview");
  }

  renderAllViews();
  addNotification(
    "Workspace Role Switched",
    `Active role changed to ${isAdmin ? "Administrator" : "Doctor"} (X-User-Role: ${state.role}).`
  );

  if (!skipRefresh && isApiConfigured()) {
    refreshAllData({ silent: true });
  }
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
  if (typeof window.renderAdminBackupViews === "function" && hasPermission("backup:view")) {
    window.renderAdminBackupViews();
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
  } else if (typeof window.renderAdminOverview === "function") {
    window.renderAdminOverview();
  }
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
          <td><button type="button" class="btn btn-ghost btn-sm" data-edit-rx="${escapeHtml(rx.prescriptionId)}">Edit</button></td>
        </tr>`
        )
        .join("")
    : '<tr><td colspan="4" class="empty-cell">No prescriptions yet.</td></tr>';

  const patRecs = state.data.records.filter((r) => r.patientId === patient.patientId);
  dom.detailRecordsBody.innerHTML = patRecs.length
    ? patRecs
        .map(
          (rec) => `
        <tr>
          <td class="mono">${escapeHtml(rec.fileName)}</td>
          <td>${escapeHtml(rec.department)}</td>
          <td>${escapeHtml(formatBytes(rec.sizeBytes))}</td>
        </tr>`
        )
        .join("")
    : '<tr><td colspan="3" class="empty-cell">No medical records uploaded yet.</td></tr>';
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
              <button type="button" class="btn btn-ghost btn-sm" data-print-rx="${escapeHtml(rx.prescriptionId)}">Print</button>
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
        .map(
          (rec) => `
        <tr>
          <td class="mono">${escapeHtml(rec.fileName)}</td>
          <td class="mono">${escapeHtml(rec.patientId)}</td>
          <td>${escapeHtml(rec.department)}</td>
          <td>${escapeHtml(rec.fileType)}</td>
          <td>${escapeHtml(formatBytes(rec.sizeBytes))}</td>
          <td>${escapeHtml(formatTimestamp(rec.uploadedAt))}</td>
          <td class="mono">${escapeHtml(rec.s3Key)}</td>
        </tr>`
        )
        .join("")
    : `<tr><td colspan="7" class="empty-cell">${isApiConfigured() ? "No matching medical records found." : "Connect API Gateway or test 2 MB file validation above."}</td></tr>`;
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
      "Configure <code>API_BASE_URL</code> in <code>frontend/app.js</code> (line 8) to save patients to Source S3."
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
    <input type="text" class="med-name" placeholder="Medication (e.g., Paracetamol 500mg)" value="${escapeHtml(med.name || "")}" required>
    <input type="text" class="med-dosage" placeholder="Dosage (e.g., 1 tab)" value="${escapeHtml(med.dosage || "")}">
    <input type="text" class="med-freq" placeholder="Frequency (e.g., Twice daily)" value="${escapeHtml(med.frequency || "")}">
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
      duration: row.querySelector(".med-dur").value.trim(),
    }))
    .filter((m) => m.name);

  if (!patientId || !doctorName || !diagnosis || medications.length === 0) {
    setBanner(dom.rxFeedbackBanner, "error", "Select a patient and provide Doctor Name, Diagnosis, and at least one Medication.");
    return;
  }

  if (!isApiConfigured()) {
    setBanner(dom.rxFeedbackBanner, "warning", "Configure <code>API_BASE_URL</code> in <code>frontend/app.js</code> (line 8) to save prescriptions to Source S3.");
    return;
  }

  const payload = {
    patientId,
    doctorName,
    diagnosis,
    medications,
    instructions: dom.rxInstructionsInput.value.trim(),
    followUpDate: dom.rxFollowUpInput.value,
  };

  state.busy.rxSave = true;
  setButtonLoading(dom.rxSubmitBtn, true, "Auto-Saving to S3...");
  try {
    const isEdit = Boolean(state.editingRxId);
    const res = await apiRequest(
      isEdit ? `/prescriptions/${encodeURIComponent(state.editingRxId)}` : "/prescriptions",
      { method: isEdit ? "PUT" : "POST", body: JSON.stringify(payload) }
    );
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

function openRxPrintModal(rxId) {
  const rx = state.data.prescriptions.find((item) => item.prescriptionId === rxId);
  if (!rx) return;
  const medsRows = (rx.medications || [])
    .map(
      (m, i) => `
      <tr>
        <td>${i + 1}</td>
        <td><strong>${escapeHtml(m.name)}</strong></td>
        <td>${escapeHtml(m.dosage || "—")}</td>
        <td>${escapeHtml(m.frequency || "—")}</td>
        <td>${escapeHtml(m.duration || "—")}</td>
      </tr>`
    )
    .join("");
  dom.rxPrintContent.innerHTML = `
    <div class="print-sheet">
      <div class="print-sheet-header">
        <div>
          <strong style="font-size:18px;color:#0F2942;">MediVault Hospital</strong>
          <div class="muted-text">Internal Clinical Prescription Record</div>
        </div>
        <div class="mono" style="text-align:right;">
          <div>${escapeHtml(rx.prescriptionId)}</div>
          <div>${escapeHtml(formatTimestamp(rx.updatedAt || rx.createdAt))}</div>
        </div>
      </div>
      <p><strong>Patient:</strong> ${escapeHtml(rx.patientName || rx.patientId)} (<span class="mono">${escapeHtml(rx.patientId)}</span>)</p>
      <p><strong>Doctor:</strong> ${escapeHtml(rx.doctorName)} &nbsp;|&nbsp; <strong>Diagnosis:</strong> ${escapeHtml(rx.diagnosis)}</p>
      <table class="data-table" style="margin:12px 0;">
        <thead><tr><th>#</th><th>Medication</th><th>Dosage</th><th>Frequency</th><th>Duration</th></tr></thead>
        <tbody>${medsRows}</tbody>
      </table>
      <p><strong>Instructions:</strong> ${escapeHtml(rx.instructions || "Standard clinical follow-up.")}</p>
      <p><strong>Follow-up Date:</strong> ${escapeHtml(rx.followUpDate || "As advised")}</p>
    </div>
  `;
  dom.rxPrintBackdrop.classList.remove("hidden");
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
      "Configure <code>API_BASE_URL</code> in <code>frontend/app.js</code> (line 8) to upload to Source S3."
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

  dom.roleBtnDoctor.addEventListener("click", () => applyRoleWorkspace("doctor"));
  dom.roleBtnAdmin.addEventListener("click", () => applyRoleWorkspace("admin"));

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
    const printBtn = e.target.closest("[data-print-rx]");
    if (printBtn) return openRxPrintModal(printBtn.dataset.printRx);
  });
  dom.detailRxBody.addEventListener("click", (e) => {
    const editBtn = e.target.closest("[data-edit-rx]");
    if (editBtn) loadRxIntoEditor(editBtn.dataset.editRx);
  });
  dom.closeRxPrintBtn.addEventListener("click", () => dom.rxPrintBackdrop.classList.add("hidden"));
  dom.doneRxPrintBtn.addEventListener("click", () => dom.rxPrintBackdrop.classList.add("hidden"));
  dom.printRxSheetBtn.addEventListener("click", () => window.print());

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
}

function init() {
  resetRxEditor();
  bindCoreEvents();
  if (typeof window.initAdminBackupViews === "function") {
    window.initAdminBackupViews();
  }
  applyRoleWorkspace("doctor", { skipRefresh: true });
  renderNotifications();
  refreshAllData({ silent: true });
}

document.addEventListener("DOMContentLoaded", init);
