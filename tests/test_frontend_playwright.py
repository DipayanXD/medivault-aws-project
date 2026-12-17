"""Headless Playwright E2E tests for MediVault Cognito auth, RBAC UI, 401 redirect, and Rx regression."""

from __future__ import annotations

import base64
import functools
import http.server
import json
import os
import socketserver
import tempfile
import threading
import time
from pathlib import Path

import pytest
from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parent.parent
FRONTEND_DIR = REPO_ROOT / "frontend"
SCREENSHOT_DIR = Path(
    os.environ.get("MEDIVAULT_SCREENSHOT_DIR")
    or Path(tempfile.gettempdir()) / "medivault-playwright-screenshots"
)

MOCK_COGNITO_SDK_JS = r"""
(function (root) {
  function b64url(obj) {
    var json = JSON.stringify(obj);
    var bytes = new TextEncoder().encode(json);
    var bin = "";
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function makeJwt(payload) {
    return b64url({ alg: "RS256", typ: "JWT" }) + "." + b64url(payload) + ".mock-signature";
  }

  function decodePayload(token) {
    try {
      var part = String(token || "").split(".")[1] || "";
      var b64 = part.replace(/-/g, "+").replace(/_/g, "/");
      b64 += "=".repeat((4 - (b64.length % 4)) % 4);
      var bin = atob(b64);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch (e) {
      return {};
    }
  }

  root.__MOCK_COGNITO_USERS__ = root.__MOCK_COGNITO_USERS__ || {
    "doctor@medivault.example": {
      password: "DoctorPass@123",
      groups: ["Doctor"],
      challenge: null,
      sub: "sub-doctor-001",
    },
    "admin@medivault.example": {
      password: "AdminPass@123",
      groups: ["Administrator"],
      challenge: null,
      sub: "sub-admin-001",
    },
    "newstaff@medivault.example": {
      password: "TempPass@123",
      groups: ["Doctor"],
      challenge: "NEW_PASSWORD_REQUIRED",
      sub: "sub-new-002",
    },
  };

  function CognitoJwtToken(token) {
    this.jwtToken = token || "";
    this.payload = decodePayload(this.jwtToken);
  }
  CognitoJwtToken.prototype.getJwtToken = function () { return this.jwtToken; };
  CognitoJwtToken.prototype.decodePayload = function () { return this.payload; };
  CognitoJwtToken.prototype.getExpiration = function () { return this.payload.exp || 0; };

  function CognitoUserSession(data) {
    this.idToken = data.IdToken;
    this.accessToken = data.AccessToken;
    this.refreshToken = data.RefreshToken || { getToken: function () { return "mock-refresh"; } };
  }
  CognitoUserSession.prototype.getIdToken = function () { return this.idToken; };
  CognitoUserSession.prototype.getAccessToken = function () { return this.accessToken; };
  CognitoUserSession.prototype.getRefreshToken = function () { return this.refreshToken; };
  CognitoUserSession.prototype.isValid = function () {
    var exp = this.accessToken && this.accessToken.getExpiration ? this.accessToken.getExpiration() : 0;
    return exp * 1000 > Date.now();
  };

  function AuthenticationDetails(data) {
    this.username = String(data.Username || "").toLowerCase();
    this.password = data.Password || "";
  }

  function CognitoUserPool(data) {
    this.userPoolId = data.UserPoolId;
    this.clientId = data.ClientId;
    this.storage = data.Storage || root.localStorage;
  }
  CognitoUserPool.prototype.getUserPoolId = function () { return this.userPoolId; };
  CognitoUserPool.prototype.getClientId = function () { return this.clientId; };
  CognitoUserPool.prototype.getCurrentUser = function () {
    var lastKey = "CognitoIdentityServiceProvider." + this.clientId + ".LastAuthUser";
    var username = this.storage.getItem(lastKey);
    if (!username) return null;
    return new CognitoUser({ Username: username, Pool: this, Storage: this.storage });
  };

  function CognitoUser(data) {
    this.username = String(data.Username || "").toLowerCase();
    this.pool = data.Pool;
    this.storage = data.Storage || (this.pool && this.pool.storage) || root.localStorage;
    this.signInUserSession = null;
    this.keyPrefix = "CognitoIdentityServiceProvider." + this.pool.getClientId();
  }
  CognitoUser.prototype.getUsername = function () { return this.username; };

  CognitoUser.prototype._buildSessionForUser = function (userRec) {
    var exp = Math.floor(Date.now() / 1000) + 3600;
    var idJwt = makeJwt({
      sub: userRec.sub,
      email: this.username,
      "cognito:username": this.username,
      "cognito:groups": userRec.groups,
      token_use: "id",
      aud: this.pool.getClientId(),
      exp: exp,
    });
    var accessJwt = makeJwt({
      sub: userRec.sub,
      username: this.username,
      "cognito:groups": userRec.groups,
      token_use: "access",
      client_id: this.pool.getClientId(),
      scope: "aws.cognito.signin.user.admin",
      exp: exp,
    });
    var session = new CognitoUserSession({
      IdToken: new CognitoJwtToken(idJwt),
      AccessToken: new CognitoJwtToken(accessJwt),
      RefreshToken: { getToken: function () { return "mock-refresh-" + userRec.sub; } },
    });
    this.signInUserSession = session;
    this.storage.setItem(this.keyPrefix + ".LastAuthUser", this.username);
    this.storage.setItem(this.keyPrefix + "." + this.username + ".idToken", idJwt);
    this.storage.setItem(this.keyPrefix + "." + this.username + ".accessToken", accessJwt);
    this.storage.setItem(this.keyPrefix + "." + this.username + ".refreshToken", "mock-refresh-" + userRec.sub);
    return session;
  };

  CognitoUser.prototype.authenticateUser = function (authDetails, callback) {
    var self = this;
    var userRec = root.__MOCK_COGNITO_USERS__[self.username];
    setTimeout(function () {
      if (!userRec || userRec.password !== authDetails.password) {
        callback.onFailure({ code: "NotAuthorizedException", message: "Incorrect username or password." });
        return;
      }
      if (userRec.challenge === "NEW_PASSWORD_REQUIRED") {
        self._pendingUser = userRec;
        callback.newPasswordRequired({ email: self.username }, []);
        return;
      }
      callback.onSuccess(self._buildSessionForUser(userRec));
    }, 20);
  };

  CognitoUser.prototype.completeNewPasswordChallenge = function (newPassword, _attrs, callback) {
    var self = this;
    setTimeout(function () {
      var userRec = root.__MOCK_COGNITO_USERS__[self.username];
      if (!userRec) {
        callback.onFailure({ code: "NotAuthorizedException", message: "Session expired." });
        return;
      }
      if (newPassword.length < 8) {
        callback.onFailure({ code: "InvalidPasswordException", message: "Password not long enough." });
        return;
      }
      userRec.password = newPassword;
      userRec.challenge = null;
      callback.onSuccess(self._buildSessionForUser(userRec));
    }, 20);
  };

  CognitoUser.prototype.forgotPassword = function (callback) {
    var self = this;
    setTimeout(function () {
      var userRec = root.__MOCK_COGNITO_USERS__[self.username];
      if (!userRec) {
        callback.onFailure({ code: "UserNotFoundException", message: "User does not exist." });
        return;
      }
      userRec.resetCode = "123456";
      var info = { CodeDeliveryDetails: { Destination: self.username, DeliveryMedium: "EMAIL" } };
      if (typeof callback.inputVerificationCode === "function") {
        callback.inputVerificationCode(info);
      } else {
        callback.onSuccess(info);
      }
    }, 20);
  };

  CognitoUser.prototype.confirmPassword = function (code, newPassword, callback) {
    var self = this;
    setTimeout(function () {
      var userRec = root.__MOCK_COGNITO_USERS__[self.username];
      if (!userRec || userRec.resetCode !== code) {
        callback.onFailure({ code: "CodeMismatchException", message: "Invalid verification code." });
        return;
      }
      userRec.password = newPassword;
      userRec.challenge = null;
      delete userRec.resetCode;
      callback.onSuccess("SUCCESS");
    }, 20);
  };

  CognitoUser.prototype.getSession = function (callback) {
    var idJwt = this.storage.getItem(this.keyPrefix + "." + this.username + ".idToken");
    var accessJwt = this.storage.getItem(this.keyPrefix + "." + this.username + ".accessToken");
    if (!idJwt || !accessJwt) {
      callback(new Error("No session in storage"), null);
      return;
    }
    var session = new CognitoUserSession({
      IdToken: new CognitoJwtToken(idJwt),
      AccessToken: new CognitoJwtToken(accessJwt),
    });
    if (!session.isValid()) {
      callback(new Error("Session expired"), null);
      return;
    }
    this.signInUserSession = session;
    callback(null, session);
  };

  CognitoUser.prototype.signOut = function () {
    this.signInUserSession = null;
    var prefix = this.keyPrefix + ".";
    var toDelete = [];
    for (var i = 0; i < this.storage.length; i++) {
      var k = this.storage.key(i);
      if (k && k.indexOf(prefix) === 0) toDelete.push(k);
    }
    toDelete.forEach(function (k) { this.storage.removeItem(k); }, this);
  };

  root.AmazonCognitoIdentity = {
    CognitoUserPool: CognitoUserPool,
    CognitoUser: CognitoUser,
    AuthenticationDetails: AuthenticationDetails,
    CognitoUserSession: CognitoUserSession,
    CognitoJwtToken: CognitoJwtToken,
  };
})(window);
"""


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass


