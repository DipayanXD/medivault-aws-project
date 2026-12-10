# AWS Deployment & Viva Verification Guide — MediVault

This guide provides step-by-step **AWS Management Console** instructions (zero Terraform or CLI required) to deploy **MediVault – Hospital Data Backup & Recovery System** on 100% real AWS serverless services.

> **Important:** Choose **one AWS Region** (for example, `ap-south-1` Mumbai or `us-east-1` N. Virginia) and create every resource in that same region. Keep your **12-digit AWS Account ID** (visible in the top-right AWS Console account menu) ready.

---

## Step 1 — Create the 3 Amazon S3 Buckets

S3 bucket names must be globally unique across all AWS accounts (use lowercase letters, numbers, and hyphens, such as your initials and roll number).

### 1A. Source S3 Bucket (Private + Versioning Enabled)
1. Open **AWS Console &rarr; Amazon S3 &rarr; Create bucket**.
2. **Bucket name:** e.g., `medivault-source-<unique-id>`
3. **AWS Region:** Select your chosen region.
4. **Block Public Access settings for this bucket:** Keep **Block *all* public access** checked (**ON**).
5. **Bucket Versioning:** Select **Enable**.
6. Click **Create bucket**.

### 1B. Backup S3 Bucket (Private + Versioning Enabled)
1. Click **Create bucket**.
2. **Bucket name:** e.g., `medivault-backup-<unique-id>`
3. **AWS Region:** Same region as Step 1A.
4. **Block Public Access settings for this bucket:** Keep **Block *all* public access** checked (**ON**).
5. **Bucket Versioning:** Select **Enable**.
6. Click **Create bucket**.

### 1C. Frontend Static Website Hosting Bucket (Public Read Only)
1. Click **Create bucket**.
2. **Bucket name:** e.g., `medivault-web-<unique-id>`
3. **AWS Region:** Same region as Step 1A.
4. **Block Public Access settings for this bucket:** **Uncheck** *Block all public access* and check the acknowledgement checkbox (required strictly for static website hosting; Source and Backup buckets remain completely private).
5. Click **Create bucket**.
6. Open `medivault-web-<unique-id>` &rarr; **Properties** &rarr; scroll to **Static website hosting** &rarr; **Edit**:
   - Select **Enable**
   - Hosting type: **Host a static website**
   - Index document: `index.html`
   - Click **Save changes** and copy the **Bucket website endpoint** URL (e.g., `http://medivault-web-<unique-id>.s3-website.ap-south-1.amazonaws.com`).
7. Open the **Permissions** tab &rarr; **Bucket policy** &rarr; **Edit**.
8. Open `aws/s3-frontend-policy.json`, replace `YOUR-FRONTEND-BUCKET-NAME` with `medivault-web-<unique-id>`, paste it into the policy editor, and click **Save changes**.

---

## Step 2 — Create the Amazon SNS Topic & Confirm Email Subscription

1. Open **AWS Console &rarr; Amazon SNS &rarr; Topics &rarr; Create topic**.
2. **Type:** Select **Standard** *(email subscriptions are not supported on FIFO topics)*.
3. **Name:** `BackupAlerts`
4. Click **Create topic** and copy the **Topic ARN** (e.g., `arn:aws:sns:ap-south-1:123456789012:BackupAlerts`).
5. Click **Create subscription**:
   - **Protocol:** `Email`
   - **Endpoint:** Enter the email address where you want to receive upload, backup, failure, and restore reports.
6. Click **Create subscription**.
7. **CRITICAL:** Check your inbox for *AWS Notification - Subscription Confirmation*, click **Confirm subscription**, and refresh the SNS console until the subscription status reads **Confirmed**.

---

## Step 3 — Create the Least-Privilege IAM Policy & Role

1. Open **AWS Console &rarr; IAM &rarr; Policies &rarr; Create policy**.
2. Switch to the **JSON** editor tab.
3. Open `aws/iam-policy.json` from this repository and replace all 4 placeholders:
   - `YOUR-SOURCE-BUCKET-NAME` &rarr; `medivault-source-<unique-id>`
   - `YOUR-BACKUP-BUCKET-NAME` &rarr; `medivault-backup-<unique-id>`
   - `YOUR-AWS-REGION` &rarr; e.g., `ap-south-1`
   - `YOUR-AWS-ACCOUNT-ID` &rarr; your 12-digit AWS Account ID
