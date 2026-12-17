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

## Step 4 — Create Amazon Cognito User Pool, Groups &amp; Staff Accounts

> **Important:** Public self-registration must stay **disabled**. Only an authorized AWS Administrator creates staff accounts and assigns them to the `Doctor` or `Administrator` Cognito group. *(If team members use `MediVaultDevelopers`, an AWS Account Admin should perform Step 4 in the Cognito Console.)*

### 4A. Create the User Pool (`eu-north-1`)
1. Open **AWS Console &rarr; Amazon Cognito &rarr; User pools &rarr; Create user pool**.
2. **Application type:** Select **Single-page application (SPA)** (or configure a traditional user pool without a client secret).
3. **Options for sign-in identifiers:** Select **Email**.
4. **Self-service sign-up:** Choose **Disable self-registration** (no public sign-up).
5. **Required attributes:** Keep `email` (leave optional extra required attributes unchecked so `NEW_PASSWORD_REQUIRED` works smoothly).
6. **Password policy:** Keep Cognito defaults (**Minimum 8 characters**, require uppercase, lowercase, numbers, and symbols).
7. **Multi-factor authentication (MFA):** Select **No MFA** for this academic portal (note: mandatory MFA would require an extra TOTP/SMS verification screen).
8. **Email delivery:** Select **Send email with Cognito** (sufficient for college testing/password reset codes).
9. **User pool name:** `medivault-staff-pool` &rarr; Click **Create user pool**.
10. Open the created pool and copy the **User pool ID** (placeholder: `eu-north-1_XXXXXXXXX`).

### 4B. Configure the App Client (No Secret, SRP Enabled)
1. In the user pool, open **App clients** (or **App integration &rarr; App clients**) and edit/create the SPA client named `medivault-web-spa`.
2. **Client secret:** Ensure **Generate client secret** is **OFF / Not generated** *(browsers cannot protect a client secret, and SRP fails if a secret exists)*.
3. **Authentication flows:** Enable:
   - `ALLOW_USER_SRP_AUTH` *(required for SRP sign-in via `amazon-cognito-identity-js`)*
   - `ALLOW_REFRESH_TOKEN_AUTH` *(required for `getSession()` silent token refresh)*
   - Disable **Refresh token rotation** if shown (because `amazon-cognito-identity-js` refreshes via `REFRESH_TOKEN_AUTH`) and keep **Token revocation** enabled.
4. **Hosted UI / Managed login:** Do **not** configure Hosted UI or OAuth redirect URLs—MediVault uses its own built-in MediVault-branded login screen.
5. Copy the **Client ID** (placeholder: `YOUR_COGNITO_APP_CLIENT_ID`).

### 4C. Create the Two Staff Groups
1. In the user pool, open **Groups &rarr; Create group** twice:
   - **Group 1:**
     - **Group name:** `Administrator` *(exact case)*
     - **Precedence:** `1`
     - **Description:** `Hospital Administrators - full clinical, backup, restore, and schedule access`
   - **Group 2:**
     - **Group name:** `Doctor` *(exact case)*
     - **Precedence:** `2`
     - **Description:** `Hospital Doctors - patient view/create, prescriptions, and medical record upload`

### 4D. Create Initial Staff Accounts &amp; Assign Groups
1. Open **Users &rarr; Create user**:
   - **Invitation message:** `Send an email invitation` *(or `Don't send an invitation` if setting a temporary password manually for demo)*.
   - **Email address:** e.g., `admin@medivault.example`
   - Check **Mark email address as verified**.
   - **Temporary password:** Set or generate a temporary password.
2. Click the newly created user &rarr; **Group memberships &rarr; Add user to group** &rarr; select **`Administrator`**.
3. Repeat for a Doctor user (e.g., `doctor@medivault.example`) and add them to **`Doctor`**.
   *(On first login in MediVault, each staff member signs in with their temporary password and completes the `NEW_PASSWORD_REQUIRED` prompt to set a permanent password.)*

---

## Step 5 — Deploy Both AWS Lambda Functions (Python 3.12)

### 5A. `AutomatedBackupFunction` (`backend/backup_lambda.py`)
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
   | `COGNITO_USER_POOL_ID` | `eu-north-1_XXXXXXXXX` *(your User Pool ID)* |
   | `COGNITO_CLIENT_ID` | `YOUR_COGNITO_APP_CLIENT_ID` *(your App Client ID)* |

