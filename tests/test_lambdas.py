"""Unit and integration tests for MediVault Lambdas using moto for AWS S3/SNS/Events."""

from __future__ import annotations

import base64
import json
import os
import sys
import time
from pathlib import Path

import boto3
import pytest
from moto import mock_aws

BACKEND_DIR = Path(__file__).resolve().parent.parent / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import api_lambda  # noqa: E402
import backup_lambda  # noqa: E402

REGION = "eu-north-1"
SOURCE_BUCKET = "medivault-source-148"
BACKUP_BUCKET = "medivault-backup"
TEST_POOL_ID = "eu-north-1_TestPool123"
TEST_CLIENT_ID = "testclientid123456"
TEST_ISSUER = f"https://cognito-idp.{REGION}.amazonaws.com/{TEST_POOL_ID}"


def _make_claims(
    groups: str | list[str] | None = None,
    *,
    sub: str = "user-sub-123",
    token_use: str | None = "access",
    iss: str | None = TEST_ISSUER,
    client_id: str | None = TEST_CLIENT_ID,
    exp: int | None = None,
) -> dict:
    claims: dict = {}
    if sub is not None:
        claims["sub"] = sub
        claims["username"] = sub
    if token_use is not None:
        claims["token_use"] = token_use
    if iss is not None:
        claims["iss"] = iss
    if client_id is not None:
        claims["client_id"] = client_id
    if exp is not None:
        claims["exp"] = str(exp)
    else:
        claims["exp"] = str(int(time.time()) + 3600)
    if groups is not None:
        claims["cognito:groups"] = groups
    return claims


def _http_event(
    method: str,
    path: str,
    *,
    claims: dict | None = None,
    body: dict | None = None,
    query: dict | None = None,
    headers: dict | None = None,
) -> dict:
    req_ctx: dict = {
        "http": {
            "method": method,
            "path": path,
        },
        "stage": "$default",
    }
    if claims is not None:
        req_ctx["authorizer"] = {"jwt": {"claims": claims}}

    return {
        "version": "2.0",
        "rawPath": path,
        "headers": headers or {},
        "queryStringParameters": query or {},
        "requestContext": req_ctx,
        "body": json.dumps(body) if body is not None else None,
        "isBase64Encoded": False,
    }


def _parse_body(res: dict) -> dict:
    return json.loads(res.get("body") or "{}")


@pytest.fixture()
def aws_env(monkeypatch):
    with mock_aws():
        monkeypatch.setenv("AWS_DEFAULT_REGION", REGION)
        monkeypatch.setenv("AWS_ACCESS_KEY_ID", "testing")
        monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "testing")
        monkeypatch.setenv("SOURCE_BUCKET", SOURCE_BUCKET)
        monkeypatch.setenv("BACKUP_BUCKET", BACKUP_BUCKET)
        monkeypatch.setenv("SOURCE_PREFIX", "input/")
        monkeypatch.setenv("BACKUP_PREFIX", "output/")
        monkeypatch.setenv("METADATA_PREFIX", "metadata/")
        monkeypatch.setenv("EVENTBRIDGE_RULE_NAME", "MediVaultBackupSchedule")
        monkeypatch.setenv("COGNITO_USER_POOL_ID", TEST_POOL_ID)
        monkeypatch.setenv("COGNITO_CLIENT_ID", TEST_CLIENT_ID)

        s3 = boto3.client("s3", region_name=REGION)
        for bucket in (SOURCE_BUCKET, BACKUP_BUCKET):
            s3.create_bucket(
                Bucket=bucket,
                CreateBucketConfiguration={"LocationConstraint": REGION},
            )
            s3.put_bucket_versioning(
                Bucket=bucket,
                VersioningConfiguration={"Status": "Enabled"},
            )

        sns = boto3.client("sns", region_name=REGION)
        topic_arn = sns.create_topic(Name="BackupAlerts")["TopicArn"]
        monkeypatch.setenv("SNS_TOPIC_ARN", topic_arn)

        events = boto3.client("events", region_name=REGION)
        events.put_rule(
            Name="MediVaultBackupSchedule",
            ScheduleExpression="rate(5 minutes)",
            State="ENABLED",
        )

        yield {"s3": s3, "sns": sns, "events": events, "topic_arn": topic_arn}


