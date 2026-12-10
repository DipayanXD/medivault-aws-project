# AWS Deployment & Viva Verification Guide — MediVault

This guide walks through deploying **MediVault – Internal Hospital Management, Backup & Recovery System** cleanly in the **AWS Management Console** (zero CLI or Terraform required) using 100% real AWS serverless services.

> **Important:** Deploy all AWS resources in **`eu-north-1` (Europe — Stockholm)** under AWS Account **`337664200394`** to match your S3 buckets (`medivault-source-148`, `medivault-backup`, `medivault-web`).

---

## Step 0 — Configure Team IAM Group &amp; Member Permissions (AWS Admin Only)

Run this step once as the **AWS Account Administrator** so Members **E, H, D, and C** can work independently in parallel across S3, SNS, IAM (`MediVault*` roles/policies only), Lambda, EventBridge, API Gateway, and CloudWatch without billing or privilege-escalation access.

| Team Member | Assigned Phases &amp; AWS Services |
| --- | --- |
| **Member E** | Phase 1–2: S3 Source/Backup buckets (`medivault-source-148`, `medivault-backup`), SNS topic `BackupAlerts` &amp; subscriptions, sharing ARN/bucket config. |
| **Member C** | Phase 1–2: Project IAM role/policy (`MediVaultLambdaRole`, `MediVaultLeastPrivilegePolicy`) &amp; EventBridge rule `MediVaultBackupSchedule`. |
| **Member H** | Phase 2–3: `AutomatedBackupFunction` Lambda deploy/test &amp; frontend-backend integration (`medivault-web`). |
| **Member D** | Phase 2–3: `MediVaultApiFunction` Lambda deploy/test &amp; API Gateway HTTP API routes/CORS integration. |

1. Open **AWS Console &rarr; IAM &rarr; Policies &rarr; Create policy &rarr; JSON**.
2. Paste the full contents of `aws/team-developer-iam-policy.json` (already scoped to Account `337664200394`, region `eu-north-1`, `medivault-*` buckets, `MediVault*` / `AutomatedBackupFunction` Lambdas, `BackupAlerts` SNS, `MediVault*` EventBridge rules, API Gateway, CloudWatch Logs, and `iam:PassRole` restricted strictly to `MediVault*` roles for `lambda.amazonaws.com` &amp; `events.amazonaws.com`).
3. Click **Next**, name the policy **`MediVaultDeveloperGroupPolicy`** *(exact name matches the self-modification protection Deny statement inside the policy)*, and click **Create policy**.
4. Open **IAM &rarr; User groups &rarr; Create group**:
   - **User group name:** `MediVaultDevelopers`
   - **Attach permissions policies:** Select **`MediVaultDeveloperGroupPolicy`**
   - Click **Create user group**.
5. Open **IAM &rarr; Users &rarr; Create user** for each team member (`member-e`, `member-h`, `member-d`, `member-c`), enable **AWS Management Console access**, and add all 4 users to the **`MediVaultDevelopers`** group.

---

## Step 1 — Create the 3 Amazon S3 Buckets (with S3 Versioning)

S3 bucket names must be globally unique across AWS (include your initials or roll number).

### 1A. Source S3 Bucket (Private + Versioning Enabled)
1. Open **AWS Console &rarr; Amazon S3 &rarr; Create bucket**.
2. **Bucket name:** `medivault-source-148`
3. **AWS Region:** `Europe (Stockholm) eu-north-1`
4. **Block Public Access settings:** Keep **Block *all* public access** checked (**ON**).
5. **Bucket Versioning:** Select **Enable**.
6. Click **Create bucket**.

### 1B. Backup S3 Bucket (Private + Versioning Enabled)
1. Click **Create bucket**.
2. **Bucket name:** `medivault-backup`
3. **AWS Region:** `Europe (Stockholm) eu-north-1` (same region as Step 1A).
4. **Block Public Access settings:** Keep **Block *all* public access** checked (**ON**).
5. **Bucket Versioning:** Select **Enable**.
6. Click **Create bucket**.

### 1C. Frontend Static Hosting Bucket (Public Read Only)
1. Click **Create bucket**.
2. **Bucket name:** `medivault-web`
3. **AWS Region:** `Europe (Stockholm) eu-north-1` (same region as Step 1A).
4. **Block Public Access settings:** **Uncheck** *Block all public access* and check the acknowledgement box (strictly for the static website hosting bucket; Source and Backup buckets remain private).
5. Click **Create bucket**.
6. Open `medivault-web` &rarr; **Properties &rarr; Static website hosting &rarr; Edit**:
   - **Static website hosting:** `Enable`
   - **Hosting type:** `Host a static website`
   - **Index document:** `index.html`
   - Save and copy the **Bucket website endpoint** URL (e.g., `http://medivault-web.s3-website.eu-north-1.amazonaws.com`).