4. Click **Next**, name the policy `MediVaultLeastPrivilegePolicy`, and click **Create policy**.
5. Open **IAM &rarr; Roles &rarr; Create role**:
   - **Trusted entity type:** `AWS service`
   - **Use case:** `Lambda`
   - Click **Next**.
6. Search for and check `MediVaultLeastPrivilegePolicy`, then click **Next**.
7. **Role name:** `MediVaultLambdaRole`
8. Click **Create role**.

---

## Step 4 — Deploy Both AWS Lambda Functions (Python 3.12)

### 4A. Deploy `AutomatedBackupFunction`
1. Open **AWS Console &rarr; AWS Lambda &rarr; Create function**.
2. Select **Author from scratch**:
   - **Function name:** `AutomatedBackupFunction`
   - **Runtime:** `Python 3.12`
   - **Permissions &rarr; Execution role:** Choose **Use an existing role** &rarr; select `MediVaultLambdaRole`.
3. Click **Create function**.
4. In the **Code** tab:
   - Rename `lambda_function.py` to `backup_lambda.py` (or create `backup_lambda.py`) and paste the complete contents of `backend/backup_lambda.py`.
   - Click **Deploy**.
   - Scroll down to **Runtime settings &rarr; Edit** and change **Handler** to:
     ```text
     backup_lambda.lambda_handler
     ```
     Click **Save**.
5. Go to **Configuration &rarr; General configuration &rarr; Edit**:
   - **Memory:** `256 MB`
   - **Timeout:** `30 sec`
   - Click **Save**.
6. Go to **Configuration &rarr; Environment variables &rarr; Edit** and add:

   | Key | Value |
   | --- | --- |
   | `SOURCE_BUCKET` | `medivault-source-<unique-id>` |
   | `BACKUP_BUCKET` | `medivault-backup-<unique-id>` |
   | `SNS_TOPIC_ARN` | `arn:aws:sns:<region>:<account-id>:BackupAlerts` |
   | `SOURCE_PREFIX` | `input/` |
   | `BACKUP_PREFIX` | `output/` |
   | `METADATA_PREFIX` | `metadata/` |
   | `ALLOWED_ORIGIN` | `*` *(or your exact S3 website endpoint URL)* |

### 4B. Deploy `MediVaultApiFunction`
1. Open **AWS Console &rarr; AWS Lambda &rarr; Create function**.
2. Select **Author from scratch**:
   - **Function name:** `MediVaultApiFunction`
   - **Runtime:** `Python 3.12`
   - **Permissions &rarr; Execution role:** Choose **Use an existing role** &rarr; select `MediVaultLambdaRole`.
3. Click **Create function**.
4. In the **Code** tab:
   - Create/rename the file to `api_lambda.py` and paste the complete contents of `backend/api_lambda.py`.
   - Click **Deploy**.
   - Under **Runtime settings &rarr; Edit**, set **Handler** to:
     ```text
     api_lambda.lambda_handler
     ```
     Click **Save**.
5. Go to **Configuration &rarr; General configuration &rarr; Edit**:
   - **Memory:** `256 MB`
   - **Timeout:** `30 sec`
   - Click **Save**.
6. Go to **Configuration &rarr; Environment variables &rarr; Edit** and add:

   | Key | Value |
   | --- | --- |
   | `SOURCE_BUCKET` | `medivault-source-<unique-id>` |
   | `BACKUP_BUCKET` | `medivault-backup-<unique-id>` |
   | `SNS_TOPIC_ARN` | `arn:aws:sns:<region>:<account-id>:BackupAlerts` |
   | `SOURCE_PREFIX` | `input/` |
   | `BACKUP_PREFIX` | `output/` |
   | `METADATA_PREFIX` | `metadata/` |
   | `EVENTBRIDGE_RULE_NAME` | `MediVaultBackupSchedule` |
   | `MAX_FILE_SIZE_BYTES` | `2097152` |
   | `ALLOWED_ORIGIN` | `*` *(or your exact S3 website endpoint URL)* |

---

## Step 5 — Configure Amazon API Gateway (HTTP API + CORS)