# ---------- Group String Parsing ----------

@pytest.mark.parametrize(
    "raw,expected",
    [
        ("[Doctor]", ["Doctor"]),
        ("[Administrator]", ["Administrator"]),
        ("[Doctor Administrator]", ["Doctor", "Administrator"]),
        ("[Doctor, Administrator]", ["Doctor", "Administrator"]),
        ('["Doctor", "Administrator"]', ["Doctor", "Administrator"]),
        (["Doctor", "Administrator"], ["Doctor", "Administrator"]),
        ("Doctor", ["Doctor"]),
        ("[]", []),
        ("", []),
        (None, []),
    ],
)
def test_parse_cognito_groups(raw, expected):
    assert api_lambda._parse_cognito_groups(raw) == expected
    assert backup_lambda._parse_cognito_groups(raw) == expected


# ---------- Public Health & CORS ----------

def test_health_open_without_claims(aws_env):
    res = api_lambda.lambda_handler(_http_event("GET", "/health"), None)
    assert res["statusCode"] == 200
    body = _parse_body(res)
    assert body["status"] == "ok"
    assert body["configured"] is True
    assert body["authConfigured"] is True


def test_cors_allows_authorization_and_drops_x_user_role(aws_env):
    for handler, path in ((api_lambda.lambda_handler, "/patients"), (backup_lambda.lambda_handler, "/backup")):
        res = handler(_http_event("OPTIONS", path), None)
        assert res["statusCode"] == 200
        allow_headers = [h.strip().lower() for h in res["headers"]["Access-Control-Allow-Headers"].split(",")]
        assert "authorization" in allow_headers
        assert "x-user-role" not in allow_headers


# ---------- 401 Missing or Invalid Claims ----------

@pytest.mark.parametrize(
    "method,path",
    [
        ("GET", "/patients"),
        ("POST", "/patients"),
        ("PUT", "/patients/PAT-1001"),
        ("DELETE", "/patients/PAT-1001"),
        ("GET", "/prescriptions"),
        ("POST", "/prescriptions"),
        ("PUT", "/prescriptions/RX-2001"),
        ("GET", "/records"),
        ("GET", "/records/url"),
        ("POST", "/records/upload"),
        ("GET", "/backup/status"),
        ("GET", "/versions"),
        ("POST", "/restore"),
        ("POST", "/schedule"),
    ],
)
def test_api_returns_401_without_claims(aws_env, method, path):
    ev = _http_event(method, path, claims=None, headers={"X-User-Role": "admin"})
    res = api_lambda.lambda_handler(ev, None)
    assert res["statusCode"] == 401


def test_backup_returns_401_without_claims_even_with_x_user_role(aws_env):
    ev = _http_event("POST", "/backup", claims=None, headers={"X-User-Role": "admin"})
    res = backup_lambda.lambda_handler(ev, None)
    assert res["statusCode"] == 401


@pytest.mark.parametrize(
    "bad_claims",
    [
        {},
        {"cognito:groups": "[Administrator]"},  # missing sub/username
        _make_claims("[Administrator]", token_use="id"),  # ID token must be rejected
        _make_claims("[Administrator]", exp=int(time.time()) - 10),  # expired
        _make_claims("[Administrator]", iss="https://cognito-idp.eu-north-1.amazonaws.com/eu-north-1_WrongPool"),
        _make_claims("[Administrator]", client_id="wrong-client-id"),
    ],
)
def test_invalid_claims_return_401_in_both_lambdas(aws_env, bad_claims):
    api_ev = _http_event("GET", "/patients", claims=None)
    api_ev["requestContext"]["authorizer"] = {"jwt": {"claims": bad_claims}}
    assert api_lambda.lambda_handler(api_ev, None)["statusCode"] == 401

    bkp_ev = _http_event("POST", "/backup", claims=None)
    bkp_ev["requestContext"]["authorizer"] = {"jwt": {"claims": bad_claims}}
    assert backup_lambda.lambda_handler(bkp_ev, None)["statusCode"] == 401