7. Open **Permissions &rarr; Bucket policy &rarr; Edit**, paste `aws/s3-frontend-policy.json` (already configured for `arn:aws:s3:::medivault-web/*`), and click **Save changes**.

---

## Step 2 — Create the Amazon SNS Topic & Confirm Email Subscription

1. Open **AWS Console &rarr; Amazon SNS &rarr; Topics &rarr; Create topic**.
2. **Type:** **Standard** *(required for email subscriptions)*.
3. **Name:** `BackupAlerts`
4. Click **Create topic** and copy the **Topic ARN**.
5. Click **Create subscription**:
   - **Protocol:** `Email`
   - **Endpoint:** Your notification email address.
6. Click **Create subscription**.
7. **CRITICAL:** Open your email inbox, find *AWS Notification - Subscription Confirmation*, and click **Confirm subscription**. Verify status shows **Confirmed** in the SNS Console.

---

## Step 3 — Create Least-Privilege IAM Policy & Role

1. Open **AWS Console &rarr; IAM &rarr; Policies &rarr; Create policy &rarr; JSON**.
2. Paste the contents of `aws/iam-policy.json` directly into the editor (all ARNs are pre-configured for account `337664200394`, region `eu-north-1`, and buckets `medivault-source-148` / `medivault-backup`).
   *(Note: `s3:DeleteObject` is scoped strictly to `medivault-source-148` so `medivault-backup` remains protected against deletion.)*
3. Name the policy `MediVaultLeastPrivilegePolicy` and click **Create policy**.
4. Go to **IAM &rarr; Roles &rarr; Create role**:
   - **Trusted entity:** `AWS service` &rarr; **Use case:** `Lambda`
   - Attach `MediVaultLeastPrivilegePolicy`
   - **Role name:** `MediVaultLambdaRole`
   - Click **Create role**.

---

## Step 4 — Deploy Both AWS Lambda Functions (Python 3.12)

### 4A. `AutomatedBackupFunction` (`backend/backup_lambda.py`)
1. Open **AWS Lambda &rarr; Create function &rarr; Author from scratch**:
   - **Function name:** `AutomatedBackupFunction`
   - **Runtime:** `Python 3.12`
   - **Execution role:** Use existing role &rarr; `MediVaultLambdaRole`
2. In **Code**, create/rename the handler file to `backup_lambda.py`, paste `backend/backup_lambda.py`, and click **Deploy**.
3. Under **Runtime settings &rarr; Edit**, set **Handler** to `backup_lambda.lambda_handler`.
4. Under **Configuration &rarr; General configuration**, set **Memory** `256 MB` and **Timeout** `30 sec`.
5. Under **Configuration &rarr; Environment variables**, add:

   | Key | Value |
   | --- | --- |
   | `SOURCE_BUCKET` | `medivault-source-148` |
   | `BACKUP_BUCKET` | `medivault-backup` |
   | `SNS_TOPIC_ARN` | `arn:aws:sns:eu-north-1:337664200394:BackupAlerts` |
   | `SOURCE_PREFIX` | `input/` |
   | `BACKUP_PREFIX` | `output/` |
   | `METADATA_PREFIX` | `metadata/` |
   | `ALLOWED_ORIGIN` | `*` *(or your S3 website endpoint)* |

### 4B. `MediVaultApiFunction` (`backend/api_lambda.py`)
1. Open **AWS Lambda &rarr; Create function &rarr; Author from scratch**:
   - **Function name:** `MediVaultApiFunction`
   - **Runtime:** `Python 3.12`
   - **Execution role:** Use existing role &rarr; `MediVaultLambdaRole`
2. In **Code**, create/rename the file to `api_lambda.py`, paste `backend/api_lambda.py`, and click **Deploy**.
3. Under **Runtime settings &rarr; Edit**, set **Handler** to `api_lambda.lambda_handler`.
4. Under **Configuration &rarr; General configuration**, set **Memory** `256 MB` and **Timeout** `30 sec`.
5. Under **Configuration &rarr; Environment variables**, add:

   | Key | Value |
   | --- | --- |
   | `SOURCE_BUCKET` | `medivault-source-148` |
   | `BACKUP_BUCKET` | `medivault-backup` |
   | `SNS_TOPIC_ARN` | `arn:aws:sns:eu-north-1:337664200394:BackupAlerts` |
   | `SOURCE_PREFIX` | `input/` |
   | `BACKUP_PREFIX` | `output/` |
   | `METADATA_PREFIX` | `metadata/` |
   | `EVENTBRIDGE_RULE_NAME` | `MediVaultBackupSchedule` |
   | `MAX_FILE_SIZE_BYTES` | `2097152` |
   | `ALLOWED_ORIGIN` | `*` *(or your S3 website endpoint)* |

