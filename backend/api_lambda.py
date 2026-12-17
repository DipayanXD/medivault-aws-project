"""MediVaultApiFunction (AWS Lambda, Python 3.12).

Internal Hospital Management, Backup & Recovery API behind Amazon API Gateway (HTTP API).
Enforces RBAC permissions via verified Amazon Cognito JWT `cognito:groups` claims
forwarded by the API Gateway JWT Authorizer (`Doctor` and `Administrator` groups).

Routes:
  - GET    /health                       (Public health check — no JWT required)
  - GET    /patients                     (patients:view — Doctor, Administrator)
  - POST   /patients                     (patients:create — Doctor, Administrator)
  - PUT    /patients/{patientId}         (patients:manage — Administrator)
  - DELETE /patients/{patientId}         (patients:manage — Administrator)
  - GET    /prescriptions                (prescriptions:view — Doctor, Administrator)
  - POST   /prescriptions                (prescriptions:write — Doctor, Administrator)
  - PUT    /prescriptions/{rxId}         (prescriptions:write — Doctor, Administrator)
  - GET    /records                      (records:view — Doctor, Administrator; optional ?key= for presigned URLs)
  - GET    /records/url                  (records:view — Doctor, Administrator; presigned view/download URLs)
  - POST   /records/upload               (records:upload, strict <= 2 MB — Doctor, Administrator)
  - GET    /backup/status                (backup:view — Administrator)
  - GET    /versions                     (backup:manage — Administrator)
  - POST   /restore                      (backup:manage — Administrator)
  - POST   /schedule                     (backup:manage — Administrator)
"""

from __future__ import annotations

import base64
import binascii
import json
import logging
import mimetypes
import os
import re
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import unquote

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

logger = logging.getLogger("MediVaultApiFunction")
logger.setLevel(logging.INFO)

ALLOWED_EXTENSIONS = {".pdf", ".png", ".jpg", ".jpeg", ".txt", ".docx", ".xlsx"}
DEFAULT_MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024  # 2,097,152 bytes (strictly 2 MB)
MAX_HISTORY_ENTRIES = 50
MAX_CONCURRENT_S3_READS = 100
PRESIGNED_URL_TTL_LIST_SECONDS = 3600
PRESIGNED_URL_TTL_ACTION_SECONDS = 300

OVERSIZE_ERROR_MESSAGE = (
    "The file size is too large; it cannot be uploaded. "
    "Please reduce your file size to under 2 MB."
)
ADMIN_FORBIDDEN_MSG = "Access denied: Administrator authorization is required for this operation."

# Extensible RBAC permission registry keyed by Cognito User Pool group names
ROLE_PERMISSIONS: dict[str, set[str]] = {
    "Doctor": {
        "patients:view",
        "patients:create",
        "records:view",
        "records:upload",
        "prescriptions:view",
        "prescriptions:write",
    },
    "Administrator": {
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
    },
    # Future Scope role templates:
    # "Receptionist": {"patients:view", "patients:create"},
    # "LabTechnician": {"patients:view", "records:view", "records:upload"},
}

SCHEDULE_DEFAULTS = {
    "testing_5min": {
        "expression": "rate(5 minutes)",
        "label": "Every 5 Minutes (Testing)",
    },
    "daily": {
        "expression": "rate(1 day)",
        "label": "Daily",
    },
    "weekly": {
        "expression": "rate(7 days)",
        "label": "Weekly",
    },
}


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _utc_iso(dt: datetime | None = None) -> str:
    return (dt or _utc_now()).astimezone(timezone.utc).isoformat()


def _normalize_prefix(raw: str | None, default: str) -> str:
    value = (raw if raw is not None else default).strip().lstrip("/")
    if value and not value.endswith("/"):
        value += "/"
    return value


def _cors_headers() -> dict[str, str]:
    allowed_origin = os.environ.get("ALLOWED_ORIGIN", "*").strip() or "*"
    return {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": allowed_origin,
        "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type,Accept,Authorization",
    }


def _response(status_code: int, payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "statusCode": status_code,
        "headers": _cors_headers(),
        "body": json.dumps(payload, default=str),
    }


def _extract_method_and_path(event: dict[str, Any]) -> tuple[str, str]:
    req_ctx = event.get("requestContext") or {}
    http_ctx = req_ctx.get("http") or {}

    method = str(http_ctx.get("method") or event.get("httpMethod") or "GET").upper()
    raw_path = str(http_ctx.get("path") or event.get("rawPath") or event.get("path") or "/")

    stage = req_ctx.get("stage")
    if stage and stage != "$default" and raw_path.startswith(f"/{stage}"):
        raw_path = raw_path[len(stage) + 1:] or "/"

    normalized = "/" + raw_path.strip("/") if raw_path.strip("/") else "/"
    return method, normalized


def _is_real_config_value(raw: str | None) -> bool:
    val = (raw or "").strip()
    if not val:
        return False
    upper = val.upper()
    if "XXXXXXXX" in upper or "YOUR-" in upper or upper.startswith(("YOUR_", "REPLACE_", "<")):
        return False
    return True


def _extract_jwt_claims(event: dict[str, Any]) -> dict[str, Any] | None:
    if not isinstance(event, dict):
        return None
    req_ctx = event.get("requestContext")
    if not isinstance(req_ctx, dict):
        return None
    auth_ctx = req_ctx.get("authorizer")
    if not isinstance(auth_ctx, dict):
        return None
    jwt_ctx = auth_ctx.get("jwt")
    if not isinstance(jwt_ctx, dict):
        return None
    claims = jwt_ctx.get("claims")
    if not isinstance(claims, dict) or not claims:
        return None
    return claims


def _authenticate_jwt_claims(event: dict[str, Any]) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    claims = _extract_jwt_claims(event)
    if not claims:
        return None, _response(401, {"error": "Unauthorized: missing JWT authentication claims."})

    sub = str(claims.get("sub") or "").strip()
    username = str(claims.get("username") or claims.get("cognito:username") or "").strip()
    if not sub and not username:
        return None, _response(401, {"error": "Unauthorized: invalid JWT claims (missing subject)."})

    token_use = claims.get("token_use")
    if token_use is not None and str(token_use).strip() != "access":
        return None, _response(401, {"error": "Unauthorized: Cognito access token is required."})

    exp = claims.get("exp")
    if exp is not None:
        try:
            if float(exp) <= time.time():
                return None, _response(401, {"error": "Unauthorized: JWT token has expired."})
        except (TypeError, ValueError):
            return None, _response(401, {"error": "Unauthorized: invalid JWT expiration claim."})

    pool_id = os.environ.get("COGNITO_USER_POOL_ID", "").strip()
    if _is_real_config_value(pool_id) and "iss" in claims:
        region = os.environ.get("COGNITO_REGION", "").strip() or (
            pool_id.split("_", 1)[0] if "_" in pool_id else (os.environ.get("AWS_REGION") or "eu-north-1")
        )
        expected_iss = f"https://cognito-idp.{region}.amazonaws.com/{pool_id}"
        if str(claims.get("iss") or "").strip() != expected_iss:
            return None, _response(401, {"error": "Unauthorized: invalid token issuer."})

    client_id = os.environ.get("COGNITO_CLIENT_ID", "").strip()
    if _is_real_config_value(client_id):
        token_client = claims.get("client_id") if "client_id" in claims else claims.get("aud")
        if token_client is not None and str(token_client).strip() != client_id:
            return None, _response(401, {"error": "Unauthorized: invalid token audience."})

    return claims, None


def _parse_cognito_groups(raw_groups: Any) -> list[str]:
    if raw_groups is None:
        return []
    if isinstance(raw_groups, (list, tuple, set)):
        return [str(item).strip() for item in raw_groups if str(item).strip()]
    text = str(raw_groups).strip()
    if not text or text == "[]":
        return []
    # HTTP API JWT authorizer often serializes cognito:groups as "[Doctor Administrator]"
    if text.startswith("[") and text.endswith("]"):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, list):
                return [str(item).strip() for item in parsed if str(item).strip()]
        except json.JSONDecodeError:
            pass
        text = text[1:-1].strip()
    if not text:
        return []
    return [part for part in (tok.strip().strip("'\"") for tok in re.split(r"[\s,]+", text)) if part]


def _resolve_primary_role(groups: list[str]) -> str:
    if "Administrator" in groups:
        return "Administrator"
    if "Doctor" in groups:
        return "Doctor"
    return groups[0] if groups else "Unassigned"


