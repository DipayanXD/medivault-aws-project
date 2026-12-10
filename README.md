# MediVault — Hospital Data Backup & Recovery System

**BCA Final-Year Cloud Computing Project: Automated Backup Solution Using AWS**

MediVault is a 100% serverless, real-AWS hospital document intake, automated replication, versioning, and disaster recovery application. It replaces manual backup scripts with event-driven cloud automation across **Amazon S3**, **AWS Lambda (Python 3.12)**, **Amazon API Gateway (HTTP API)**, **Amazon EventBridge**, **Amazon SNS**, and **AWS IAM**.

> **Zero Mock Data Policy:** Every dashboard metric, file listing, backup execution, S3 Version ID lookup, restore operation, and email alert runs directly against live AWS services.

---

## Serverless Architecture

```text
MediVault Web Application (HTML5 / CSS3 / Vanilla JS hosted on S3)
                            │
                            │  HTTPS (fetch + CORS)
                            ▼
             Amazon API Gateway (HTTP API)
   ┌─────────────┬──────────┴──────────┬──────────────┐
   ▼             ▼                     ▼              ▼
POST /upload  GET /files        GET /versions    POST /backup
              POST /restore     POST /schedule        │
   │             │                     │              ▼
   └─────────────┴──────────┬──────────┘   AutomatedBackupFunction
                            ▼              (Python 3.12 + boto3)
                  MediVaultApiFunction                │
                  (Python 3.12 + boto3)    ▲          │
                            │              │          │
                            ▼      Amazon EventBridge │
                        Amazon S3  (5-min test /      │
               ┌────────────┴────────────┐ Daily /    │
               ▼                         ▼ Weekly)    ▼
      Source S3 Bucket          Backup S3 Bucket   Amazon SNS
      (input/ + Versioning)     (output/ +         (Real Email Alerts
                                 metadata/ +        for Success,
                                 Versioning)        Failure & Restore)
```

---

## Core Capabilities

- **Secure Document Intake (`POST /upload`):** Validates file extensions (`.pdf`, `.png`, `.jpg`, `.jpeg`, `.txt`, `.docx`, `.xlsx`, `.csv`) and enforces a strict **2.00 MB** (`2,097,152` bytes) cap both in browser JavaScript and server-side Lambda (returning HTTP `413` on oversized payloads).
- **Automated & On-Demand Replication (`AutomatedBackupFunction`):** Triggered automatically by **Amazon EventBridge** or manually via **Backup Now (`POST /backup`)**. Copies documents from Source S3 (`input/`) to Backup S3 (`output/`) with `MetadataDirective="COPY"`, updates `metadata/backup-history.json`, and emails detailed **Amazon SNS** reports on both success and failure.
- **Live Sync & Retained Backup Detection (`GET /files`):** Compares Source and Backup buckets in real time to classify documents as `Backed Up` or `Pending`, while surfacing **Retained Backup-Only** files even if deleted from Source S3.
- **S3 Versioned Disaster Recovery (`GET /versions`, `POST /restore`):** Queries real Amazon S3 object Version IDs in Backup S3 and restores any chosen historical version back to Source S3 (`input/`), logging the restore event and sending an SNS confirmation email.
- **Dynamic Schedule Management (`POST /schedule`):** Updates `metadata/settings.json` and synchronizes the `MediVaultBackupSchedule` EventBridge rule across 5-minute testing, daily, or weekly intervals.
- **Least-Privilege Security (`aws/iam-policy.json`):** Zero `*FullAccess` policies and zero AWS credentials in frontend code. Source and Backup buckets remain completely private with **Block All Public Access: ON** and **S3 Versioning: Enabled**.

---

## Repository Structure

```text
medivault-aws/
├── frontend/
│   ├── index.html              # Semantic HTML5 MediVault dashboard (all 6 views)
│   ├── styles.css              # Minimalist healthcare SaaS CSS3 styling
│   └── app.js                  # Vanilla JS wired to real API Gateway (API_BASE_URL at line 8)
├── backend/
│   ├── backup_lambda.py        # AutomatedBackupFunction (EventBridge + POST /backup + SNS + history)
│   └── api_lambda.py           # MediVaultApiFunction (/upload, /files, /versions, /restore, /schedule)
├── aws/
│   ├── iam-policy.json         # Least-privilege IAM policy for both Lambdas
│   └── s3-frontend-policy.json # Public read policy strictly for frontend hosting bucket
├── DEPLOYMENT.md               # Step-by-step AWS Console setup + Viva Verification Checklist
└── README.md                   # Project overview, architecture, team roles, and viva talking points
```

---

## Quick Start

Follow the complete AWS Console deployment guide in [DEPLOYMENT.md](DEPLOYMENT.md), then update `API_BASE_URL` on **line 8** of [frontend/app.js](frontend/app.js) with your Amazon API Gateway Invoke URL before uploading `frontend/` to your S3 Static Website Hosting bucket.

---

## Suggested BCA Team Roles

| Role | Responsibility |
| --- | --- |
| **Cloud Infrastructure & IAM Lead** | Provisions private Source/Backup S3 buckets with Versioning, static website bucket, SNS topic, and least-privilege IAM role (`aws/iam-policy.json`). |
| **Serverless Backend Engineer** | Deploys `AutomatedBackupFunction` (`backup_lambda.py`), `MediVaultApiFunction` (`api_lambda.py`), API Gateway HTTP API routes, and EventBridge rule. |
| **Frontend UI/UX Developer** | Configures `API_BASE_URL` in `frontend/app.js`, deploys static assets, and validates responsive layouts and client-side 2 MB negative testing. |
| **QA & Disaster Recovery Presenter** | Demonstrates positive upload/backup, >2 MB HTTP `413` rejection, S3 deletion recovery from Backup Version History, and CloudWatch/SNS verification during viva. |

---

## Viva Talking Points

1. **Why Serverless instead of EC2 cron jobs?** AWS Lambda + EventBridge removes idle server patching and OS cron failures; you pay only per millisecond of backup execution.
2. **How is accidental deletion or ransomware overwrite handled?** Both buckets use **S3 Versioning**, and `AutomatedBackupFunction` replicates objects into a separate Backup bucket (`output/`). Even if Source S3 objects are deleted, MediVault restores exact historical Version IDs.
3. **Why enforce the 2 MB limit in both JS and Lambda?** Client-side validation prevents wasted bandwidth and gives instant UX feedback, while Lambda's `MAX_FILE_SIZE_BYTES` check (`413 Payload Too Large`) guarantees security even if an attacker calls API Gateway directly.
4. **How are credentials protected?** The browser talks solely to Amazon API Gateway over HTTPS; the Lambdas obtain short-lived STS credentials automatically from `MediVaultLambdaRole` with permissions restricted to exact bucket, SNS topic, EventBridge rule, and log group ARNs.
5. **How are failures caught immediately?** `AutomatedBackupFunction` logs structured JSON errors to Amazon CloudWatch, appends a `Failed` audit entry to `metadata/backup-history.json`, and publishes an immediate `"MediVault Backup Report: FAILED"` email via Amazon SNS.