---

## Step 5 — Configure Amazon API Gateway (HTTP API + RBAC CORS)

1. Open **AWS Console &rarr; Amazon API Gateway &rarr; Create API &rarr; HTTP API &rarr; Build**.
2. **API name:** `medivault-hospital-api`
3. Create integrations for `MediVaultApiFunction` and `AutomatedBackupFunction`, and configure **all** routes on the `$default` stage (with **Auto-deploy** enabled):

   | Method | Resource Path | Lambda Target | Access Level |
   | --- | --- | --- | --- |
   | `GET` | `/patients` | `MediVaultApiFunction` | Doctor &amp; Admin |
   | `POST` | `/patients` | `MediVaultApiFunction` | Doctor &amp; Admin |
   | `PUT` | `/patients/{patientId}` | `MediVaultApiFunction` | Admin Only (`403` for Doctor) |
   | `DELETE` | `/patients/{patientId}` | `MediVaultApiFunction` | Admin Only (`403` for Doctor) |
   | `GET` | `/prescriptions` | `MediVaultApiFunction` | Doctor &amp; Admin |
   | `POST` | `/prescriptions` | `MediVaultApiFunction` | Doctor &amp; Admin |
   | `PUT` | `/prescriptions/{prescriptionId}` | `MediVaultApiFunction` | Doctor &amp; Admin |
   | `GET` | `/records` | `MediVaultApiFunction` | Doctor &amp; Admin |
   | `POST` | `/records/upload` | `MediVaultApiFunction` | Doctor &amp; Admin |
   | `GET` | `/backup/status` | `MediVaultApiFunction` | Admin Only (`403` for Doctor) |
   | `GET` | `/versions` | `MediVaultApiFunction` | Admin Only (`403` for Doctor) |
   | `POST` | `/restore` | `MediVaultApiFunction` | Admin Only (`403` for Doctor) |
   | `POST` | `/schedule` | `MediVaultApiFunction` | Admin Only (`403` for Doctor) |
   | `POST` | `/backup` | `AutomatedBackupFunction` | Admin Only (`403` for Doctor) |

4. Open **Develop &rarr; CORS &rarr; Configure** and set **exact** CORS settings (explicitly allowing `X-User-Role`):
   - **Access-Control-Allow-Origin:** `*` *(or your S3 Static Website URL)*
   - **Access-Control-Allow-Methods:** `GET`, `POST`, `PUT`, `DELETE`, `OPTIONS`
   - **Access-Control-Allow-Headers:** `Content-Type`, `Accept`, `X-User-Role`
   - Click **Save**.
5. Copy the API **Invoke URL** from **Stages** (e.g., `https://abc123xyz.execute-api.eu-north-1.amazonaws.com`).

---

## Step 6 — Configure Amazon EventBridge Rule (`MediVaultBackupSchedule`)

> **Important:** Create a classic **EventBridge Rule** named `MediVaultBackupSchedule` so `MediVaultApiFunction` (`POST /schedule`) can dynamically update its rate expression via `events:PutRule`.