# ---------- 403 Authenticated But Not Allowed & X-User-Role Ignored ----------

def test_authenticated_user_with_no_groups_returns_403(aws_env):
    claims = _make_claims("[]")
    res = api_lambda.lambda_handler(_http_event("GET", "/patients", claims=claims), None)
    assert res["statusCode"] == 403
    res_bkp = backup_lambda.lambda_handler(_http_event("POST", "/backup", claims=claims), None)
    assert res_bkp["statusCode"] == 403


def test_doctor_blocked_from_admin_routes_even_with_spoofed_x_user_role(aws_env):
    doctor_claims = _make_claims("[Doctor]")
    spoofed_headers = {"X-User-Role": "admin"}

    admin_calls = [
        ("PUT", "/patients/PAT-1001", {"fullName": "Test", "mobileNumber": "9876543210"}),
        ("DELETE", "/patients/PAT-1001", None),
        ("GET", "/backup/status", None),
        ("GET", "/versions", None),
        ("POST", "/restore", {"relativeKey": "patients/PAT-1001.json"}),
        ("POST", "/schedule", {"frequency": "daily"}),
    ]
    for method, path, body in admin_calls:
        res = api_lambda.lambda_handler(
            _http_event(method, path, claims=doctor_claims, body=body, headers=spoofed_headers),
            None,
        )
        assert res["statusCode"] == 403, f"Expected 403 for Doctor on {method} {path}"

    res_backup = backup_lambda.lambda_handler(
        _http_event("POST", "/backup", claims=doctor_claims, body={}, headers=spoofed_headers),
        None,
    )
    assert res_backup["statusCode"] == 403


# ---------- Doctor Clinical Workflow + Prescription PDF Save ----------