1. Open **AWS Console &rarr; Amazon API Gateway &rarr; Create API**.
2. Choose **HTTP API &rarr; Build**.
3. **API name:** `medivault-backup-api`
4. Under **Integrations**, click **Add integration**:
   - Integration type: **Lambda** &rarr; select `MediVaultApiFunction`
   - Add a second integration: **Lambda** &rarr; select `AutomatedBackupFunction`
5. Click **Next** and configure all 6 routes:
   - `POST` `/upload` &rarr; `MediVaultApiFunction`
   - `GET` `/files` &rarr; `MediVaultApiFunction`
   - `GET` `/versions` &rarr; `MediVaultApiFunction`
   - `POST` `/restore` &rarr; `MediVaultApiFunction`
   - `POST` `/schedule` &rarr; `MediVaultApiFunction`
   - `POST` `/backup` &rarr; `AutomatedBackupFunction`
   *(If the creation wizard only attaches one integration initially, create the API first and then add/attach the remaining routes under **Develop &rarr; Routes**.)*
6. Click **Next** for **Stages**: keep `$default` with **Auto-deploy** enabled &rarr; **Next** &rarr; **Create**.
7. Open **Develop &rarr; CORS &rarr; Configure**:
   - **Access-Control-Allow-Origin:** `*` *(or your exact S3 Static Website URL)*
   - **Access-Control-Allow-Headers:** `content-type`, `authorization`, `x-requested-with`
   - **Access-Control-Allow-Methods:** `GET`, `POST`, `OPTIONS`
   - Click **Save**.
8. Open **Stages** (or the API overview page) and copy the **Invoke URL** (e.g., `https://abc123xyz.execute-api.ap-south-1.amazonaws.com`).

---

## Step 6 — Configure Amazon EventBridge Rule (`MediVaultBackupSchedule`)

> **Note:** Create a classic **EventBridge Rule** named `MediVaultBackupSchedule` (rather than EventBridge Scheduler) so `MediVaultApiFunction`'s **Save Schedule** (`POST /schedule`) can update the rule expression directly via `events:PutRule`.

### During Testing / College Viva (Every 5 Minutes)
1. Open **AWS Console &rarr; Amazon EventBridge &rarr; Rules &rarr; Create rule**.
2. **Name:** `MediVaultBackupSchedule`
3. **Event bus:** `default`
4. **Rule type:** Select **Schedule** and click **Continue to create rule** *(stay in EventBridge Rules if prompted about EventBridge Scheduler)*.
5. **Schedule pattern:** Choose **A schedule that runs at a regular rate, such as every 10 minutes** &rarr; set **Rate expression** to `5` `Minutes` (`rate(5 minutes)`).
6. Click **Next**.
7. **Target:**
   - **Target types:** `AWS service`
   - **Select a target:** `Lambda function`
   - **Function:** `AutomatedBackupFunction`
8. Click **Next** through tags, review, and click **Create rule**.

### For Daily Production (After Viva)
- Either switch the schedule to **Daily** or **Weekly** inside the MediVault **Backup Management** UI and click **Save Schedule**, or edit `MediVaultBackupSchedule` in the EventBridge Console to `rate(1 day)` or `cron(0 18 * * ? *)`.
- *Cost-saving tip:* Disable `MediVaultBackupSchedule` after grading if you do not want continuous 5-minute test runs.

---

## Step 7 — Update `API_BASE_URL` & Deploy `frontend/` to S3

1. Open `frontend/app.js`.
2. Update **line 8** with your API Gateway **Invoke URL** from Step 5 (with **no trailing slash**):
   ```javascript
   const API_BASE_URL = "https://abc123xyz.execute-api.ap-south-1.amazonaws.com";
   ```
3. Save `frontend/app.js`.
4. Open **AWS Console &rarr; Amazon S3 &rarr; `medivault-web-<unique-id>` &rarr; Upload**.
5. Upload `index.html`, `styles.css`, and `app.js` directly into the **root** of `medivault-web-<unique-id>`.
6. Open your **Bucket website endpoint** URL (`http://medivault-web-<unique-id>.s3-website.<region>.amazonaws.com`).
7. Confirm the sidebar status pill turns green (**Connected to AWS**) and **Settings** displays real S3 bucket names and `Enabled` versioning status.

