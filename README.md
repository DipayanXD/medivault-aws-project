# MediVault — Internal Hospital Management, Automated Backup & Recovery System

**BCA College Project: Automated Backup Solution Using AWS**

MediVault is an internal hospital management and serverless disaster recovery platform built from zero on **Amazon Web Services (AWS)**. Doctors and Administrators manage fictional patient profiles, auto-saved prescriptions, and clinical documents (`≤ 2 MB`) backed by private **Amazon S3 (Versioning ON)**, **AWS Lambda (Python 3.12)**, **Amazon API Gateway (HTTP API)**, **Amazon EventBridge**, **Amazon SNS**, and **least-privilege AWS IAM**.

> **Zero Mock Data & Internal Only:** No patient portal, no hardcoded AWS keys, and no simulated backup bars—every action runs live against AWS S3, Lambda, EventBridge, and SNS.

---

## Serverless Architecture

```text
MediVault Internal Hospital Web App (HTML5 / CSS3 / Vanilla JS on S3)
                                  │
                                  │  HTTPS (fetch + CORS + X-User-Role)
                                  ▼
                    Amazon API Gateway (HTTP API)
      ┌───────────────────────────┴───────────────────────────┐
      ▼                                                       ▼
MediVaultApiFunction (Python 3.12)               AutomatedBackupFunction (Python 3.12)
  • GET/POST/PUT/DELETE /patients                  • POST /backup (Admin-only via API)
  • GET/POST/PUT        /prescriptions             • Scheduled trigger via EventBridge
  • GET/POST            /records/upload (≤2 MB)    • Copies ALL input/ → output/
  • GET                 /backup/status  (Admin)    • Logs to metadata/backup-history.json
  • GET                 /versions       (Admin)    • Sends real Amazon SNS Email Alerts
  • POST                /restore        (Admin)
  • POST                /schedule       (Admin)
      │                                                       ▲
      ▼                                                       │
  Amazon S3 (Private + S3 Versioning ON)           Amazon EventBridge
  ├── Source Bucket:                               (5-min test / Daily / Weekly)
  │     ├── input/patients/<PAT-ID>.json
  │     ├── input/prescriptions/<PAT-ID>/<RX-ID>.json
  │     └── input/records/<PAT-ID>/<filename>
  └── Backup Bucket:
        ├── output/... (full mirrored copies + S3 Versions)
        └── metadata/  (backup-history.json, settings.json)
```

---

## Role-Based Access Control (RBAC Matrix)

Permissions are centrally declared in `ROLE_PERMISSIONS` inside both [frontend/app.js](frontend/app.js) and [backend/api_lambda.py](backend/api_lambda.py), and enforced server-side via the `X-User-Role` HTTP header (`403 Forbidden` on unauthorized calls):

| Permission Flag | Capability | Doctor | Administrator |
| --- | --- | --- | --- |
| `patients:view` | View patient directory & clinical profiles | Yes | Yes |
| `patients:create` | Create new patient profiles (`input/patients/`) | Yes | Yes |
| `patients:manage` | Edit patient profiles & delete from Source S3 | No | Yes |
| `records:view` | View uploaded medical records | Yes | Yes |
| `records:upload` | Upload medical documents (`≤ 2 MB` validation) | Yes | Yes |
| `prescriptions:view` | View patient prescriptions | Yes | Yes |
| `prescriptions:write` | Create & update prescriptions (`input/prescriptions/`) | Yes | Yes |
| `backup:view` | View Backup Management & Backup History | No | Yes |
| `backup:manage` | Run backups, change schedule & restore S3 versions | No | Yes |
| `system:settings` | View live AWS infrastructure diagnostics | No | Yes |

---

## Repository Structure

```text
medivault-aws/
├── frontend/
│   ├── index.html              # Semantic HTML5 internal portal (Doctor + Admin views)
│   ├── styles.css              # Minimalist healthcare SaaS design system
│   └── app.js                  # Vanilla JS with API_BASE_URL (line 8), RBAC & AWS fetch
├── backend/
│   ├── api_lambda.py           # MediVaultApiFunction (RBAC + clinical CRUD + restore/schedule)
│   └── backup_lambda.py        # AutomatedBackupFunction (EventBridge + Admin POST /backup + SNS)
├── aws/
│   ├── iam-policy.json                # Least-privilege Lambda execution policy (Source-only delete)
│   ├── team-developer-iam-policy.json # Scoped IAM group policy for Members E, H, D, C
│   └── s3-frontend-policy.json        # Public read policy strictly for static frontend bucket
├── DEPLOYMENT.md               # Step-by-step AWS Console guide & Viva Demo Checklist
└── README.md                   # Architecture, RBAC matrix, and Future Scope
```

---

## Setup & Deployment

Follow [DEPLOYMENT.md](DEPLOYMENT.md) step-by-step in the AWS Management Console, then paste your API Gateway Invoke URL into `API_BASE_URL` on **line 8** of [frontend/app.js](frontend/app.js).

---

## Future Scope (Staff Login & Multi-Role Expansion)

Authentication screens and passwords are intentionally omitted in Phase 1 so clinical and cloud backup workflows can be demonstrated cleanly during academic evaluation. The codebase is architected for zero-rewrite upgrades in Phase 2:

1. **Amazon Cognito User Pools + JWT Authorizer:** Replace the preview `Doctor | Admin` workspace switcher with Cognito staff sign-in and derive `X-User-Role` from verified JWT `cognito:groups` claims in API Gateway / Lambda.
2. **Additional Hospital Roles:** Activate the pre-modeled `receptionist`, `nurse`, and `lab_tech` entries inside `ROLE_PERMISSIONS` without rewriting routes or UI components.
3. **KMS Encryption & Compliance Auditing:** Enable AWS KMS customer-managed keys on S3 buckets and automated CloudWatch Alarms on failed backup metrics.