def test_doctor_clinical_crud_and_prescription_pdf_save(aws_env):
    doctor_claims = _make_claims("[Doctor]")

    # Create patient
    pat_res = api_lambda.lambda_handler(
        _http_event(
            "POST",
            "/patients",
            claims=doctor_claims,
            body={"fullName": "Aarav Sharma", "mobileNumber": "9876543210", "department": "Cardiology"},
        ),
        None,
    )
    assert pat_res["statusCode"] == 201
    pat = _parse_body(pat_res)["patient"]
    assert pat["patientId"] == "PAT-1001"
    assert pat["createdByRole"] == "Doctor"

    # List patients
    list_res = api_lambda.lambda_handler(_http_event("GET", "/patients", claims=doctor_claims), None)
    assert list_res["statusCode"] == 200
    assert _parse_body(list_res)["count"] == 1

    # Create prescription
    rx_res = api_lambda.lambda_handler(
        _http_event(
            "POST",
            "/prescriptions",
            claims=doctor_claims,
            body={
                "patientId": "PAT-1001",
                "doctorName": "Dr. Meera Iyer",
                "diagnosis": "Seasonal Viral Rhinitis",
                "medications": [{"name": "Cetirizine", "dosage": "10mg", "frequency": "0-0-1", "duration": "5 days"}],
            },
        ),
        None,
    )
    assert rx_res["statusCode"] == 201
    rx = _parse_body(rx_res)["prescription"]
    assert rx["prescriptionId"] == "RX-2001"

    # Save prescription PDF via PUT /prescriptions/{id} with pdfBase64
    fake_pdf_b64 = base64.b64encode(b"%PDF-1.4\n%MediVault Test\n%%EOF\n").decode("ascii")
    pdf_res = api_lambda.lambda_handler(
        _http_event(
            "PUT",
            "/prescriptions/RX-2001",
            claims=doctor_claims,
            body={"patientId": "PAT-1001", "pdfBase64": fake_pdf_b64},
        ),
        None,
    )
    assert pdf_res["statusCode"] == 200
    assert _parse_body(pdf_res)["pdfKey"] == "input/prescriptions/PAT-1001/RX-2001.pdf"

    # Upload medical record (< 2 MB)
    rec_b64 = base64.b64encode(b"%PDF-1.4\nLab Report\n%%EOF\n").decode("ascii")
    rec_res = api_lambda.lambda_handler(
        _http_event(
            "POST",
            "/records/upload",
            claims=doctor_claims,
            body={
                "patientId": "PAT-1001",
                "fileName": "Lab_Report_023.pdf",
                "department": "Pathology / Lab",
                "fileContent": rec_b64,
            },
        ),
        None,
    )
    assert rec_res["statusCode"] == 201
    uploaded_rec = _parse_body(rec_res)["record"]
    assert "viewUrl" in uploaded_rec and "downloadUrl" in uploaded_rec

    # List medical records as Doctor -> includes presigned viewUrl and downloadUrl
    list_rec_res = api_lambda.lambda_handler(_http_event("GET", "/records", claims=doctor_claims), None)
    assert list_rec_res["statusCode"] == 200
    listed_records = _parse_body(list_rec_res)["records"]
    assert len(listed_records) == 1
    assert listed_records[0]["fileName"] == "Lab_Report_023.pdf"
    assert "response-content-disposition=inline" in listed_records[0]["viewUrl"]
    assert "response-content-disposition=attachment" in listed_records[0]["downloadUrl"]
    assert "X-Amz-Algorithm=AWS4-HMAC-SHA256" in listed_records[0]["viewUrl"]

    # Fetch fresh presigned URLs via GET /records?key=... and GET /records/url?key=...
    for path, key_param in (
        ("/records", "records/PAT-1001/Lab_Report_023.pdf"),
        ("/records/url", "input/records/PAT-1001/Lab_Report_023.pdf"),
    ):
        url_res = api_lambda.lambda_handler(
            _http_event("GET", path, claims=doctor_claims, query={"key": key_param}),
            None,
        )
        assert url_res["statusCode"] == 200
        url_body = _parse_body(url_res)
        assert url_body["relativeKey"] == "records/PAT-1001/Lab_Report_023.pdf"
        assert url_body["contentType"] == "application/pdf"
        assert url_body["expiresInSeconds"] == 300
        assert "response-content-disposition=inline" in url_body["viewUrl"]
        assert "response-content-disposition=attachment" in url_body["downloadUrl"]

    # Path confinement & missing-object checks on GET /records?key=...
    bad_key_res = api_lambda.lambda_handler(
        _http_event("GET", "/records", claims=doctor_claims, query={"key": "patients/PAT-1001.json"}),
        None,
    )
    assert bad_key_res["statusCode"] == 400

    traversal_res = api_lambda.lambda_handler(
        _http_event("GET", "/records", claims=doctor_claims, query={"key": "records/../patients/PAT-1001.json"}),
        None,
    )
    assert traversal_res["statusCode"] == 400

    missing_rec_res = api_lambda.lambda_handler(
        _http_event("GET", "/records", claims=doctor_claims, query={"key": "records/PAT-1001/does-not-exist.pdf"}),
        None,
    )
    assert missing_rec_res["statusCode"] == 404


# ---------- Administrator Backup, Restore, Schedule & Multi-Group ----------