def _require_permission(groups: list[str], permission: str) -> dict[str, Any] | None:
    if not groups:
        return _response(
            403,
            {"error": "Access denied: no Cognito group assigned. Contact an Administrator."},
        )
    allowed_perms: set[str] = set()
    for group in groups:
        allowed_perms.update(ROLE_PERMISSIONS.get(group, set()))
    if not allowed_perms:
        return _response(403, {"error": f"Access denied: unrecognized group(s) {groups}."})
    if permission not in allowed_perms:
        return _response(403, {"error": ADMIN_FORBIDDEN_MSG})
    return None


def _parse_json_body(event: dict[str, Any]) -> dict[str, Any]:
    raw_body = event.get("body")
    if raw_body is None or raw_body == "":
        return {}
    if isinstance(raw_body, dict):
        return raw_body
    if event.get("isBase64Encoded"):
        raw_body = base64.b64decode(raw_body).decode("utf-8")
    parsed = json.loads(raw_body)
    if not isinstance(parsed, dict):
        raise ValueError("Request JSON body must be an object.")
    return parsed


def _sanitize_id(raw_id: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "", unquote(raw_id).strip())
    if not cleaned or ".." in cleaned:
        raise ValueError("Invalid identifier format.")
    return cleaned


def _sanitize_filename(raw_name: str) -> str:
    base = os.path.basename(raw_name.replace("\\", "/")).strip()
    stem, ext = os.path.splitext(base)
    clean_stem = re.sub(r"[^A-Za-z0-9._-]+", "_", stem).strip("._-")
    if not clean_stem:
        clean_stem = f"document_{uuid.uuid4().hex[:6]}"
    return f"{clean_stem}{ext.lower()}"


def _sanitize_relative_key(raw_key: str, source_prefix: str, backup_prefix: str) -> str:
    cleaned = unquote(raw_key).replace("\\", "/").strip().lstrip("/")
    for prefix in (source_prefix, backup_prefix):
        if prefix and cleaned.startswith(prefix):
            cleaned = cleaned[len(prefix):]
    cleaned = cleaned.lstrip("/")
    if not cleaned or ".." in cleaned.split("/"):
        raise ValueError("Invalid S3 object key specified.")
    return cleaned


def _sanitize_record_relative_key(raw_key: str, source_prefix: str) -> str:
    """Validate and normalize a medical record key strictly under `records/<patientId>/<file>`."""
    cleaned = _sanitize_relative_key(raw_key, source_prefix, "")
    if not cleaned.startswith("records/"):
        raise ValueError("Invalid medical record key: must reside under 'records/'.")
    after_records = cleaned[len("records/"):]
    parts = [part for part in after_records.split("/") if part]
    if len(parts) < 2:
        raise ValueError("Invalid medical record key: missing patientId or fileName.")
    return cleaned


def _ascii_meta(value: str | None, fallback: str = "", max_len: int = 256) -> str:
    text = (value if value is not None else fallback).strip()
    cleaned = re.sub(r"[\r\n]+", " ", text)
    ascii_safe = cleaned.encode("ascii", "ignore").decode("ascii").strip()
    return (ascii_safe or fallback)[:max_len]


def _get_max_file_size_bytes() -> int:
    raw = os.environ.get("MAX_FILE_SIZE_BYTES", str(DEFAULT_MAX_FILE_SIZE_BYTES)).strip()
    try:
        parsed = int(raw)
        return parsed if parsed > 0 else DEFAULT_MAX_FILE_SIZE_BYTES
    except ValueError:
        return DEFAULT_MAX_FILE_SIZE_BYTES


def _categorize_relative_key(relative_key: str) -> tuple[str, str]:
    if relative_key.startswith("patients/"):
        pid = os.path.splitext(os.path.basename(relative_key))[0]
        return "Patient Profile", pid
    if relative_key.startswith("prescriptions/"):
        parts = relative_key.split("/")
        pid = parts[1] if len(parts) >= 3 else ""
        return "Prescription", pid
    if relative_key.startswith("records/"):
        parts = relative_key.split("/")
        pid = parts[1] if len(parts) >= 3 else ""
        return "Medical Record", pid
    return "Hospital File", ""


def _read_json_from_s3(s3_client: Any, bucket: str, key: str, default: Any = None) -> Any:
    try:
        obj = s3_client.get_object(Bucket=bucket, Key=key)
        return json.loads(obj["Body"].read().decode("utf-8"))
    except ClientError as exc:
        code = exc.response.get("Error", {}).get("Code", "")
        if code in ("NoSuchKey", "404", "NotFound"):
            return default
        logger.warning("S3 read error for %s/%s: %s", bucket, key, exc)
        return default
    except Exception as exc:
        logger.warning("Malformed JSON at %s/%s: %s", bucket, key, exc)
        return default


def _read_json_batch(s3_client: Any, bucket: str, keys: list[str]) -> list[dict[str, Any]]:
    capped = keys[:MAX_CONCURRENT_S3_READS]
    if not capped:
        return []
    results: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(_read_json_from_s3, s3_client, bucket, key, None) for key in capped]
        for fut in futures:
            data = fut.result()
            if isinstance(data, dict):
                results.append(data)
    return results


def _list_bucket_objects(s3_client: Any, bucket: str, prefix: str) -> dict[str, dict[str, Any]]:
    objects: dict[str, dict[str, Any]] = {}
    paginator = s3_client.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=bucket, Prefix=prefix):
        for item in page.get("Contents", []):
            key = item["Key"]
            if key == prefix or key.endswith("/"):
                continue
            rel = key[len(prefix):].lstrip("/")
            if not rel:
                continue
            objects[rel] = {
                "key": key,
                "relativeKey": rel,
                "sizeBytes": int(item.get("Size", 0)),
                "etag": str(item.get("ETag", "")).strip('"'),
                "lastModifiedDt": item["LastModified"].astimezone(timezone.utc),
                "lastModified": _utc_iso(item["LastModified"]),
            }
    return objects


def _extract_head_metadata(head: dict[str, Any]) -> dict[str, Any]:
    """Normalize S3 head_object response fields into record metadata."""
    meta = head.get("Metadata") or {}
    return {
        "patientId": meta.get("patient-id", ""),
        "department": meta.get("department", "General"),
        "uploadedBy": meta.get("uploaded-by", "Hospital Staff"),
        "originalFilename": meta.get("original-filename", ""),
        "notes": meta.get("notes", ""),
        "contentType": head.get("ContentType", "application/octet-stream"),
        "contentLength": int(head.get("ContentLength", 0)),
        "lastModified": _utc_iso(head["LastModified"]) if head.get("LastModified") else None,
        "versionId": head.get("VersionId"),
    }


def _fetch_head_metadata(s3_client: Any, bucket: str, key: str) -> dict[str, Any]:
    try:
        head = s3_client.head_object(Bucket=bucket, Key=key)
        return _extract_head_metadata(head)
    except Exception as exc:
        logger.debug("head_object failed for %s/%s: %s", bucket, key, exc)
        return {}


def _fetch_head_batch(s3_client: Any, bucket: str, keys: list[str]) -> dict[str, dict[str, Any]]:
    capped = keys[:MAX_CONCURRENT_S3_READS]
    if not capped:
        return {}
    results: dict[str, dict[str, Any]] = {}
    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = {key: pool.submit(_fetch_head_metadata, s3_client, bucket, key) for key in capped}
        for key, fut in futures.items():
            results[key] = fut.result()
    return results


def _append_history(s3_client: Any, bucket: str, history_key: str, entry: dict[str, Any]) -> None:
    existing = _read_json_from_s3(s3_client, bucket, history_key, [])
    if not isinstance(existing, list):
        existing = []
    updated = ([entry] + existing)[:MAX_HISTORY_ENTRIES]
    s3_client.put_object(
        Bucket=bucket,
        Key=history_key,
        Body=json.dumps(updated, indent=2, default=str).encode("utf-8"),
        ContentType="application/json",
    )


def _publish_sns(
    sns_client: Any,
    topic_arn: str,
    subject: str,
    message: str,
) -> tuple[str | None, str | None]:
    if not topic_arn:
        logger.info("SNS_TOPIC_ARN not set; skipping SNS publish for '%s'.", subject)
        return None, "SNS_TOPIC_ARN is not configured."
    try:
        res = sns_client.publish(TopicArn=topic_arn, Subject=subject[:100], Message=message)
        return res.get("MessageId"), None
    except Exception as exc:
        logger.error("SNS publish error: %s", exc)
        return None, str(exc)