### 5B. `MediVaultApiFunction` (`backend/api_lambda.py`)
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
   | `COGNITO_USER_POOL_ID` | `eu-north-1_XXXXXXXXX` *(your User Pool ID)* |
   | `COGNITO_CLIENT_ID` | `YOUR_COGNITO_APP_CLIENT_ID` *(your App Client ID)* |

---

## Step 6 — Configure Amazon API Gateway (HTTP API + JWT Authorizer + CORS)

1. Open **AWS Console &rarr; Amazon API Gateway &rarr; Create API &rarr; HTTP API &rarr; Build** (or open existing `medivault-hospital-api`).
2. **API name:** `medivault-hospital-api`
3. Create integrations for `MediVaultApiFunction` and `AutomatedBackupFunction`, and configure **all** routes on the `$default` stage (with **Auto-deploy** enabled):

   | Method | Resource Path | Lambda Target | JWT Authorizer | Allowed Cognito Group(s) |
   | --- | --- | --- | --- | --- |
   | `GET` | `/health` | `MediVaultApiFunction` | **None (Public)** | Public health check |
   | `GET` | `/patients` | `MediVaultApiFunction` | `medivault-cognito-jwt` | `Doctor`, `Administrator` |
   | `POST` | `/patients` | `MediVaultApiFunction` | `medivault-cognito-jwt` | `Doctor`, `Administrator` |
   | `PUT` | `/patients/{patientId}` | `MediVaultApiFunction` | `medivault-cognito-jwt` | `Administrator` (`403` for `Doctor`) |
   | `DELETE` | `/patients/{patientId}` | `MediVaultApiFunction` | `medivault-cognito-jwt` | `Administrator` (`403` for `Doctor`) |
   | `GET` | `/prescriptions` | `MediVaultApiFunction` | `medivault-cognito-jwt` | `Doctor`, `Administrator` |
   | `POST` | `/prescriptions` | `MediVaultApiFunction` | `medivault-cognito-jwt` | `Doctor`, `Administrator` |
   | `PUT` | `/prescriptions/{prescriptionId}` | `MediVaultApiFunction` | `medivault-cognito-jwt` | `Doctor`, `Administrator` |
   | `GET` | `/records` | `MediVaultApiFunction` | `medivault-cognito-jwt` | `Doctor`, `Administrator` |
   | `GET` | `/records/upload` | `MediVaultApiFunction` | `medivault-cognito-jwt` | `Doctor`, `Administrator` |
   | `POST` | `/records/upload` | `MediVaultApiFunction` | `medivault-cognito-jwt` | `Doctor`, `Administrator` |
   | `GET` | `/backup/status` | `MediVaultApiFunction` | `medivault-cognito-jwt` | `Administrator` (`403` for `Doctor`) |
   | `GET` | `/versions` | `MediVaultApiFunction` | `medivault-cognito-jwt` | `Administrator` (`403` for `Doctor`) |
   | `POST` | `/restore` | `MediVaultApiFunction` | `medivault-cognito-jwt` | `Administrator` (`403` for `Doctor`) |
   | `POST` | `/schedule` | `MediVaultApiFunction` | `medivault-cognito-jwt` | `Administrator` (`403` for `Doctor`) |
   | `POST` | `/backup` | `AutomatedBackupFunction` | `medivault-cognito-jwt` | `Administrator` (`403` for `Doctor`) |

4. **Create &amp; Attach the JWT Authorizer:**
   - Open **Develop &rarr; Authorization &rarr; Manage authorizers &rarr; Create**:
     - **Authorizer type:** `JWT`
     - **Name:** `medivault-cognito-jwt`
     - **Identity source:** `$request.header.Authorization`
     - **Issuer URL:** `https://cognito-idp.eu-north-1.amazonaws.com/eu-north-1_XXXXXXXXX` *(exact region + User Pool ID, no trailing slash)*
     - **Audience:** `YOUR_COGNITO_APP_CLIENT_ID` *(your App Client ID)*
   - Open **Attach authorizers to routes** and attach `medivault-cognito-jwt` to **every route in the table above EXCEPT `GET /health`**.
   - *(Do NOT create a manual `OPTIONS` route with an authorizer—API Gateway HTTP API CORS handles `OPTIONS` preflight requests automatically without requiring a JWT.)*