---

## Step 8 — End-to-End Viva Verification Checklist

### Test 1: Positive End-to-End Test (Upload &rarr; S3 `input/` &rarr; Backup &rarr; S3 `output/` &rarr; SNS Email)
1. Open the **Hospital Files** view in MediVault.
2. Choose Department `Radiology`, keep `Hospital Administrator`, add a fictional note, and upload a valid document under 2 MB (e.g., `Patient_Report_001.pdf` or `Lab_Report_023.pdf`).
3. Click **Upload to Source S3**.
4. **Verify:**
   - The UI shows the stored `input/Patient_Report_001.pdf` key, Source Version ID, and `SNS MessageId`.
   - The document appears in **Dashboard** and **Hospital Files** with status **`Pending`**.
   - In AWS S3 Console, confirm `input/Patient_Report_001.pdf` exists in `medivault-source-<unique-id>`.
5. Click **Backup Now** on the Dashboard (or wait up to 5 minutes for EventBridge).
6. **Verify:**
   - The UI confirms files copied, bytes transferred, duration, and `SNS MessageId`.
   - Status changes from **`Pending`** to **`Backed Up`**.
   - In AWS S3 Console, confirm `output/Patient_Report_001.pdf` exists in `medivault-backup-<unique-id>` with a real **Version ID**.
   - Confirm your email inbox received **`MediVault Backup Report: Success`** from Amazon SNS.
   - Check **Backup History** in MediVault and CloudWatch Logs (`/aws/lambda/AutomatedBackupFunction`).

### Test 2: Negative Test — File Size &gt; 2 MB Rejection (Client + Server)
1. **Frontend Validation Check:**
   - In **Hospital Files**, select or drop any file larger than **2.00 MB** (e.g., a 2.5 MB PDF).
   - **Verify:** MediVault immediately blocks submission, marks the size badge red, and displays the exact message:
     > *The file size is too large; it cannot be uploaded. Please reduce your file size to under 2 MB.*
2. **Backend HTTP 413 Server-Side Check:**
   - Run the following PowerShell snippet (replacing `<API_URL>` with your API Gateway Invoke URL) to prove `MediVaultApiFunction` rejects oversized payloads even when bypassing the browser:
   ```powershell
   $oversizeBytes = New-Object byte[] (2MB + 1024)
   $body = @{
     fileName    = "oversize_test_report.pdf"
     department  = "Radiology"
     uploadedBy  = "Faculty Reviewer"
     notes       = "Negative validation check"
     contentType = "application/pdf"
     fileContent = [Convert]::ToBase64String($oversizeBytes)
   } | ConvertTo-Json

   try {
     Invoke-RestMethod -Method Post -Uri "<API_URL>/upload" -ContentType "application/json" -Body $body
   } catch {
     $_.Exception.Response.StatusCode.value__
     $reader = New-Object System.IO.StreamReader($_.Exception.Response.GetResponseStream())
     $reader.ReadToEnd()
   }
   ```
   - **Verify:** API Gateway returns **HTTP `413`** with `"The file size is too large; it cannot be uploaded. Please reduce your file size to under 2 MB."` and nothing is written to Source S3.

### Test 3: S3 Versioning &amp; Disaster Recovery Test
1. Upload a second updated copy of `Patient_Report_001.pdf` (under 2 MB) in **Hospital Files** and click **Backup Now**.
2. Open **AWS Console &rarr; S3 &rarr; `medivault-source-<unique-id>` &rarr; `input/`** and delete `Patient_Report_001.pdf`.
3. Refresh MediVault and open **Restore Files**.
4. **Verify:** `Patient_Report_001.pdf` appears under **Backed-Up Documents** tagged **`Deleted from Source (Retained)`**.
5. Click **View Versions** to load real S3 Version IDs (`GET /versions`), select the **previous** (earlier) version, and click **Restore Selected Version** (`POST /restore`).
6. **Verify:**
   - The earlier version is copied back into `medivault-source-<unique-id>/input/Patient_Report_001.pdf`.
   - Your inbox receives the **`MediVault File Restored`** SNS notification email.
   - **Backup History** logs the **`Restored`** audit entry with its `SNS MessageId`.