1. Open **AWS Console &rarr; Amazon EventBridge &rarr; Rules &rarr; Create rule**.
2. **Name:** `MediVaultBackupSchedule`
3. **Rule type:** Select **Schedule** &rarr; **Continue to create rule** *(stay in EventBridge Rules)*.
4. **Rate expression:** `5` `Minutes` (`rate(5 minutes)`) for college viva testing.
5. **Target:** `AWS service` &rarr; `Lambda function` &rarr; `AutomatedBackupFunction`.
6. Create the rule. *(After viva, switch to `Daily` or `Weekly` inside MediVault's Backup Management view or disable the rule.)*

---

## Step 7 — Update `API_BASE_URL` & Host `frontend/` on S3

1. Open `frontend/app.js`.
2. Update **line 8** with your API Gateway **Invoke URL** (no trailing slash):
   ```javascript
   const API_BASE_URL = "https://abc123xyz.execute-api.eu-north-1.amazonaws.com";
   ```
3. Upload `frontend/index.html`, `frontend/styles.css`, and `frontend/app.js` directly to the **root** of `medivault-web`.
4. Open your S3 **Bucket website endpoint** URL and verify the topbar AWS pill turns green (**Connected**).

---

## Step 8 — End-to-End Viva Demo Checklist

### Part A: Doctor Workflow & Negative Testing
1. Verify the bottom Workspace Role switcher defaults to **Doctor** (`Dr. Clinical Mode`).
2. **RBAC Check:** Confirm **Backup Management**, **Backup History**, **Restore Files**, and **System Settings** are completely hidden from the sidebar.
3. Open **Patients &rarr; + New Patient**, enter a fictional profile (e.g., `Aarav Sharma`, `9876543210`, `Cardiology`), and save. Verify `input/patients/PAT-1001.json` is auto-saved in Source S3.
4. Open **Prescriptions**, select `PAT-1001`, enter Doctor `Dr. Meera Iyer`, Diagnosis, and at least one Medication, and click **Save Prescription to Source S3**. Verify `input/prescriptions/PAT-1001/RX-2001.json` is created.
5. Open **Medical Records**, select `PAT-1001`, and upload a valid `< 2 MB` document (e.g., `Lab_Report_023.pdf`). Verify `input/records/PAT-1001/Lab_Report_023.pdf` is created.
6. **Negative Test (&gt; 2 MB):** Select a file larger than `2.00 MB` in **Medical Records** and verify immediate rejection with:
   > *The file size is too large; it cannot be uploaded. Please reduce your file size to under 2 MB.*
   - Optional direct server check in PowerShell (proving Lambda enforces `413` + `403` RBAC):
   ```powershell
   # Verify HTTP 403 when Doctor calls Admin /backup
   try {
     Invoke-RestMethod -Method Post -Uri "<API_URL>/backup" -Headers @{"X-User-Role"="doctor"} -Body "{}" -ContentType "application/json"
   } catch { $_.Exception.Response.StatusCode.value__ }
   ```

### Part B: Administrator Backup, Versioning & Disaster Recovery
1. Click **Admin** in the bottom role switcher (`Hospital Administrator`).
2. Open **Backup Management** and observe `patients/PAT-1001.json`, `prescriptions/PAT-1001/RX-2001.json`, and `records/PAT-1001/Lab_Report_023.pdf` all listed as **`Pending`** in Source S3 (`input/`).
3. Click **Backup Now**.
4. **Verify:**
   - All 3 asset types replicate to Backup S3 (`output/`) and flip to **`Backed Up`**.
   - Your email receives **`MediVault Backup Report: Success`** from Amazon SNS.
   - **Backup History** logs the `Manual` `Success` entry with its real `SNS MessageId`.
5. **Versioning & Disaster Recovery Test:**
   - Update prescription `RX-2001` (or edit/delete `PAT-1001` as Admin) and click **Backup Now** (or wait 5 minutes for EventBridge).
   - If you deleted `PAT-1001` from Source S3, open **Restore Files** and observe `patients/PAT-1001.json` marked **`Deleted from Source (Retained)`**.
   - Click **View Versions**, choose an earlier S3 Version ID, and click **Restore Version**.
   - Confirm **`MediVault Data Restored`** arrives via SNS email, the patient/prescription is restored back into Source S3 (`input/`), and **Patients** / **Prescriptions** immediately displays the recovered data.

### Part C: Team IAM Permissions &amp; Isolation Verification (8-Point Check)
1. **Console Access:** Sign in as each `MediVaultDevelopers` user (Members E, H, D, C) and confirm S3, Lambda, SNS, EventBridge, API Gateway, IAM (read + `MediVault*`), and CloudWatch open without Access Denied errors.
2. **Resource Creation &amp; Management:** Verify Member E manages `medivault-*` buckets and `BackupAlerts`, Member C manages `MediVaultLeastPrivilegePolicy` / `MediVaultLambdaRole` / `MediVaultBackupSchedule`, Member H manages `AutomatedBackupFunction`, and Member D manages `MediVaultApiFunction` / API Gateway HTTP API.
3. **Lambda Deployment &amp; Invocation:** Test saving code edits and running a console Test event on both `AutomatedBackupFunction` and `MediVaultApiFunction`.
4. **S3 Upload &amp; Backup Operations:** Upload a test object to `medivault-source-148/input/` and run `AutomatedBackupFunction` to verify copy into `medivault-backup/output/`.
5. **SNS Notifications:** Publish a test message on `BackupAlerts` and confirm delivery.
6. **EventBridge Scheduled Trigger:** Enable `MediVaultBackupSchedule` and confirm CloudWatch records a `Scheduled` run.
7. **API Gateway Integration:** Invoke `GET /patients` and `POST /backup` (`X-User-Role: admin`) via the Invoke URL.
8. **CloudWatch Logs &amp; Security Guardrails:** Confirm members can read `/aws/lambda/AutomatedBackupFunction` and `/aws/lambda/MediVaultApiFunction` logs, while **Billing Dashboard**, **IAM User creation**, and attaching **`AdministratorAccess`** remain **explicitly denied**.