@pytest.fixture(scope="module")
def static_server():
    handler = functools.partial(QuietHandler, directory=str(FRONTEND_DIR))
    with socketserver.TCPServer(("127.0.0.1", 0), handler) as httpd:
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        yield f"http://127.0.0.1:{port}"
        httpd.shutdown()


def _decode_jwt_payload(jwt_str: str) -> dict:
    part = jwt_str.split(".")[1]
    padded = part + "=" * ((4 - len(part) % 4) % 4)
    return json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))


def _launch_browser(playwright):
    for kwargs in (
        {"headless": True},
        {"headless": True, "channel": "chrome"},
        {"headless": True, "channel": "msedge"},
    ):
        try:
            return playwright.chromium.launch(**kwargs)
        except Exception:
            continue
    return playwright.chromium.launch(headless=True)


def test_unconfigured_cognito_shows_setup_notice(static_server):
    with sync_playwright() as p:
        browser = _launch_browser(p)
        page = browser.new_page(viewport={"width": 1280, "height": 800})
        page.goto(static_server, wait_until="networkidle")
        assert page.locator("#authScreen").is_visible()
        assert "hidden" in (page.locator("#appShell").get_attribute("class") or "")
        assert "hidden" not in (page.locator("#authSetupNotice").get_attribute("class") or "")
        browser.close()