def test_administrator_full_backup_and_restore_flow(aws_env):
    admin_claims = _make_claims("[Administrator]")
    multi_group_claims = _make_claims("[Doctor Administrator]")

    # Seed a patient as Doctor first
    api_lambda.lambda_handler(
        _http_event(
            "POST",
            "/patients",
            claims=_make_claims("[Doctor]"),
            body={"fullName": "Riya Sen", "mobileNumber": "9123456789"},
        ),
        None,
    )

    # Admin updates patient (200)
    upd_res = api_lambda.lambda_handler(
        _http_event(
            "PUT",
            "/patients/PAT-1001",
            claims=admin_claims,
            body={"fullName": "Riya Sen Updated", "mobileNumber": "9123456789"},
        ),
        None,
    )
    assert upd_res["statusCode"] == 200

    # Multi-group [Doctor Administrator] runs POST /backup -> 200
    bkp_res = backup_lambda.lambda_handler(
        _http_event("POST", "/backup", claims=multi_group_claims, body={}),
        None,
    )
    assert bkp_res["statusCode"] == 200
    bkp_body = _parse_body(bkp_res)
    assert bkp_body["status"] == "Success"
    assert bkp_body["triggerType"] == "Manual"
    assert bkp_body["filesCopied"] == 1
    assert bkp_body["snsMessageId"]

    # Admin checks /backup/status -> 200
    status_res = api_lambda.lambda_handler(_http_event("GET", "/backup/status", claims=admin_claims), None)
    assert status_res["statusCode"] == 200
    status_body = _parse_body(status_res)
    assert status_body["summary"]["syncedCount"] == 1

    # Admin checks /versions -> 200
    ver_res = api_lambda.lambda_handler(
        _http_event("GET", "/versions", claims=admin_claims, query={"key": "patients/PAT-1001.json"}),
        None,
    )
    assert ver_res["statusCode"] == 200
    versions = _parse_body(ver_res)["versions"]
    assert len(versions) >= 1

    # Admin deletes patient from Source S3, then restores from Backup S3
    del_res = api_lambda.lambda_handler(
        _http_event("DELETE", "/patients/PAT-1001", claims=admin_claims),
        None,
    )
    assert del_res["statusCode"] == 200

    restore_res = api_lambda.lambda_handler(
        _http_event(
            "POST",
            "/restore",
            claims=admin_claims,
            body={"relativeKey": "patients/PAT-1001.json", "versionId": versions[0]["versionId"]},
        ),
        None,
    )
    assert restore_res["statusCode"] == 200
    assert _parse_body(restore_res)["relativeKey"] == "patients/PAT-1001.json"

    # Admin updates schedule -> 200
    sched_res = api_lambda.lambda_handler(
        _http_event("POST", "/schedule", claims=admin_claims, body={"frequency": "daily"}),
        None,
    )
    assert sched_res["statusCode"] == 200
    assert _parse_body(sched_res)["eventBridgeUpdated"] is True


# ---------- EventBridge Direct Scheduled Backup (No JWT Claims) ----------

def test_eventbridge_scheduled_event_runs_without_claims(aws_env):
    s3 = aws_env["s3"]
    s3.put_object(
        Bucket=SOURCE_BUCKET,
        Key="input/patients/PAT-9001.json",
        Body=json.dumps({"patientId": "PAT-9001", "fullName": "EventBridge Patient"}).encode("utf-8"),
        ContentType="application/json",
    )

    eb_event = {
        "version": "0",
        "id": "evt-12345",
        "detail-type": "Scheduled Event",
        "source": "aws.events",
        "account": "337664200394",
        "time": "2026-12-17T12:00:00Z",
        "region": REGION,
        "resources": [f"arn:aws:events:{REGION}:337664200394:rule/MediVaultBackupSchedule"],
        "detail": {},
    }
    res = backup_lambda.lambda_handler(eb_event, None)
    assert res["status"] == "Success"
    assert res["triggerType"] == "Scheduled"
    assert res["filesCopied"] == 1
    assert res["snsMessageId"]

    copied = s3.get_object(Bucket=BACKUP_BUCKET, Key="output/patients/PAT-9001.json")
    assert b"EventBridge Patient" in copied["Body"].read()

    # Empty Lambda console test event {} should also run Scheduled backup
    res_empty = backup_lambda.lambda_handler({}, None)
    assert res_empty["status"] == "Success"
    assert res_empty["triggerType"] == "Scheduled"