def _get_bucket_versioning_status(s3_client: Any, bucket: str) -> str:
    try:
        res = s3_client.get_bucket_versioning(Bucket=bucket)
        return str(res.get("Status") or "Disabled")
    except Exception:
        return "Unknown"


def _compute_next_backup_iso(schedule_expr: str, last_success_iso: str | None) -> str | None:
    expr = (schedule_expr or "").strip()
    now = _utc_now()
    base = now
    if last_success_iso:
        try:
            parsed = datetime.fromisoformat(last_success_iso.replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            base = parsed.astimezone(timezone.utc)
        except ValueError:
            base = now

    if expr == "rate(5 minutes)":
        nxt = base + timedelta(minutes=5)
        while nxt <= now:
            nxt += timedelta(minutes=5)
        return _utc_iso(nxt)
    if expr == "rate(1 day)":
        nxt = base + timedelta(days=1)
        while nxt <= now:
            nxt += timedelta(days=1)
        return _utc_iso(nxt)
    if expr == "rate(7 days)":
        nxt = base + timedelta(days=7)
        while nxt <= now:
            nxt += timedelta(days=7)
        return _utc_iso(nxt)
    return None


def _next_sequential_id(existing_ids: list[str], prefix: str, start: int = 1001) -> str:
    highest = start - 1
    pattern = re.compile(rf"^{re.escape(prefix)}-(\d+)$")
    for item in existing_ids:
        match = pattern.match(item)
        if match:
            highest = max(highest, int(match.group(1)))
    return f"{prefix}-{highest + 1}"


def _patient_exists(s3_client: Any, bucket: str, source_prefix: str, patient_id: str) -> dict[str, Any] | None:
    key = f"{source_prefix}patients/{patient_id}.json"
    data = _read_json_from_s3(s3_client, bucket, key, None)
    return data if isinstance(data, dict) else None


# ---------- Patient Endpoints ----------

def _handle_list_patients(
    s3_client: Any,
    source_bucket: str,
    source_prefix: str,
) -> dict[str, Any]:
    patients_prefix = f"{source_prefix}patients/"
    rx_prefix = f"{source_prefix}prescriptions/"
    rec_prefix = f"{source_prefix}records/"

    patient_objs = _list_bucket_objects(s3_client, source_bucket, patients_prefix)
    rx_objs = _list_bucket_objects(s3_client, source_bucket, rx_prefix)
    rec_objs = _list_bucket_objects(s3_client, source_bucket, rec_prefix)

    rx_counts: dict[str, int] = {}
    for rel in rx_objs:
        if not rel.endswith(".json"):
            continue  # skip generated PDF copies
        pid = rel.split("/", 1)[0]
        rx_counts[pid] = rx_counts.get(pid, 0) + 1

    rec_counts: dict[str, int] = {}
    for rel in rec_objs:
        pid = rel.split("/", 1)[0]
        rec_counts[pid] = rec_counts.get(pid, 0) + 1

    patient_keys = [obj["key"] for obj in patient_objs.values() if obj["key"].endswith(".json")]
    profiles = _read_json_batch(s3_client, source_bucket, patient_keys)

    enriched: list[dict[str, Any]] = []
    for prof in profiles:
        pid = str(prof.get("patientId") or "")
        if not pid:
            continue
        enriched.append(
            {
                **prof,
                "prescriptionsCount": rx_counts.get(pid, 0),
                "recordsCount": rec_counts.get(pid, 0),
            }
        )

    enriched.sort(key=lambda item: item.get("updatedAt") or item.get("createdAt") or "", reverse=True)
    return _response(200, {"patients": enriched, "count": len(enriched)})


def _handle_create_patient(
    event: dict[str, Any],
    s3_client: Any,
    source_bucket: str,
    source_prefix: str,
    user_role: str,
) -> dict[str, Any]:
    body = _parse_json_body(event)
    full_name = str(body.get("fullName") or "").strip()
    mobile = str(body.get("mobileNumber") or "").strip()

    if not full_name:
        return _response(400, {"error": "Patient full name is required."})
    if not mobile or len(re.sub(r"\D", "", mobile)) < 7:
        return _response(400, {"error": "A valid mobile number (at least 7 digits) is required."})

    patients_prefix = f"{source_prefix}patients/"
    existing_objs = _list_bucket_objects(s3_client, source_bucket, patients_prefix)
    existing_ids = [os.path.splitext(rel)[0] for rel in existing_objs]
    patient_id = _next_sequential_id(existing_ids, "PAT", 1001)

    now_iso = _utc_iso()
    patient_doc = {
        "patientId": patient_id,
        "fullName": full_name,
        "mobileNumber": mobile,
        "age": str(body.get("age") or "").strip(),
        "gender": str(body.get("gender") or "").strip() or "Unspecified",
        "bloodGroup": str(body.get("bloodGroup") or "").strip() or "Unknown",
        "department": str(body.get("department") or "").strip() or "General Medicine",
        "notes": str(body.get("notes") or "").strip(),
        "createdAt": now_iso,
        "updatedAt": now_iso,
        "createdByRole": user_role,
        "s3Key": f"{patients_prefix}{patient_id}.json",
    }

    put_res = s3_client.put_object(
        Bucket=source_bucket,
        Key=patient_doc["s3Key"],
        Body=json.dumps(patient_doc, indent=2).encode("utf-8"),
        ContentType="application/json",
        Metadata={
            "patient-id": patient_id,
            "department": _ascii_meta(patient_doc["department"], "General", 100),
            "uploaded-by": _ascii_meta(user_role, "doctor", 64),
        },
    )

    logger.info(json.dumps({"event": "PATIENT_CREATED", "patientId": patient_id, "role": user_role}))
    return _response(
        201,
        {
            "message": f"Patient profile {patient_id} saved to Source S3 ({patient_doc['s3Key']}).",
            "patient": {**patient_doc, "prescriptionsCount": 0, "recordsCount": 0},
            "versionId": put_res.get("VersionId"),
            "etag": str(put_res.get("ETag", "")).strip('"'),
        },
    )


def _handle_update_patient(
    event: dict[str, Any],
    patient_id: str,
    s3_client: Any,
    source_bucket: str,
    source_prefix: str,
    user_role: str,
) -> dict[str, Any]:
    safe_pid = _sanitize_id(patient_id)
    key = f"{source_prefix}patients/{safe_pid}.json"
    existing = _read_json_from_s3(s3_client, source_bucket, key, None)
    if not isinstance(existing, dict):
        return _response(404, {"error": f"Patient '{safe_pid}' not found in Source S3."})

    body = _parse_json_body(event)
    full_name = str(body.get("fullName", existing.get("fullName", ""))).strip()
    mobile = str(body.get("mobileNumber", existing.get("mobileNumber", ""))).strip()
    if not full_name:
        return _response(400, {"error": "Patient full name cannot be empty."})
    if not mobile or len(re.sub(r"\D", "", mobile)) < 7:
        return _response(400, {"error": "A valid mobile number is required."})

    updated = {
        **existing,
        "patientId": safe_pid,
        "fullName": full_name,
        "mobileNumber": mobile,
        "age": str(body.get("age", existing.get("age", ""))).strip(),
        "gender": str(body.get("gender", existing.get("gender", "Unspecified"))).strip() or "Unspecified",
        "bloodGroup": str(body.get("bloodGroup", existing.get("bloodGroup", "Unknown"))).strip() or "Unknown",
        "department": str(body.get("department", existing.get("department", "General Medicine"))).strip() or "General Medicine",
        "notes": str(body.get("notes", existing.get("notes", ""))).strip(),
        "updatedAt": _utc_iso(),
        "updatedByRole": user_role,
        "s3Key": key,
    }

    put_res = s3_client.put_object(
        Bucket=source_bucket,
        Key=key,
        Body=json.dumps(updated, indent=2).encode("utf-8"),
        ContentType="application/json",
        Metadata={
            "patient-id": safe_pid,
            "department": _ascii_meta(updated["department"], "General", 100),
            "uploaded-by": _ascii_meta(user_role, "admin", 64),
        },
    )

    return _response(
        200,
        {
            "message": f"Patient profile {safe_pid} updated in Source S3.",
            "patient": updated,
            "versionId": put_res.get("VersionId"),
        },
    )


def _handle_delete_patient(
    patient_id: str,
    s3_client: Any,
    source_bucket: str,
    source_prefix: str,
) -> dict[str, Any]:
    safe_pid = _sanitize_id(patient_id)
    key = f"{source_prefix}patients/{safe_pid}.json"
    existing = _read_json_from_s3(s3_client, source_bucket, key, None)
    if not isinstance(existing, dict):
        return _response(404, {"error": f"Patient '{safe_pid}' not found in Source S3."})

    s3_client.delete_object(Bucket=source_bucket, Key=key)
    logger.info(json.dumps({"event": "PATIENT_DELETED_FROM_SOURCE", "patientId": safe_pid, "key": key}))

    return _response(
        200,
        {
            "message": (
                f"Patient '{safe_pid}' deleted from Source S3 ({key}). "
                "Any previously backed-up copies remain safely retained in Backup S3."
            ),
            "patientId": safe_pid,
            "deletedKey": key,
        },
    )


# ---------- Prescription Endpoints ----------

def _handle_list_prescriptions(
    event: dict[str, Any],
    s3_client: Any,
    source_bucket: str,
    source_prefix: str,
) -> dict[str, Any]:
    params = event.get("queryStringParameters") or {}
    raw_pid = str(params.get("patientId") or "").strip()
    rx_prefix = f"{source_prefix}prescriptions/"
    if raw_pid:
        rx_prefix = f"{rx_prefix}{_sanitize_id(raw_pid)}/"

    objs = _list_bucket_objects(s3_client, source_bucket, rx_prefix)
    keys = [obj["key"] for obj in objs.values() if obj["key"].endswith(".json")]
    prescriptions = _read_json_batch(s3_client, source_bucket, keys)
    prescriptions.sort(key=lambda item: item.get("updatedAt") or item.get("createdAt") or "", reverse=True)
    return _response(200, {"prescriptions": prescriptions, "count": len(prescriptions)})


def _validate_medications(raw_meds: Any) -> list[dict[str, str]]:
    if not isinstance(raw_meds, list) or len(raw_meds) == 0:
        raise ValueError("At least one medication entry is required.")
    cleaned: list[dict[str, str]] = []
    for med in raw_meds:
        if not isinstance(med, dict):
            raise ValueError("Each medication entry must be an object.")
        name = str(med.get("name") or "").strip()
        if not name:
            raise ValueError("Medication name cannot be empty.")
        cleaned.append(
            {
                "name": name,
                "dosage": str(med.get("dosage") or "").strip(),
                "frequency": str(med.get("frequency") or "").strip(),
                "timing": str(med.get("timing") or "").strip()[:20],
                "duration": str(med.get("duration") or "").strip(),
            }
        )
    return cleaned


def _clean_vitals(raw: Any) -> dict[str, str]:
    raw = raw if isinstance(raw, dict) else {}
    return {key: str(raw.get(key) or "").strip()[:12] for key in ("bp", "pulse", "temperature", "weight")}


def _store_prescription_pdf(
    s3_client: Any,
    source_bucket: str,
    json_key: str,
    rx_id: str,
    patient_id: str,
    pdf_b64: Any,
) -> dict[str, Any]:
    """Store the browser-generated prescription PDF next to its JSON (same S3 prefix => auto-backed-up)."""
    if not isinstance(pdf_b64, str) or not pdf_b64.strip():
        return _response(400, {"error": "pdfBase64 must be a non-empty Base64 string."})
    encoded = pdf_b64.strip()
    max_size = _get_max_file_size_bytes()
    # Reject oversized payloads before decoding them into memory.
    if len(encoded) > 4 * ((max_size + 2) // 3):
        return _response(413, {"error": "Generated prescription PDF exceeds the 2 MB limit."})
    try:
        pdf_bytes = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        return _response(400, {"error": "Invalid Base64 PDF payload."})
    if not pdf_bytes.startswith(b"%PDF"):
        return _response(400, {"error": "Payload is not a valid PDF file."})
    if len(pdf_bytes) > max_size:
        return _response(413, {"error": "Generated prescription PDF exceeds the 2 MB limit."})

    pdf_key = f"{json_key[: -len('.json')]}.pdf" if json_key.endswith(".json") else f"{json_key}.pdf"
    put_res = s3_client.put_object(
        Bucket=source_bucket,
        Key=pdf_key,
        Body=pdf_bytes,
        ContentType="application/pdf",
        Metadata={"patient-id": patient_id, "prescription-id": rx_id},
    )
    return _response(
        200,
        {
            "message": f"Prescription PDF for {rx_id} saved to Source S3 ({pdf_key}).",
            "pdfKey": pdf_key,
            "versionId": put_res.get("VersionId"),
        },
    )


def _handle_create_prescription(
    event: dict[str, Any],
    s3_client: Any,
    source_bucket: str,
    source_prefix: str,
    user_role: str,
) -> dict[str, Any]:
    body = _parse_json_body(event)
    raw_pid = str(body.get("patientId") or "").strip()
    if not raw_pid:
        return _response(400, {"error": "patientId is required."})
    patient_id = _sanitize_id(raw_pid)

    patient = _patient_exists(s3_client, source_bucket, source_prefix, patient_id)
    if not patient:
        return _response(404, {"error": f"Patient '{patient_id}' was not found in Source S3."})

    doctor_name = str(body.get("doctorName") or "").strip()
    diagnosis = str(body.get("diagnosis") or "").strip()
    if not doctor_name:
        return _response(400, {"error": "Prescribing doctor name is required."})
    if not diagnosis:
        return _response(400, {"error": "Clinical diagnosis is required."})

    medications = _validate_medications(body.get("medications"))

    all_rx_objs = _list_bucket_objects(s3_client, source_bucket, f"{source_prefix}prescriptions/")
    existing_rx_ids = [os.path.splitext(os.path.basename(rel))[0] for rel in all_rx_objs]
    rx_id = _next_sequential_id(existing_rx_ids, "RX", 2001)

    now_iso = _utc_iso()
    s3_key = f"{source_prefix}prescriptions/{patient_id}/{rx_id}.json"
    rx_doc = {
        "prescriptionId": rx_id,
        "patientId": patient_id,
        "patientName": patient.get("fullName", patient_id),
        "doctorName": doctor_name,
        "diagnosis": diagnosis,
        "medications": medications,
        "instructions": str(body.get("instructions") or "").strip(),
        "followUpDate": str(body.get("followUpDate") or "").strip(),
        "complaints": str(body.get("complaints") or "").strip()[:500],
        "investigations": str(body.get("investigations") or "").strip()[:500],
        "vitals": _clean_vitals(body.get("vitals")),
        "createdAt": now_iso,
        "updatedAt": now_iso,
        "updatedByRole": user_role,
        "s3Key": s3_key,
    }

    put_res = s3_client.put_object(
        Bucket=source_bucket,
        Key=s3_key,
        Body=json.dumps(rx_doc, indent=2).encode("utf-8"),
        ContentType="application/json",
        Metadata={
            "patient-id": patient_id,
            "prescription-id": rx_id,
            "uploaded-by": _ascii_meta(doctor_name, user_role, 100),
        },
    )

    return _response(
        201,
        {
            "message": f"Prescription {rx_id} auto-saved to Source S3 ({s3_key}).",
            "prescription": rx_doc,
            "versionId": put_res.get("VersionId"),
        },
    )


def _handle_update_prescription(
    event: dict[str, Any],
    rx_id: str,
    s3_client: Any,
    source_bucket: str,
    source_prefix: str,
    user_role: str,
) -> dict[str, Any]:
    safe_rx_id = _sanitize_id(rx_id)
    body = _parse_json_body(event)

    rx_prefix = f"{source_prefix}prescriptions/"
    target_key: str | None = None
    raw_pid = str(body.get("patientId") or "").strip()
    if raw_pid:
        candidate = f"{rx_prefix}{_sanitize_id(raw_pid)}/{safe_rx_id}.json"
        if _read_json_from_s3(s3_client, source_bucket, candidate, None):
            target_key = candidate

    if not target_key:
        all_rx_objs = _list_bucket_objects(s3_client, source_bucket, rx_prefix)
        suffix = f"/{safe_rx_id}.json"
        for obj in all_rx_objs.values():
            if obj["key"].endswith(suffix):
                target_key = obj["key"]
                break

    if not target_key:
        return _response(404, {"error": f"Prescription '{safe_rx_id}' was not found in Source S3."})

    existing = _read_json_from_s3(s3_client, source_bucket, target_key, None)
    if not isinstance(existing, dict):
        return _response(404, {"error": f"Prescription '{safe_rx_id}' could not be loaded."})

    pdf_only = set(body.keys()) <= {"patientId", "pdfBase64"}
    if "pdfBase64" in body and pdf_only:
        return _store_prescription_pdf(
            s3_client,
            source_bucket,
            target_key,
            safe_rx_id,
            str(existing.get("patientId", "")),
            body.get("pdfBase64"),
        )

    doctor_name = str(body.get("doctorName", existing.get("doctorName", ""))).strip()
    diagnosis = str(body.get("diagnosis", existing.get("diagnosis", ""))).strip()
    if not doctor_name or not diagnosis:
        return _response(400, {"error": "Doctor name and diagnosis are required."})

    medications = (
        _validate_medications(body["medications"])
        if "medications" in body
        else existing.get("medications", [])
    )

    updated = {
        **existing,
        "prescriptionId": safe_rx_id,
        "doctorName": doctor_name,
        "diagnosis": diagnosis,
        "medications": medications,
        "instructions": str(body.get("instructions", existing.get("instructions", ""))).strip(),
        "followUpDate": str(body.get("followUpDate", existing.get("followUpDate", ""))).strip(),
        "complaints": str(body.get("complaints", existing.get("complaints", ""))).strip()[:500],
        "investigations": str(body.get("investigations", existing.get("investigations", ""))).strip()[:500],
        "vitals": _clean_vitals(body["vitals"]) if "vitals" in body else existing.get("vitals", {}),
        "updatedAt": _utc_iso(),
        "updatedByRole": user_role,
        "s3Key": target_key,
    }

    # Combined edit + PDF request: validate the JSON update before writing either object.
    if "pdfBase64" in body:
        pdf_res = _store_prescription_pdf(
            s3_client,
            source_bucket,
            target_key,
            safe_rx_id,
            str(existing.get("patientId", "")),
            body.get("pdfBase64"),
        )
        if pdf_res.get("statusCode") != 200:
            return pdf_res

    put_res = s3_client.put_object(
        Bucket=source_bucket,
        Key=target_key,
        Body=json.dumps(updated, indent=2).encode("utf-8"),
        ContentType="application/json",
        Metadata={
            "patient-id": str(updated.get("patientId", "")),
            "prescription-id": safe_rx_id,
            "uploaded-by": _ascii_meta(doctor_name, user_role, 100),
        },
    )

    return _response(
        200,
        {
            "message": f"Prescription {safe_rx_id} updated in Source S3 ({target_key}).",
            "prescription": updated,
            "versionId": put_res.get("VersionId"),
        },
    )


# ---------- Medical Records Endpoints ----------

def _resolve_record_content_type(file_name: str, stored_content_type: str | None) -> str:
    """Resolve a displayable MIME type, inferring from extension when S3 stores generic bytes."""
    ctype = (stored_content_type or "").strip()
    if ctype and ctype != "application/octet-stream":
        return ctype
    guessed, _ = mimetypes.guess_type(file_name)
    return guessed or ctype or "application/octet-stream"


def _safe_disposition_filename(file_name: str) -> str:
    """Return an ASCII-safe filename for Content-Disposition presigned URL parameters."""
    safe = _ascii_meta(os.path.basename(file_name), "medical-record", 180)
    return safe.replace('"', "").replace("\\", "").replace(";", "_") or "medical-record"


def _build_record_presigned_urls(
    s3_client: Any,
    bucket: str,
    key: str,
    file_name: str,
    content_type: str,
    expires_in: int = PRESIGNED_URL_TTL_ACTION_SECONDS,
) -> tuple[str, str]:
    """Generate short-lived SigV4 presigned S3 GET URLs for inline viewing and attachment download."""
    safe_name = _safe_disposition_filename(file_name)
    view_url = s3_client.generate_presigned_url(
        "get_object",
        Params={
            "Bucket": bucket,
            "Key": key,
            "ResponseContentType": content_type,
            "ResponseContentDisposition": f'inline; filename="{safe_name}"',
        },
        ExpiresIn=expires_in,
    )
    download_url = s3_client.generate_presigned_url(
        "get_object",
        Params={
            "Bucket": bucket,
            "Key": key,
            "ResponseContentType": content_type,
            "ResponseContentDisposition": f'attachment; filename="{safe_name}"',
        },
        ExpiresIn=expires_in,
    )
    return view_url, download_url


def _build_record_item(
    s3_client: Any,
    bucket: str,
    key: str,
    source_prefix: str,
    meta: dict[str, Any],
    size_bytes: int,
    uploaded_at: str | None,
    expires_in: int,
) -> dict[str, Any]:
    """Assemble a medical record response item with presigned view/download URLs."""
    rel_after_records = key[len(f"{source_prefix}records/"):].lstrip("/")
    parts = rel_after_records.split("/", 1)
    pid = parts[0] if len(parts) == 2 else ""
    fname = parts[1] if len(parts) == 2 else parts[0]
    ext = os.path.splitext(fname)[1].lstrip(".").upper() or "FILE"
    resolved_ctype = _resolve_record_content_type(fname, meta.get("contentType"))
    view_url, download_url = _build_record_presigned_urls(
        s3_client,
        bucket,
        key,
        fname,
        resolved_ctype,
        expires_in=expires_in,
    )
    return {
        "fileName": fname,
        "relativeKey": f"records/{rel_after_records}",
        "s3Key": key,
        "patientId": meta.get("patientId") or pid,
        "department": meta.get("department", "General"),
        "uploadedBy": meta.get("uploadedBy", "Hospital Staff"),
        "notes": meta.get("notes", ""),
        "fileType": ext,
        "contentType": resolved_ctype,
        "sizeBytes": size_bytes,
        "uploadedAt": uploaded_at,
        "versionId": meta.get("versionId"),
        "viewUrl": view_url,
        "downloadUrl": download_url,
    }


def _handle_get_record_url(
    event: dict[str, Any],
    s3_client: Any,
    source_bucket: str,
    source_prefix: str,
) -> dict[str, Any]:
    """Validate record key, confirm presence in Source S3, and return short-lived presigned URLs."""
    params = event.get("queryStringParameters") or {}
    raw_key = str(params.get("key") or params.get("relativeKey") or params.get("s3Key") or "").strip()
    if not raw_key:
        return _response(400, {"error": "Query parameter 'key' is required to inspect a medical record."})

    rel_key = _sanitize_record_relative_key(raw_key, source_prefix)
    object_key = f"{source_prefix}{rel_key}"

    try:
        head = s3_client.head_object(Bucket=source_bucket, Key=object_key)
    except ClientError as exc:
        code = exc.response.get("Error", {}).get("Code", "")
        if code in ("NoSuchKey", "404", "NotFound"):
            return _response(404, {"error": f"Medical record '{rel_key}' was not found in Source S3."})
        raise

    meta = _extract_head_metadata(head)
    record_item = _build_record_item(
        s3_client=s3_client,
        bucket=source_bucket,
        key=object_key,
        source_prefix=source_prefix,
        meta=meta,
        size_bytes=meta.get("contentLength", 0),
        uploaded_at=meta.get("lastModified"),
        expires_in=PRESIGNED_URL_TTL_ACTION_SECONDS,
    )
    return _response(
        200,
        {
            **record_item,
            "record": record_item,
            "expiresInSeconds": PRESIGNED_URL_TTL_ACTION_SECONDS,
        },
    )


def _handle_list_records(
    event: dict[str, Any],
    s3_client: Any,
    source_bucket: str,
    source_prefix: str,
) -> dict[str, Any]:
    params = event.get("queryStringParameters") or {}
    if params.get("key") or params.get("relativeKey") or params.get("s3Key"):
        return _handle_get_record_url(event, s3_client, source_bucket, source_prefix)

    raw_pid = str(params.get("patientId") or "").strip()
    rec_prefix = f"{source_prefix}records/"
    if raw_pid:
        rec_prefix = f"{rec_prefix}{_sanitize_id(raw_pid)}/"

    objs = _list_bucket_objects(s3_client, source_bucket, rec_prefix)
    keys = [item["key"] for item in objs.values()]
    meta_map = _fetch_head_batch(s3_client, source_bucket, keys)

    records: list[dict[str, Any]] = []
    for item in objs.values():
        key = item["key"]
        meta = meta_map.get(key, {})
        records.append(
            _build_record_item(
                s3_client=s3_client,
                bucket=source_bucket,
                key=key,
                source_prefix=source_prefix,
                meta=meta,
                size_bytes=item["sizeBytes"],
                uploaded_at=item["lastModified"],
                expires_in=PRESIGNED_URL_TTL_LIST_SECONDS,
            )
        )

    records.sort(key=lambda r: r["uploadedAt"] or "", reverse=True)
    return _response(200, {"records": records, "count": len(records)})


def _handle_record_upload(
    event: dict[str, Any],
    s3_client: Any,
    source_bucket: str,
    source_prefix: str,
) -> dict[str, Any]:
    body = _parse_json_body(event)
    raw_pid = str(body.get("patientId") or "").strip()
    raw_name = str(body.get("fileName") or "").strip()
    raw_content = body.get("fileContent")
    department = _ascii_meta(body.get("department"), "General Medicine", 100)
    uploaded_by = _ascii_meta(body.get("uploadedBy"), "Attending Physician", 100)
    notes = _ascii_meta(body.get("notes"), "", 256)
    content_type = str(body.get("contentType") or "").strip()

    if not raw_pid:
        return _response(400, {"error": "patientId is required when uploading a medical record."})
    patient_id = _sanitize_id(raw_pid)

    if not _patient_exists(s3_client, source_bucket, source_prefix, patient_id):
        return _response(404, {"error": f"Patient '{patient_id}' was not found in Source S3."})

    if not raw_name:
        return _response(400, {"error": "File name is required."})

    ext = os.path.splitext(raw_name.lower())[1]
    if ext not in ALLOWED_EXTENSIONS:
        allowed_str = ", ".join(sorted(ALLOWED_EXTENSIONS))
        return _response(400, {"error": f"Invalid file type '{ext or 'none'}'. Allowed: {allowed_str}."})

    if not raw_content or not isinstance(raw_content, str):
        return _response(400, {"error": "Empty file cannot be uploaded."})

    b64_payload = (
        raw_content.split(",", 1)[1]
        if "," in raw_content and raw_content.startswith("data:")
        else raw_content
    ).strip()

    try:
        file_bytes = base64.b64decode(b64_payload, validate=True)
    except (binascii.Error, ValueError):
        return _response(400, {"error": "Invalid Base64 file payload."})

    file_size = len(file_bytes)
    if file_size == 0:
        return _response(400, {"error": "Empty file cannot be uploaded."})

    max_size = _get_max_file_size_bytes()
    if file_size > max_size:
        return _response(
            413,
            {
                "error": OVERSIZE_ERROR_MESSAGE,
                "maxSizeBytes": max_size,
                "receivedBytes": file_size,
            },
        )

    safe_name = _sanitize_filename(raw_name)
    relative_key = f"records/{patient_id}/{safe_name}"
    object_key = f"{source_prefix}{relative_key}"
    if not content_type:
        guessed, _ = mimetypes.guess_type(safe_name)
        content_type = guessed or "application/octet-stream"

    put_res = s3_client.put_object(
        Bucket=source_bucket,
        Key=object_key,
        Body=file_bytes,
        ContentType=content_type,
        Metadata={
            "patient-id": patient_id,
            "department": department,
            "uploaded-by": uploaded_by,
            "original-filename": _ascii_meta(raw_name, safe_name, 180),
            "notes": notes,
        },
    )

    now_iso = _utc_iso()
    version_id = put_res.get("VersionId")
    etag = str(put_res.get("ETag", "")).strip('"')
    resolved_ctype = _resolve_record_content_type(safe_name, content_type)
    view_url, download_url = _build_record_presigned_urls(
        s3_client,
        source_bucket,
        object_key,
        safe_name,
        resolved_ctype,
        expires_in=PRESIGNED_URL_TTL_LIST_SECONDS,
    )

    logger.info(
        json.dumps(
            {
                "event": "MEDICAL_RECORD_UPLOADED",
                "patientId": patient_id,
                "fileName": safe_name,
                "key": object_key,
                "sizeBytes": file_size,
                "versionId": version_id,
            }
        )
    )

    return _response(
        201,
        {
            "message": f"Medical record '{safe_name}' saved to Source S3 ({object_key}) and queued for backup.",
            "record": {
                "fileName": safe_name,
                "relativeKey": relative_key,
                "s3Key": object_key,
                "patientId": patient_id,
                "department": department,
                "uploadedBy": uploaded_by,
                "notes": notes,
                "fileType": ext.lstrip(".").upper(),
                "contentType": resolved_ctype,
                "sizeBytes": file_size,
                "uploadedAt": now_iso,
                "versionId": version_id,
                "etag": etag,
                "viewUrl": view_url,
                "downloadUrl": download_url,
            },
        },
    )


# ---------- Admin Backup, Versioning, Restore & Schedule Endpoints ----------

def _handle_backup_status(
    s3_client: Any,
    events_client: Any,
    source_bucket: str,
    backup_bucket: str,
    source_prefix: str,
    backup_prefix: str,
    metadata_prefix: str,
    sns_topic_arn: str,
) -> dict[str, Any]:
    source_objs = _list_bucket_objects(s3_client, source_bucket, source_prefix)
    backup_objs = _list_bucket_objects(s3_client, backup_bucket, backup_prefix)

    files: list[dict[str, Any]] = []
    synced_count = 0
    pending_count = 0
    total_source_bytes = 0

    for rel, src in source_objs.items():
        total_source_bytes += src["sizeBytes"]
        bkp = backup_objs.get(rel)

        is_backed_up = False
        if bkp is not None:
            if bkp["lastModifiedDt"] > src["lastModifiedDt"]:
                is_backed_up = True
            elif bkp["lastModifiedDt"] == src["lastModifiedDt"] and bkp["etag"] == src["etag"]:
                is_backed_up = True

        status = "Backed Up" if is_backed_up else "Pending"
        if is_backed_up:
            synced_count += 1
        else:
            pending_count += 1

        category, patient_id = _categorize_relative_key(rel)
        files.append(
            {
                "relativeKey": rel,
                "displayName": os.path.basename(rel),
                "category": category,
                "patientId": patient_id,
                "sourceKey": src["key"],
                "backupKey": bkp["key"] if bkp else f"{backup_prefix}{rel}",
                "sizeBytes": src["sizeBytes"],
                "lastModified": src["lastModified"],
                "lastBackedUpAt": bkp["lastModified"] if bkp else None,
                "backupStatus": status,
                "inSource": True,
                "inBackup": bkp is not None,
            }
        )

    files.sort(key=lambda item: item["lastModified"], reverse=True)

    retained_backups: list[dict[str, Any]] = []
    total_backup_bytes = sum(item["sizeBytes"] for item in backup_objs.values())
    for rel, bkp in backup_objs.items():
        if rel not in source_objs:
            category, patient_id = _categorize_relative_key(rel)
            retained_backups.append(
                {
                    "relativeKey": rel,
                    "displayName": os.path.basename(rel),
                    "category": category,
                    "patientId": patient_id,
                    "backupKey": bkp["key"],
                    "sizeBytes": bkp["sizeBytes"],
                    "lastBackedUpAt": bkp["lastModified"],
                    "backupStatus": "Retained in Backup",
                    "inSource": False,
                    "inBackup": True,
                }
            )

    retained_backups.sort(key=lambda item: item["lastBackedUpAt"], reverse=True)

    history = _read_json_from_s3(
        s3_client, backup_bucket, f"{metadata_prefix}backup-history.json", []
    )
    if not isinstance(history, list):
        history = []

    default_settings = {
        "frequency": "testing_5min",
        "scheduleExpression": SCHEDULE_DEFAULTS["testing_5min"]["expression"],
        "label": SCHEDULE_DEFAULTS["testing_5min"]["label"],
        "updatedAt": None,
    }
    settings = _read_json_from_s3(
        s3_client, backup_bucket, f"{metadata_prefix}settings.json", default_settings
    )
    if not isinstance(settings, dict):
        settings = default_settings

    rule_name = os.environ.get("EVENTBRIDGE_RULE_NAME", "").strip()
    rule_state = "Not Configured"
    live_schedule_expr = settings.get("scheduleExpression", default_settings["scheduleExpression"])

    if rule_name:
        try:
            rule_info = events_client.describe_rule(Name=rule_name)
            rule_state = rule_info.get("State", "ENABLED")
            live_schedule_expr = rule_info.get("ScheduleExpression") or live_schedule_expr
        except ClientError as exc:
            code = exc.response.get("Error", {}).get("Code", "")
            rule_state = "Rule Not Created" if code == "ResourceNotFoundException" else f"Unavailable ({code})"
        except Exception:
            rule_state = "Unavailable"

    last_success = next(
        (
            item
            for item in history
            if item.get("status") == "Success" and item.get("operation", "Backup") == "Backup"
        ),
        None,
    )
    last_success_ts = last_success.get("timestamp") if last_success else None
    next_backup_iso = _compute_next_backup_iso(live_schedule_expr, last_success_ts)

    region = os.environ.get("AWS_REGION") or boto3.session.Session().region_name or "eu-north-1"
    topic_name = sns_topic_arn.split(":")[-1] if sns_topic_arn else ""

    return _response(
        200,
        {
            "summary": {
                "totalFiles": len(files) + len(retained_backups),
                "totalStorageBytes": total_source_bytes + total_backup_bytes,
                "sourceStorageBytes": total_source_bytes,
                "backupStorageBytes": total_backup_bytes,
                "sourceCount": len(source_objs),
                "backupCount": len(backup_objs),
                "syncedCount": synced_count,
                "pendingCount": pending_count,
                "retainedCount": len(retained_backups),
                "lastSuccessfulBackup": last_success_ts,
                "nextScheduledBackup": next_backup_iso,
                "activeSchedule": settings.get("label") or live_schedule_expr,
                "scheduleExpression": live_schedule_expr,
            },
            "files": files,
            "retainedBackups": retained_backups,
            "history": history,
            "settings": {
                **default_settings,
                **settings,
                "scheduleExpression": live_schedule_expr,
                "eventBridgeRuleName": rule_name or None,
                "eventBridgeRuleState": rule_state,
            },
            "awsInfo": {
                "sourceBucket": source_bucket,
                "backupBucket": backup_bucket,
                "sourcePrefix": source_prefix,
                "backupPrefix": backup_prefix,
                "metadataPrefix": metadata_prefix,
                "region": region,
                "sourceVersioning": _get_bucket_versioning_status(s3_client, source_bucket),
                "backupVersioning": _get_bucket_versioning_status(s3_client, backup_bucket),
                "snsConfigured": bool(sns_topic_arn),
                "snsTopicName": topic_name or "Unconfigured",
                "maxFileSizeBytes": _get_max_file_size_bytes(),
                "eventBridgeRuleName": rule_name or None,
                "eventBridgeRuleState": rule_state,
            },
        },
    )


def _handle_versions(
    event: dict[str, Any],
    s3_client: Any,
    backup_bucket: str,
    source_prefix: str,
    backup_prefix: str,
) -> dict[str, Any]:
    params = event.get("queryStringParameters") or {}
    raw_key = str(params.get("key") or "").strip()
    if not raw_key:
        return _response(400, {"error": "Query parameter 'key' is required."})

    relative_key = _sanitize_relative_key(raw_key, source_prefix, backup_prefix)
    backup_key = f"{backup_prefix}{relative_key}"
    versions: list[dict[str, Any]] = []

    paginator = s3_client.get_paginator("list_object_versions")
    for page in paginator.paginate(Bucket=backup_bucket, Prefix=backup_key):
        for ver in page.get("Versions", []):
            if ver.get("Key") != backup_key:
                continue
            versions.append(
                {
                    "versionId": ver.get("VersionId"),
                    "lastModified": _utc_iso(ver["LastModified"]) if ver.get("LastModified") else None,
                    "sizeBytes": int(ver.get("Size", 0)),
                    "isLatest": bool(ver.get("IsLatest", False)),
                    "etag": str(ver.get("ETag", "")).strip('"'),
                }
            )

    versions.sort(key=lambda item: item.get("lastModified") or "", reverse=True)
    category, patient_id = _categorize_relative_key(relative_key)

    return _response(
        200,
        {
            "relativeKey": relative_key,
            "category": category,
            "patientId": patient_id,
            "backupKey": backup_key,
            "bucket": backup_bucket,
            "versionCount": len(versions),
            "versions": versions,
        },
    )


def _handle_restore(
    event: dict[str, Any],
    s3_client: Any,
    sns_client: Any,
    source_bucket: str,
    backup_bucket: str,
    source_prefix: str,
    backup_prefix: str,
    metadata_prefix: str,
    sns_topic_arn: str,
) -> dict[str, Any]:
    started = time.monotonic()
    body = _parse_json_body(event)
    raw_key = str(body.get("relativeKey") or body.get("fileName") or "").strip()
    version_id = str(body.get("versionId") or "").strip() or None

    if not raw_key:
        return _response(400, {"error": "Field 'relativeKey' is required for restore."})

    relative_key = _sanitize_relative_key(raw_key, source_prefix, backup_prefix)
    backup_key = f"{backup_prefix}{relative_key}"
    source_key = f"{source_prefix}{relative_key}"

    copy_source: dict[str, Any] = {"Bucket": backup_bucket, "Key": backup_key}
    if version_id and version_id.lower() != "latest":
        copy_source["VersionId"] = version_id

    try:
        head_kwargs: dict[str, Any] = {"Bucket": backup_bucket, "Key": backup_key}
        if "VersionId" in copy_source:
            head_kwargs["VersionId"] = copy_source["VersionId"]
        backup_head = s3_client.head_object(**head_kwargs)

        copy_res = s3_client.copy_object(
            Bucket=source_bucket,
            Key=source_key,
            CopySource=copy_source,
            MetadataDirective="COPY",
        )
    except ClientError as exc:
        code = exc.response.get("Error", {}).get("Code", "")
        if code in ("NoSuchKey", "NoSuchVersion", "404", "NotFound"):
            return _response(
                404,
                {
                    "error": (
                        f"Backup object '{backup_key}'"
                        + (f" (VersionId: {version_id})" if version_id else "")
                        + " was not found."
                    )
                },
            )
        raise

    restored_size = int(backup_head.get("ContentLength", 0))
    resolved_backup_version = copy_source.get("VersionId") or backup_head.get("VersionId") or "latest"
    new_source_version = copy_res.get("VersionId")
    copy_result = copy_res.get("CopyObjectResult") or {}
    etag = str(copy_result.get("ETag", "")).strip('"')
    restored_at = _utc_iso()
    duration_ms = int((time.monotonic() - started) * 1000)
    category, _ = _categorize_relative_key(relative_key)

    sns_body = "\n".join(
        [
            "MediVault Disaster Recovery — Data Restored",
            "===========================================",
            f"Asset Category      : {category}",
            f"Relative Key        : {relative_key}",
            f"Restored From       : s3://{backup_bucket}/{backup_key}",
            f"Backup Version ID   : {resolved_backup_version}",
            f"Restored To         : s3://{source_bucket}/{source_key}",
            f"New Source Version  : {new_source_version or 'N/A'}",
            f"Size                : {restored_size} bytes",
            f"Timestamp           : {restored_at}",
        ]
    )
    sns_message_id, sns_warning = _publish_sns(
        sns_client=sns_client,
        topic_arn=sns_topic_arn,
        subject="MediVault Data Restored",
        message=sns_body,
    )

    restore_entry = {
        "id": f"restore-{_utc_now().strftime('%Y%m%dT%H%M%SZ')}-{uuid.uuid4().hex[:6]}",
        "timestamp": restored_at,
        "operation": "Restored",
        "triggerType": "Manual Restore",
        "status": "Restored",
        "filesCopied": 1,
        "totalBytes": restored_size,
        "durationMs": duration_ms,
        "copiedFiles": [
            {
                "relativeKey": relative_key,
                "category": category,
                "sizeBytes": restored_size,
                "versionId": resolved_backup_version,
                "restoredToVersionId": new_source_version,
            }
        ],
        "snsMessageId": sns_message_id,
        "error": None,
        "details": f"Restored [{category}] {relative_key} (Version: {resolved_backup_version}) to input/",
    }
    _append_history(
        s3_client, backup_bucket, f"{metadata_prefix}backup-history.json", restore_entry
    )

    payload: dict[str, Any] = {
        "message": f"Restored '{relative_key}' back into Source S3 ({source_key}).",
        "relativeKey": relative_key,
        "category": category,
        "sourceKey": source_key,
        "backupKey": backup_key,
        "restoredFromVersionId": resolved_backup_version,
        "newSourceVersionId": new_source_version,
        "sizeBytes": restored_size,
        "etag": etag,
        "timestamp": restored_at,
        "snsMessageId": sns_message_id,
    }
    if sns_warning:
        payload["snsWarning"] = sns_warning

    return _response(200, payload)


def _handle_schedule(
    event: dict[str, Any],
    s3_client: Any,
    events_client: Any,
    backup_bucket: str,
    metadata_prefix: str,
) -> dict[str, Any]:
    body = _parse_json_body(event)
    frequency = str(body.get("frequency") or "").strip().lower()
    if frequency not in SCHEDULE_DEFAULTS:
        return _response(
            400,
            {"error": "Invalid frequency. Allowed values: 'testing_5min', 'daily', 'weekly'."},
        )

    schedule_expr = SCHEDULE_DEFAULTS[frequency]["expression"]
    label = SCHEDULE_DEFAULTS[frequency]["label"]

    settings_payload = {
        "frequency": frequency,
        "scheduleExpression": schedule_expr,
        "label": label,
        "updatedAt": _utc_iso(),
    }

    s3_client.put_object(
        Bucket=backup_bucket,
        Key=f"{metadata_prefix}settings.json",
        Body=json.dumps(settings_payload, indent=2).encode("utf-8"),
        ContentType="application/json",
    )

    rule_name = os.environ.get("EVENTBRIDGE_RULE_NAME", "").strip()
    eventbridge_updated = False
    warning: str | None = None

    if rule_name:
        try:
            events_client.put_rule(
                Name=rule_name,
                ScheduleExpression=schedule_expr,
                State="ENABLED",
                Description="MediVault automated hospital backup schedule",
            )
            eventbridge_updated = True
        except ClientError as exc:
            code = exc.response.get("Error", {}).get("Code", "")
            warning = (
                f"Settings saved to Backup S3, but EventBridge rule '{rule_name}' "
                f"could not be updated ({code})."
            )
            logger.warning(warning)
    else:
        warning = (
            "Settings saved to Backup S3 (metadata/settings.json). "
            "Set EVENTBRIDGE_RULE_NAME in Lambda environment variables to sync EventBridge."
        )

    payload: dict[str, Any] = {
        "message": (
            f"Backup schedule updated to '{label}' ({schedule_expr})."
            if eventbridge_updated
            else f"Schedule '{label}' saved to Backup S3."
        ),
        "settings": settings_payload,
        "eventBridgeRuleName": rule_name or None,
        "eventBridgeUpdated": eventbridge_updated,
    }
    if warning:
        payload["warning"] = warning

    return _response(200, payload)


# ---------- Main Router ----------

def lambda_handler(event: dict[str, Any], context: Any) -> dict[str, Any]:
    """Main AWS Lambda entrypoint for MediVault Internal Hospital & Backup API."""
    method, path = _extract_method_and_path(event)

    if method == "OPTIONS":
        return _response(200, {"ok": True})

    source_bucket = os.environ.get("SOURCE_BUCKET", "medivault-source-148").strip()
    backup_bucket = os.environ.get("BACKUP_BUCKET", "medivault-backup").strip()
    sns_topic_arn = os.environ.get(
        "SNS_TOPIC_ARN", "arn:aws:sns:eu-north-1:337664200394:BackupAlerts"
    ).strip()
    source_prefix = _normalize_prefix(os.environ.get("SOURCE_PREFIX"), "input/")
    backup_prefix = _normalize_prefix(os.environ.get("BACKUP_PREFIX"), "output/")
    metadata_prefix = _normalize_prefix(os.environ.get("METADATA_PREFIX"), "metadata/")

    if path == "/health" and method == "GET":
        pool_id = os.environ.get("COGNITO_USER_POOL_ID", "").strip()
        client_id = os.environ.get("COGNITO_CLIENT_ID", "").strip()
        return _response(
            200,
            {
                "status": "ok",
                "service": "MediVaultApiFunction",
                "configured": bool(source_bucket and backup_bucket),
                "authConfigured": _is_real_config_value(pool_id) and _is_real_config_value(client_id),
                "timestamp": _utc_iso(),
            },
        )

    claims, auth_error = _authenticate_jwt_claims(event)
    if auth_error:
        return auth_error

    if not source_bucket or not backup_bucket:
        return _response(
            500,
            {
                "error": (
                    "MediVaultApiFunction is missing required environment variables "
                    "(SOURCE_BUCKET and BACKUP_BUCKET)."
                )
            },
        )

    groups = _parse_cognito_groups(claims.get("cognito:groups"))
    user_role = _resolve_primary_role(groups)
    aws_region = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "eu-north-1"
    s3_client = boto3.client(
        "s3",
        region_name=aws_region,
        config=Config(signature_version="s3v4", s3={"addressing_style": "virtual"}),
    )
    sns_client = boto3.client("sns")
    events_client = boto3.client("events")

    try:
        # Patients
        if path == "/patients" and method == "GET":
            denied = _require_permission(groups, "patients:view")
            if denied:
                return denied
            return _handle_list_patients(s3_client, source_bucket, source_prefix)

        if path == "/patients" and method == "POST":
            denied = _require_permission(groups, "patients:create")
            if denied:
                return denied
            return _handle_create_patient(event, s3_client, source_bucket, source_prefix, user_role)

        patient_match = re.match(r"^/patients/([^/]+)$", path)
        if patient_match:
            pid = patient_match.group(1)
            if method == "PUT":
                denied = _require_permission(groups, "patients:manage")
                if denied:
                    return denied
                return _handle_update_patient(event, pid, s3_client, source_bucket, source_prefix, user_role)
            if method == "DELETE":
                denied = _require_permission(groups, "patients:manage")
                if denied:
                    return denied
                return _handle_delete_patient(pid, s3_client, source_bucket, source_prefix)

        # Prescriptions
        if path == "/prescriptions" and method == "GET":
            denied = _require_permission(groups, "prescriptions:view")
            if denied:
                return denied
            return _handle_list_prescriptions(event, s3_client, source_bucket, source_prefix)

        if path == "/prescriptions" and method == "POST":
            denied = _require_permission(groups, "prescriptions:write")
            if denied:
                return denied
            return _handle_create_prescription(event, s3_client, source_bucket, source_prefix, user_role)

        rx_match = re.match(r"^/prescriptions/([^/]+)$", path)
        if rx_match and method == "PUT":
            denied = _require_permission(groups, "prescriptions:write")
            if denied:
                return denied
            return _handle_update_prescription(
                event, rx_match.group(1), s3_client, source_bucket, source_prefix, user_role
            )

        # Medical Records
        if path in ("/records", "/records/upload") and method == "GET":
            denied = _require_permission(groups, "records:view")
            if denied:
                return denied
            return _handle_list_records(event, s3_client, source_bucket, source_prefix)

        if path == "/records/url" and method == "GET":
            denied = _require_permission(groups, "records:view")
            if denied:
                return denied
            return _handle_get_record_url(event, s3_client, source_bucket, source_prefix)

        if path == "/records/upload" and method == "POST":
            denied = _require_permission(groups, "records:upload")
            if denied:
                return denied
            return _handle_record_upload(event, s3_client, source_bucket, source_prefix)

        # Admin Backup, Versioning, Restore & Schedule
        if path == "/backup/status" and method == "GET":
            denied = _require_permission(groups, "backup:view")
            if denied:
                return denied
            return _handle_backup_status(
                s3_client=s3_client,
                events_client=events_client,
                source_bucket=source_bucket,
                backup_bucket=backup_bucket,
                source_prefix=source_prefix,
                backup_prefix=backup_prefix,
                metadata_prefix=metadata_prefix,
                sns_topic_arn=sns_topic_arn,
            )

        if path == "/versions" and method == "GET":
            denied = _require_permission(groups, "backup:manage")
            if denied:
                return denied
            return _handle_versions(event, s3_client, backup_bucket, source_prefix, backup_prefix)

        if path == "/restore" and method == "POST":
            denied = _require_permission(groups, "backup:manage")
            if denied:
                return denied
            return _handle_restore(
                event=event,
                s3_client=s3_client,
                sns_client=sns_client,
                source_bucket=source_bucket,
                backup_bucket=backup_bucket,
                source_prefix=source_prefix,
                backup_prefix=backup_prefix,
                metadata_prefix=metadata_prefix,
                sns_topic_arn=sns_topic_arn,
            )

        if path == "/schedule" and method == "POST":
            denied = _require_permission(groups, "backup:manage")
            if denied:
                return denied
            return _handle_schedule(
                event=event,
                s3_client=s3_client,
                events_client=events_client,
                backup_bucket=backup_bucket,
                metadata_prefix=metadata_prefix,
            )

        return _response(404, {"error": f"Route '{method} {path}' not found."})

    except (ValueError, json.JSONDecodeError) as exc:
        return _response(400, {"error": str(exc)})
    except ClientError as exc:
        logger.error("AWS ClientError on %s %s: %s", method, path, exc)
        msg = exc.response.get("Error", {}).get("Message", str(exc))
        return _response(500, {"error": f"AWS service error: {msg}"})
    except Exception as exc:
        logger.exception("Unhandled error on %s %s", method, path)
        return _response(500, {"error": f"Internal server error: {exc}"})
