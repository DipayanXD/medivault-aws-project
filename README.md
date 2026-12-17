# MediVault — Internal Hospital Management, Automated Backup & Recovery System

**BCA College Project: Automated Backup Solution Using AWS**

MediVault is an internal hospital management and serverless disaster recovery platform built from zero on **Amazon Web Services (AWS)**. Staff sign in with **Amazon Cognito User Pools** (SRP flow, role groups `Doctor` and `Administrator`), manage fictional patient profiles, auto-saved prescriptions (with PDF/DOCX export), and clinical documents (`≤ 2 MB`) backed by private **Amazon S3 (Versioning ON)**, **AWS Lambda (Python 3.12)**, **Amazon API Gateway (HTTP API + JWT Authorizer)**, **Amazon EventBridge**, **Amazon SNS**, and **least-privilege AWS IAM**.

> **Zero Mock Data & Internal Only:** No patient portal, no public sign-up, no hardcoded AWS keys/pool IDs, and no simulated backup bars—every action runs live against Amazon Cognito, API Gateway, AWS S3, Lambda, EventBridge, and SNS.

---

## Serverless Architecture

```text
MediVault Internal Hospital Web App (HTML5 / CSS3 / Vanilla JS on S3)
  │  • Amazon Cognito SRP Login (amazon-cognito-identity-js@6.3.22, sessionStorage)
  │  • Sends Access Token via Authorization: Bearer <token>
  ▼
Amazon API Gateway (HTTP API)
  ├── GET /health                         ──► Public (No JWT Authorizer)
  └── All Other Routes                    ──► Cognito JWT Authorizer (Issuer + Audience)
        │                                       │  Forwards verified cognito:groups
        ▼                                       ▼
MediVaultApiFunction (Python 3.12)      AutomatedBackupFunction (Python 3.12)
  • GET/POST      /patients   (Doc/Adm)   • POST /backup (Admin-only via JWT)
  • PUT/DELETE    /patients/{id} (Adm)    • Scheduled trigger via EventBridge (no JWT)
  • GET/POST/PUT  /prescriptions (Doc/Adm)• Copies ALL input/ → output/
  • GET/POST      /records*   (Doc/Adm)   • Logs to metadata/backup-history.json
  • GET           /backup/status (Adm)    • Sends real Amazon SNS Email Alerts
  • GET           /versions      (Adm)
  • POST          /restore       (Adm)
  • POST          /schedule      (Adm)
        │                                       ▲
        ▼                                       │
  Amazon S3 (Private + S3 Versioning ON)  Amazon EventBridge
  ├── Source Bucket:                      (5-min test / Daily / Weekly)
  │     ├── input/patients/<PAT-ID>.json
  │     ├── input/prescriptions/<PAT-ID>/<RX-ID>.json (+ .pdf)
  │     └── input/records/<PAT-ID>/<filename>
  └── Backup Bucket:
        ├── output/... (full mirrored copies + S3 Versions)
        └── metadata/  (backup-history.json, settings.json)
```

---

## Authentication & Role-Based Access Control (Cognito + RBAC)

Staff authentication uses **Amazon Cognito User Pools** (direct SRP authentication via `amazon-cognito-identity-js`—no Hosted UI) with tokens stored strictly in `sessionStorage` and cleared on logout or HTTP `401`. Public self-registration is disabled: staff accounts are created and assigned to groups exclusively by an AWS administrator.

- **Access Token (`Authorization: Bearer`):** Validated by the API Gateway HTTP API JWT Authorizer and checked inside **both** Lambdas via `event["requestContext"]["authorizer"]["jwt"]["claims"]["cognito:groups"]`. Missing/invalid claims return **`401 Unauthorized`**; authenticated users lacking the required group return **`403 Forbidden`**. Any spoofed `X-User-Role` header is ignored.
- **ID Token:** Read on the frontend strictly to display the signed-in staff email and role badge in the top bar (never used for backend authorization).
- **Group Permissions (`ROLE_PERMISSIONS`):** Declared in `frontend/app.js` (UI tab hiding convenience only), `backend/api_lambda.py`, and `backend/backup_lambda.py`:

| Permission Flag | Capability | `Doctor` | `Administrator` |
| --- | --- | --- | --- |
| `patients:view` | View patient directory & clinical profiles | Yes | Yes |
| `patients:create` | Create new patient profiles (`input/patients/`) | Yes | Yes |
| `patients:manage` | Edit patient profiles & delete from Source S3 | No | Yes |
| `records:view` | View uploaded medical records | Yes | Yes |
| `records:upload` | Upload medical documents (`≤ 2 MB` validation) | Yes | Yes |
| `prescriptions:view` | View patient prescriptions & print/PDF/DOCX | Yes | Yes |
| `prescriptions:write` | Create & update prescriptions + save PDF (`PUT /prescriptions/{id}`) | Yes | Yes |
| `backup:view` | View Backup Management & Backup History | No | Yes |
| `backup:manage` | Run manual `POST /backup`, change schedule & restore S3 versions | No | Yes |
| `system:settings` | View live AWS infrastructure diagnostics | No | Yes |

---

## Repository Structure

```text
medivault-aws/
├── frontend/
│   ├── index.html              # Semantic HTML5 login screen + portal (Doctor + Admin views)
│   ├── styles.css              # Minimalist healthcare SaaS design system + auth & print styles
│   └── app.js                  # MEDIVAULT_CONFIG placeholders, Cognito SRP auth, RBAC, RxDoc & fetch
├── backend/
│   ├── api_lambda.py           # MediVaultApiFunction (JWT claims + RBAC + clinical CRUD + restore/schedule)
│   └── backup_lambda.py        # AutomatedBackupFunction (EventBridge + Admin POST /backup JWT + SNS)
├── aws/
│   ├── iam-policy.json                # Least-privilege Lambda execution policy (Source-only delete)
│   ├── team-developer-iam-policy.json # Scoped IAM group policy for Members E, H, D, C
│   └── s3-frontend-policy.json        # Public read policy strictly for static frontend bucket
├── DEPLOYMENT.md               # Step-by-step AWS Console guide (Cognito, API GW JWT, Lambda, Viva Checklist)
└── README.md                   # Architecture, Cognito RBAC matrix, and Future Scope
```

---

## Setup & Deployment

1. Follow [DEPLOYMENT.md](DEPLOYMENT.md) step-by-step in the AWS Management Console to set up S3, SNS, IAM, the **Amazon Cognito User Pool** (`Doctor` & `Administrator` groups), both **Lambda functions** (with `COGNITO_USER_POOL_ID` and `COGNITO_CLIENT_ID` environment variables), and the **API Gateway HTTP API JWT Authorizer** + CORS (`Authorization` header).
2. Update the `MEDIVAULT_CONFIG` block at the top of [frontend/app.js](frontend/app.js) with your placeholders replaced by your API Gateway Invoke URL, Cognito User Pool ID (`eu-north-1_XXXXXXXXX`), and App Client ID (`YOUR_COGNITO_APP_CLIENT_ID`), then upload `frontend/` to `medivault-web`.

---

## Future Scope (Phase 2 Security & Role Expansion)

1. **Mandatory TOTP MFA:** Enable Software Token MFA in Amazon Cognito and add an in-app TOTP verification screen.
2. **Additional Hospital Roles:** Activate the pre-modeled `Receptionist`, `Nurse`, and `LabTechnician` Cognito groups inside `ROLE_PERMISSIONS` without rewriting routes or UI components.
3. **KMS Encryption & Compliance Auditing:** Enable AWS KMS customer-managed keys on S3 buckets and automated CloudWatch Alarms on failed backup metrics.