5. **Configure CORS (remove `X-User-Role`, allow `Authorization`):**
   - Open **Develop &rarr; CORS &rarr; Configure**:
     - **Access-Control-Allow-Origin:** `*` *(or your S3 Static Website URL `http://medivault-web.s3-website.eu-north-1.amazonaws.com`)*
     - **Access-Control-Allow-Methods:** `GET`, `POST`, `PUT`, `DELETE`, `OPTIONS`
     - **Access-Control-Allow-Headers:** `Content-Type`, `Accept`, `Authorization`
     - Remove `X-User-Role` if previously configured.
   - Click **Save**.
6. Copy the API **Invoke URL** from **Stages** (placeholder: `https://<API_ID>.execute-api.eu-north-1.amazonaws.com`).

---

## Step 7 — Configure Amazon EventBridge Rule (`MediVaultBackupSchedule`)

> **Important:** Create a classic **EventBridge Rule** named `MediVaultBackupSchedule` so `MediVaultApiFunction` (`POST /schedule`) can dynamically update its rate expression via `events:PutRule`. EventBridge invokes `AutomatedBackupFunction` directly (non-HTTP event), so it runs scheduled backups without needing a Cognito JWT token.

1. Open **AWS Console &rarr; Amazon EventBridge &rarr; Rules &rarr; Create rule**.
2. **Name:** `MediVaultBackupSchedule`
3. **Rule type:** Select **Schedule** &rarr; **Continue to create rule** *(stay in EventBridge Rules)*.
4. **Rate expression:** `5` `Minutes` (`rate(5 minutes)`) for college viva testing.
5. **Target:** `AWS service` &rarr; `Lambda function` &rarr; `AutomatedBackupFunction`.
6. Create the rule. *(After viva, switch to `Daily` or `Weekly` inside MediVault's Backup Management view or disable the rule.)*

---

## Step 8 — Update `MEDIVAULT_CONFIG` &amp; Host `frontend/` on S3

1. Open `frontend/app.js`.
2. Update the `MEDIVAULT_CONFIG` block near the top with your deployed API Gateway Invoke URL, Cognito region, User Pool ID, and App Client ID (no secrets):
   ```javascript
   const MEDIVAULT_CONFIG = {
     apiBaseUrl: "https://<API_ID>.execute-api.eu-north-1.amazonaws.com",
     cognitoRegion: "eu-north-1",
     cognitoUserPoolId: "eu-north-1_XXXXXXXXX",
     cognitoClientId: "YOUR_COGNITO_APP_CLIENT_ID",
   };
   ```
3. Upload `frontend/index.html`, `frontend/styles.css`, and `frontend/app.js` directly to the **root** of `medivault-web`.
4. Open your S3 **Bucket website endpoint** URL. Verify the MediVault Staff Sign In screen appears and protected hospital views remain hidden until login.

---

## Step 9 — End-to-End Viva &amp; Security Verification Checklist

### Part A: Cognito Staff Login, First-Time Challenge &amp; Password Reset
1. Open the S3 website URL and verify only the **Staff Sign In** screen is visible (no dashboard or patient data in DOM).
2. Attempt sign-in with an invalid password and verify a clear error message (`Incorrect email or password.`).
3. Sign in with the temporary password of a newly created `Doctor` account (`doctor@medivault.example`):
   - Verify the **Set Permanent Password** (`NEW_PASSWORD_REQUIRED`) screen appears.
   - Set a permanent password and confirm automatic redirect to the Doctor dashboard.
   - Verify the top bar shows the logged-in email and `Doctor` badge, and `sessionStorage` (not `localStorage`) holds the Cognito tokens.
4. Test **Forgot password?**: click **Sign Out** (confirm `sessionStorage` is cleared), open **Forgot password?**, enter email, receive code, confirm code + new password, and sign in with the new password.

### Part B: Doctor Workflow, Prescriptions &amp; API RBAC Negative Tests
1. **RBAC UI Check:** Signed in as `Doctor`, confirm **Backup Management**, **Backup History**, **Restore Files**, and **System Settings** are hidden from the sidebar, and Edit/Delete Patient buttons are hidden.
2. Open **Patients &rarr; + New Patient**, enter a fictional profile (e.g., `Aarav Sharma`, `9876543210`, `Cardiology`), and save. Verify `input/patients/PAT-1001.json` is saved in Source S3.
3. Open **Prescriptions**, select `PAT-1001`, enter Doctor `Dr. Meera Iyer`, Diagnosis, and at least one Medication, and click **Save Prescription to Source S3**. Verify `input/prescriptions/PAT-1001/RX-2001.json` and `RX-2001.pdf` are created, and test **View / Print**, **PDF**, and **DOC** buttons.
4. Open **Medical Records**, select `PAT-1001`, and upload a valid `< 2 MB` document (e.g., `Lab_Report_023.pdf`). Verify `input/records/PAT-1001/Lab_Report_023.pdf` is created.
5. **Negative Test (&gt; 2 MB):** Select a file larger than `2.00 MB` in **Medical Records** and verify immediate rejection with:
   > *The file size is too large; it cannot be uploaded. Please reduce your file size to under 2 MB.*
6. **API Security &amp; RBAC Checks (PowerShell):**
   ```powershell
   # 1. Public health check works without a token (HTTP 200)
   Invoke-RestMethod -Method Get -Uri "<API_URL>/health"

   # 2. Protected route without Authorization token returns HTTP 401
   try {
     Invoke-RestMethod -Method Get -Uri "<API_URL>/patients"
   } catch { $_.Exception.Response.StatusCode.value__ }

   # 3. Doctor Access Token calling Admin /backup returns HTTP 403 (even if X-User-Role is spoofed)
   try {
     Invoke-RestMethod -Method Post -Uri "<API_URL>/backup" `
       -Headers @{ "Authorization" = "Bearer <DOCTOR_ACCESS_TOKEN>"; "X-User-Role" = "admin" } `
       -Body "{}" -ContentType "application/json"
   } catch { $_.Exception.Response.StatusCode.value__ }
   ```

### Part C: Administrator Backup, Versioning &amp; Disaster Recovery
1. Click **Sign Out** and sign in as the `Administrator` user (`admin@medivault.example`).
2. Confirm top bar displays the admin email and `Administrator` badge, and all Admin tabs appear.
3. Open **Backup Management** and observe `patients/PAT-1001.json`, `prescriptions/PAT-1001/RX-2001.json`, `prescriptions/PAT-1001/RX-2001.pdf`, and `records/PAT-1001/Lab_Report_023.pdf` listed in Source S3 (`input/`).
4. Click **Backup Now** and verify:
   - Objects replicate to Backup S3 (`output/`) and flip to **`Backed Up`**.
   - Your email receives **`MediVault Backup Report: Success`** from Amazon SNS.
   - **Backup History** logs the `Manual` `Success` entry with its real `SNS MessageId`.
5. **Versioning &amp; Disaster Recovery Test:**
   - Edit or delete `PAT-1001` as Administrator and click **Backup Now** (or wait 5 minutes for EventBridge).
   - Open **Restore Files**, select the object, click **View Versions**, choose an earlier S3 Version ID, and click **Restore Version**.
   - Confirm **`MediVault Data Restored`** arrives via SNS email and the data is recovered in Source S3 (`input/`).

### Part D: Team IAM Permissions &amp; Isolation Verification (8-Point Check)
1. **Console Access:** Sign in as each `MediVaultDevelopers` user (Members E, H, D, C) and confirm S3, Lambda, SNS, EventBridge, API Gateway, IAM (read + `MediVault*`), and CloudWatch open without Access Denied errors.
2. **Resource Creation &amp; Management:** Verify Member E manages `medivault-*` buckets and `BackupAlerts`, Member C manages `MediVaultLeastPrivilegePolicy` / `MediVaultLambdaRole` / `MediVaultBackupSchedule`, Member H manages `AutomatedBackupFunction`, and Member D manages `MediVaultApiFunction` / API Gateway HTTP API (Cognito pool/groups created by AWS Account Admin).
3. **Lambda Deployment &amp; Invocation:** Test saving code edits and running a console Test event (`{}` for scheduled backup) on `AutomatedBackupFunction` and `GET /health` on `MediVaultApiFunction`.
4. **S3 Upload &amp; Backup Operations:** Upload a test object to `medivault-source-148/input/` and run `AutomatedBackupFunction` to verify copy into `medivault-backup/output/`.
5. **SNS Notifications:** Publish a test message on `BackupAlerts` and confirm delivery.
6. **EventBridge Scheduled Trigger:** Enable `MediVaultBackupSchedule` and confirm CloudWatch records a `Scheduled` run without needing a JWT.
7. **API Gateway Integration:** Invoke `GET /health` (200), `GET /patients` without token (401), and `POST /backup` with an Administrator Access Token (200).
8. **CloudWatch Logs &amp; Security Guardrails:** Confirm members can read `/aws/lambda/AutomatedBackupFunction` and `/aws/lambda/MediVaultApiFunction` logs, while **Billing Dashboard**, **IAM User creation**, and attaching **`AdministratorAccess`** remain **explicitly denied**.