def test_frontend_cognito_flows_and_regressions(static_server):
    SCREENSHOT_DIR.mkdir(parents=True, exist_ok=True)
    app_js_source = (FRONTEND_DIR / "app.js").read_text(encoding="utf-8")
    patched_app_js = (
        app_js_source
        .replace("https://v5zi1c3ay8.execute-api.eu-north-1.amazonaws.com", "http://mock-api.medivault.local")
        .replace("eu-north-1_XXXXXXXXX", "eu-north-1_TestPool123")
        .replace("YOUR_COGNITO_APP_CLIENT_ID", "testclientid123456")
    )

    api_state = {
        "force_401": False,
        "requests": [],
        "patients": [
            {
                "patientId": "PAT-1001",
                "fullName": "Aarav Sharma",
                "mobileNumber": "9876543210",
                "age": "34",
                "gender": "Male",
                "bloodGroup": "O+",
                "department": "Cardiology",
                "notes": "Fictional patient",
                "recordsCount": 0,
                "prescriptionsCount": 0,
            }
        ],
        "prescriptions": [],
        "records": [],
        "record_blobs": {},
        "rx_pdf_saved": [],
    }

    with sync_playwright() as p:
        browser = _launch_browser(p)
        context = browser.new_context(viewport={"width": 1366, "height": 860}, accept_downloads=True)
        page = context.new_page()

        console_errors = []
        page.on("pageerror", lambda err: console_errors.append(str(err)))

        def handle_app_js(route):
            route.fulfill(status=200, content_type="application/javascript", body=patched_app_js)

        def handle_cognito_cdn(route):
            route.fulfill(status=200, content_type="application/javascript", body=MOCK_COGNITO_SDK_JS)

        def handle_mock_api(route):
            req = route.request
            headers = {k.lower(): v for k, v in req.headers.items()}
            path = req.url.replace("http://mock-api.medivault.local", "").split("?")[0]
            api_state["requests"].append({"method": req.method, "path": path, "headers": headers})

            # Verify X-User-Role is NEVER sent and Authorization Bearer IS sent
            assert "x-user-role" not in headers, "X-User-Role header must never be sent!"
            auth_hdr = headers.get("authorization", "")
            assert auth_hdr.startswith("Bearer "), f"Expected Bearer token on {req.method} {path}"

            if api_state["force_401"]:
                route.fulfill(
                    status=401,
                    content_type="application/json",
                    body=json.dumps({"error": "Token expired or revoked"}),
                )
                return

            claims = _decode_jwt_payload(auth_hdr.split(" ", 1)[1])
            assert claims.get("token_use") == "access", "API requests must send the Access Token!"
            groups = claims.get("cognito:groups") or []

            if path == "/patients" and req.method == "GET":
                route.fulfill(status=200, content_type="application/json", body=json.dumps({"patients": api_state["patients"]}))
                return
            if path == "/prescriptions" and req.method == "GET":
                route.fulfill(status=200, content_type="application/json", body=json.dumps({"prescriptions": api_state["prescriptions"]}))
                return
            if path == "/prescriptions" and req.method == "POST":
                body = json.loads(req.post_data or "{}")
                rx_id = f"RX-{2001 + len(api_state['prescriptions'])}"
                rx = {
                    "prescriptionId": rx_id,
                    "patientId": body["patientId"],
                    "patientName": "Aarav Sharma",
                    "doctorName": body["doctorName"],
                    "diagnosis": body["diagnosis"],
                    "medications": body["medications"],
                    "instructions": body.get("instructions", ""),
                    "followUpDate": body.get("followUpDate", ""),
                    "complaints": body.get("complaints", ""),
                    "investigations": body.get("investigations", ""),
                    "vitals": body.get("vitals", {}),
                    "createdAt": "2026-12-17T10:00:00+00:00",
                    "updatedAt": "2026-12-17T10:00:00+00:00",
                }
                api_state["prescriptions"].append(rx)
                route.fulfill(status=201, content_type="application/json", body=json.dumps({"message": f"Prescription {rx_id} saved.", "prescription": rx}))
                return
            if path.startswith("/prescriptions/") and req.method == "PUT":
                body = json.loads(req.post_data or "{}")
                if "pdfBase64" in body:
                    pdf_bytes = base64.b64decode(body["pdfBase64"])
                    assert pdf_bytes.startswith(b"%PDF"), "Uploaded prescription PDF must be valid PDF bytes!"
                    api_state["rx_pdf_saved"].append(path)
                    route.fulfill(status=200, content_type="application/json", body=json.dumps({"message": "PDF saved.", "pdfKey": "input/prescriptions/PAT-1001/RX-2001.pdf"}))
                    return
                route.fulfill(status=200, content_type="application/json", body=json.dumps({"message": "Updated"}))
                return
            if path == "/records" and req.method == "GET":
                query_str = req.url.split("?", 1)[1] if "?" in req.url else ""
                key_param = ""
                for pair in query_str.split("&"):
                    if pair.startswith("key="):
                        from urllib.parse import unquote
                        key_param = unquote(pair.split("=", 1)[1])
                        break
                if key_param:
                    rec = next(
                        (r for r in api_state["records"] if r.get("relativeKey") == key_param or r.get("s3Key") == key_param),
                        None,
                    )
                    if not rec:
                        route.fulfill(status=404, content_type="application/json", body=json.dumps({"error": "Not found"}))
                        return
                    route.fulfill(status=200, content_type="application/json", body=json.dumps(rec))
                    return
                route.fulfill(status=200, content_type="application/json", body=json.dumps({"records": api_state["records"]}))
                return
            if path == "/records/upload" and req.method == "POST":
                body = json.loads(req.post_data or "{}")
                rel_key = f"records/{body['patientId']}/{body['fileName']}"
                raw_bytes = base64.b64decode(body["fileContent"])
                api_state["record_blobs"][rel_key] = {
                    "bytes": raw_bytes,
                    "contentType": body.get("contentType") or "application/pdf",
                    "fileName": body["fileName"],
                }
                rec = {
                    "fileName": body["fileName"],
                    "relativeKey": rel_key,
                    "patientId": body["patientId"],
                    "department": body["department"],
                    "uploadedBy": body.get("uploadedBy") or "Dr. Meera Iyer",
                    "notes": body.get("notes") or "",
                    "fileType": body["fileName"].rsplit(".", 1)[-1].upper(),
                    "contentType": body.get("contentType") or "application/pdf",
                    "sizeBytes": len(raw_bytes),
                    "uploadedAt": "2026-12-17T10:05:00+00:00",
                    "s3Key": f"input/{rel_key}",
                    "viewUrl": f"http://mock-s3.medivault.local/view/{rel_key}",
                    "downloadUrl": f"http://mock-s3.medivault.local/download/{rel_key}",
                }
                api_state["records"].append(rec)
                route.fulfill(status=201, content_type="application/json", body=json.dumps({"message": f"Medical record '{body['fileName']}' saved.", "record": rec}))
                return
            if path == "/backup/status" and req.method == "GET":
                if "Administrator" not in groups:
                    route.fulfill(status=403, content_type="application/json", body=json.dumps({"error": "Forbidden"}))
                    return
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps(
                        {
                            "summary": {
                                "totalFiles": 1,
                                "totalStorageBytes": 1024,
                                "sourceStorageBytes": 512,
                                "backupStorageBytes": 512,
                                "sourceCount": 1,
                                "backupCount": 1,
                                "syncedCount": 1,
                                "pendingCount": 0,
                                "retainedCount": 0,
                                "lastSuccessfulBackup": "2026-12-17T09:00:00+00:00",
                                "nextScheduledBackup": "2026-12-17T09:05:00+00:00",
                                "activeSchedule": "Every 5 Minutes (Testing)",
                                "scheduleExpression": "rate(5 minutes)",
                            },
                            "files": [],
                            "retainedBackups": [],
                            "history": [],
                            "settings": {"frequency": "testing_5min", "scheduleExpression": "rate(5 minutes)", "label": "Every 5 Minutes (Testing)"},
                            "awsInfo": {"sourceBucket": "medivault-source-148", "backupBucket": "medivault-backup", "sourcePrefix": "input/", "backupPrefix": "output/", "region": "eu-north-1", "sourceVersioning": "Enabled", "backupVersioning": "Enabled", "snsConfigured": True, "snsTopicName": "BackupAlerts", "maxFileSizeBytes": 2097152},
                        }
                    ),
                )
                return
            route.fulfill(status=404, content_type="application/json", body=json.dumps({"error": "Not found"}))

        def handle_mock_s3(route):
            req = route.request
            if "/view/" in req.url:
                rel_key = req.url.split("/view/", 1)[1]
                disposition = "inline"
            else:
                rel_key = req.url.split("/download/", 1)[1]
                disposition = "attachment"
            blob = api_state["record_blobs"].get(rel_key)
            if not blob:
                route.fulfill(status=404, body="Not found")
                return
            route.fulfill(
                status=200,
                content_type=blob["contentType"],
                headers={"Content-Disposition": f'{disposition}; filename="{blob["fileName"]}"'},
                body=blob["bytes"],
            )

        page.route("**/app.js", handle_app_js)
        page.route("https://cdn.jsdelivr.net/npm/amazon-cognito-identity-js@6.3.22/dist/amazon-cognito-identity.min.js", handle_cognito_cdn)
        page.route("http://mock-api.medivault.local/**", handle_mock_api)
        page.route("http://mock-s3.medivault.local/**", handle_mock_s3)

        page.goto(static_server, wait_until="networkidle")

        # 1. Protected content hidden before login; role switcher removed
        assert page.locator("#authScreen").is_visible()
        assert "hidden" in (page.locator("#appShell").get_attribute("class") or "")
        assert page.locator("#roleBtnDoctor").count() == 0
        assert page.locator("#roleBtnAdmin").count() == 0
        page.screenshot(path=str(SCREENSHOT_DIR / "01_login_screen.png"))

        # 2. Validation + Invalid login displays clear error & keeps protected content hidden
        page.fill("#authEmailInput", "invalid-email")
        page.click("#authSignInBtn")
        page.locator("#authBanner:not(.hidden)").wait_for()
        assert "valid staff email" in page.locator("#authBanner").inner_text()

        page.fill("#authEmailInput", "doctor@medivault.example")
        page.fill("#authPasswordInput", "WrongPassword!")
        page.click("#authSignInBtn")
        page.locator("#authBanner:not(.hidden)").wait_for()
        assert "Incorrect email or password" in page.locator("#authBanner").inner_text()
        assert "hidden" in (page.locator("#appShell").get_attribute("class") or "")
        page.screenshot(path=str(SCREENSHOT_DIR / "02_invalid_login.png"))

        # 3. NEW_PASSWORD_REQUIRED challenge flow
        page.fill("#authEmailInput", "newstaff@medivault.example")
        page.fill("#authPasswordInput", "TempPass@123")
        page.click("#authSignInBtn")
        page.locator("#authNewPasswordPanel:not(.hidden)").wait_for()
        page.screenshot(path=str(SCREENSHOT_DIR / "03_new_password_challenge.png"))

        page.fill("#newPasswordInput", "StrongPass@123")
        page.fill("#confirmNewPasswordInput", "StrongPass@123")
        page.click("#authNewPasswordBtn")
        page.locator("#appShell:not(.hidden)").wait_for()
        assert page.locator("#userEmailDisplay").inner_text() == "newstaff@medivault.example"
        assert page.locator("#roleHeaderBadge").inner_text() == "Doctor"
        assert "hidden" in (page.locator("#adminNavSection").get_attribute("class") or "")

        # Verify tokens are stored in sessionStorage (NOT localStorage)
        storage_check = page.evaluate(
            """() => ({
                sessionKeys: Object.keys(window.sessionStorage).filter(k => k.includes("CognitoIdentityServiceProvider")),
                localKeys: Object.keys(window.localStorage).filter(k => k.includes("CognitoIdentityServiceProvider"))
            })"""
        )
        assert len(storage_check["sessionKeys"]) > 0
        assert len(storage_check["localKeys"]) == 0

        # 4. Logout clears sessionStorage and returns to login
        page.click("#logoutBtn")
        page.locator("#authScreen:not(.hidden)").wait_for()
        assert "hidden" in (page.locator("#appShell").get_attribute("class") or "")
        post_logout_keys = page.evaluate(
            """() => Object.keys(window.sessionStorage).filter(k => k.includes("CognitoIdentityServiceProvider"))"""
        )
        assert post_logout_keys == []
        page.screenshot(path=str(SCREENSHOT_DIR / "04_logged_out.png"))

        # 5. Forgot password + confirm reset code flow
        page.click("#openForgotPasswordBtn")
        page.locator("#authForgotRequestPanel:not(.hidden)").wait_for()
        page.fill("#forgotEmailInput", "admin@medivault.example")
        page.screenshot(path=str(SCREENSHOT_DIR / "05_forgot_password.png"))
        page.click("#authForgotRequestBtn")

        page.locator("#authForgotConfirmPanel:not(.hidden)").wait_for()
        page.fill("#resetCodeInput", "123456")
        page.fill("#resetNewPasswordInput", "NewAdmin@123")
        page.fill("#resetConfirmPasswordInput", "NewAdmin@123")
        page.screenshot(path=str(SCREENSHOT_DIR / "06_forgot_confirm.png"))
        page.click("#authForgotConfirmBtn")

        page.locator("#authSignInPanel:not(.hidden)").wait_for()
        assert "Password reset successful" in page.locator("#authBanner").inner_text()

        # Sign in as Administrator with new password -> admin tabs visible
        page.fill("#authPasswordInput", "NewAdmin@123")
        page.click("#authSignInBtn")
        page.locator("#appShell:not(.hidden)").wait_for()
        assert page.locator("#userEmailDisplay").inner_text() == "admin@medivault.example"
        assert page.locator("#roleHeaderBadge").inner_text() == "Administrator"
        assert "hidden" not in (page.locator("#adminNavSection").get_attribute("class") or "")
        page.screenshot(path=str(SCREENSHOT_DIR / "07_admin_dashboard.png"))

        # Logout Administrator -> Sign in as Doctor
        page.click("#logoutBtn")
        page.locator("#authScreen:not(.hidden)").wait_for()
        page.fill("#authEmailInput", "doctor@medivault.example")
        page.fill("#authPasswordInput", "DoctorPass@123")
        page.click("#authSignInBtn")
        page.locator("#appShell:not(.hidden)").wait_for()
        assert page.locator("#userEmailDisplay").inner_text() == "doctor@medivault.example"
        assert page.locator("#roleHeaderBadge").inner_text() == "Doctor"
        assert "hidden" in (page.locator("#adminNavSection").get_attribute("class") or "")

        # Verify session survives page reload via sessionStorage
        page.reload(wait_until="networkidle")
        page.locator("#appShell:not(.hidden)").wait_for()
        assert page.locator("#userEmailDisplay").inner_text() == "doctor@medivault.example"
        page.screenshot(path=str(SCREENSHOT_DIR / "08_doctor_dashboard.png"))

        # 6. Regression: Create Prescription + automatic S3 PDF save + View/Print + PDF/DOC download
        page.click(".nav-item[data-view='prescriptions']")
        page.select_option("#rxPatientSelect", "PAT-1001")
        page.fill("#rxDiagnosisInput", "Viral Rhinitis")
        page.fill(".med-name", "Paracetamol")
        page.fill(".med-dosage", "500mg")
        page.click("#rxSubmitBtn")
        page.locator("#rxFeedbackBanner.banner-success").wait_for()
        assert "PDF copy saved to S3" in page.locator("#rxFeedbackBanner").inner_text()
        assert "/prescriptions/RX-2001" in api_state["rx_pdf_saved"]

        # Open View / Print clinic template modal
        page.click("[data-print-rx='RX-2001']")
        page.locator("#rxPrintBackdrop:not(.hidden)").wait_for()
        assert "MediVault Clinic & Diagnostics" in page.locator("#rxPrintContent").inner_text()
        page.screenshot(path=str(SCREENSHOT_DIR / "09_rx_clinic_template.png"))

        with page.expect_download() as dl_pdf:
            page.click("#downloadRxPdfBtn")
        assert dl_pdf.value.suggested_filename.endswith(".pdf")

        with page.expect_download() as dl_doc:
            page.click("#downloadRxDocBtn")
        assert dl_doc.value.suggested_filename.endswith(".docx")
        page.click("#doneRxPrintBtn")

        # Regression: > 2 MB validation blocks oversize upload, then valid < 2 MB PDF uploads cleanly
        page.click(".nav-item[data-view='records']")
        page.select_option("#recordPatientSelect", "PAT-1001")
        page.set_input_files(
            "#recordFileInput",
            {
                "name": "Too_Large_Scan.pdf",
                "mimeType": "application/pdf",
                "buffer": b"x" * (2 * 1024 * 1024 + 64),
            },
        )
        page.locator("#recordValidationBanner.banner-error").wait_for()
        assert "too large" in page.locator("#recordValidationBanner").inner_text().lower()
        assert page.locator("#recordUploadSubmitBtn").is_disabled()

        page.set_input_files(
            "#recordFileInput",
            {
                "name": "Lab_Report_023.pdf",
                "mimeType": "application/pdf",
                "buffer": b"%PDF-1.4\n%MediVault Lab Report\n%%EOF\n",
            },
        )
        page.click("#recordUploadSubmitBtn")
        page.locator("#recordValidationBanner.banner-success").wait_for()
        assert "Lab_Report_023.pdf" in page.locator("#recordsTableBody").inner_text()

        # Upload a PNG scan too so both PDF and image preview are verified
        png_bytes = (
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
            b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc`\x00\x00"
            b"\x00\x02\x00\x01\xe2!\xbc3\x00\x00\x00\x00IEND\xaeB`\x82"
        )
        page.select_option("#recordPatientSelect", "PAT-1001")
        page.set_input_files(
            "#recordFileInput",
            {
                "name": "Chest_Xray.png",
                "mimeType": "image/png",
                "buffer": png_bytes,
            },
        )
        page.click("#recordUploadSubmitBtn")
        page.locator("#recordValidationBanner.banner-success").wait_for()
        assert "Chest_Xray.png" in page.locator("#recordsTableBody").inner_text()

        # Patient Profile: Doctor sees BOTH Linked Prescriptions and Linked Medical Records with View & Download
        page.click(".nav-item[data-view='patients']")
        page.click("[data-open-patient='PAT-1001']")
        page.locator("#patientDetailCard:not(.hidden)").wait_for()
        assert "RX-2001" in page.locator("#detailRxBody").inner_text()
        detail_records_text = page.locator("#detailRecordsBody").inner_text()
        assert "Lab_Report_023.pdf" in detail_records_text
        assert "Chest_Xray.png" in detail_records_text

        # View PDF medical report from Patient Profile
        page.click("#detailRecordsBody [data-view-record='records/PAT-1001/Lab_Report_023.pdf']")
        page.locator("#recordViewBackdrop:not(.hidden)").wait_for()
        assert page.locator("#recordViewModalTitle").inner_text() == "Lab_Report_023.pdf"
        page.locator("#recordViewStage iframe.record-preview-frame").wait_for()
        assert "mock-s3.medivault.local/view/records/PAT-1001/Lab_Report_023.pdf" in (
            page.locator("#openRecordTabLink").get_attribute("href") or ""
        )
        page.screenshot(path=str(SCREENSHOT_DIR / "09b_patient_profile_record_pdf_modal.png"))
        page.click("#doneRecordViewBtn")
        assert "hidden" in (page.locator("#recordViewBackdrop").get_attribute("class") or "")

        # View PNG medical report from Patient Profile
        page.click("#detailRecordsBody [data-view-record='records/PAT-1001/Chest_Xray.png']")
        page.locator("#recordViewBackdrop:not(.hidden)").wait_for()
        page.locator("#recordViewStage img.record-preview-image").wait_for()
        page.screenshot(path=str(SCREENSHOT_DIR / "09c_patient_profile_record_img_modal.png"))
        page.click("#doneRecordViewBtn")

        # Download medical report directly from Patient Profile
        with page.expect_download() as dl_rec:
            page.click("#detailRecordsBody [data-download-record='records/PAT-1001/Lab_Report_023.pdf']")
        assert dl_rec.value.suggested_filename == "Lab_Report_023.pdf"

        # 7. 401 response from API redirects back to login screen and clears session
        api_state["force_401"] = True
        page.click("#brandHomeLink")
        page.click("#quickNewPatientBtn")
        page.fill("#patFullNameInput", "Expired Session Test")
        page.fill("#patMobileInput", "9876543210")
        page.click("#patientModalSubmitBtn")
        page.locator("#authScreen:not(.hidden)").wait_for()
        assert "hidden" in (page.locator("#appShell").get_attribute("class") or "")
        assert "Token expired or revoked" in page.locator("#authBanner").inner_text()
        post_401_keys = page.evaluate(
            """() => Object.keys(window.sessionStorage).filter(k => k.includes("CognitoIdentityServiceProvider"))"""
        )
        assert post_401_keys == []
        page.screenshot(path=str(SCREENSHOT_DIR / "10_401_redirect_login.png"))

        assert console_errors == [], f"Uncaught page errors occurred: {console_errors}"
        browser.close()
