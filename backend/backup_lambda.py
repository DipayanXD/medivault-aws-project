"""MediVault AutomatedBackupFunction (AWS Lambda, Python 3.12).

Replicates ALL hospital data under Source S3 (`input/` — patients/, prescriptions/,
and records/) into the isolated, versioned Backup S3 bucket (`output/`), maintains
the latest 50 runs in `metadata/backup-history.json`, and sends Amazon SNS reports.

Supports both:
  1. Amazon EventBridge scheduled invocations (`Scheduled`, no HTTP JWT required)
  2. Amazon API Gateway `POST /backup` (`Manual`, strictly requiring a verified
     Cognito JWT with the `Administrator` group in `cognito:groups`)
"""

from __future__ import annotations

import json
import logging
import os
import re
import time
import traceback
import uuid
from datetime import datetime, timezone
from typing import Any

import boto3
from botocore.exceptions import ClientError

logger = logging.getLogger("AutomatedBackupFunction")
logger.setLevel(logging.INFO)

MAX_HISTORY_ENTRIES = 50
ADMIN_FORBIDDEN_MSG = "Access denied: Administrator authorization is required for this operation."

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


def _http_response(status_code: int, payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "statusCode": status_code,
        "headers": _cors_headers(),
        "body": json.dumps(payload, default=str),
    }


def _extract_http_method(event: dict[str, Any]) -> str | None:
    if not isinstance(event, dict):
        return None
    req_ctx = event.get("requestContext") or {}
    http_ctx = req_ctx.get("http") or {}
    if isinstance(http_ctx, dict) and http_ctx.get("method"):
        return str(http_ctx["method"]).upper()
    if isinstance(req_ctx, dict) and req_ctx.get("httpMethod"):
        return str(req_ctx["httpMethod"]).upper()
    if event.get("httpMethod"):
        return str(event["httpMethod"]).upper()
    return None


def _is_http_event(event: dict[str, Any]) -> bool:
    if not isinstance(event, dict):
        return False
    # EventBridge scheduled invocations are direct non-HTTP triggers.
    if event.get("source") == "aws.events" or event.get("detail-type") == "Scheduled Event":
        return False
    if _extract_http_method(event) is not None:
        return True
    req_ctx = event.get("requestContext")
    if isinstance(req_ctx, dict) and ("http" in req_ctx or "routeKey" in req_ctx):
        return True
    return any(key in event for key in ("rawPath", "routeKey", "headers"))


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
        return None, _http_response(401, {"error": "Unauthorized: missing JWT authentication claims."})

    sub = str(claims.get("sub") or "").strip()
    username = str(claims.get("username") or claims.get("cognito:username") or "").strip()
    if not sub and not username:
        return None, _http_response(401, {"error": "Unauthorized: invalid JWT claims (missing subject)."})

    token_use = claims.get("token_use")
    if token_use is not None and str(token_use).strip() != "access":
        return None, _http_response(401, {"error": "Unauthorized: Cognito access token is required."})

    exp = claims.get("exp")
    if exp is not None:
        try:
            if float(exp) <= time.time():
                return None, _http_response(401, {"error": "Unauthorized: JWT token has expired."})
        except (TypeError, ValueError):
            return None, _http_response(401, {"error": "Unauthorized: invalid JWT expiration claim."})

    pool_id = os.environ.get("COGNITO_USER_POOL_ID", "").strip()
    if _is_real_config_value(pool_id) and "iss" in claims:
        region = os.environ.get("COGNITO_REGION", "").strip() or (
            pool_id.split("_", 1)[0] if "_" in pool_id else (os.environ.get("AWS_REGION") or "eu-north-1")
        )
        expected_iss = f"https://cognito-idp.{region}.amazonaws.com/{pool_id}"
        if str(claims.get("iss") or "").strip() != expected_iss:
            return None, _http_response(401, {"error": "Unauthorized: invalid token issuer."})

    client_id = os.environ.get("COGNITO_CLIENT_ID", "").strip()
    if _is_real_config_value(client_id):
        token_client = claims.get("client_id") if "client_id" in claims else claims.get("aud")
        if token_client is not None and str(token_client).strip() != client_id:
            return None, _http_response(401, {"error": "Unauthorized: invalid token audience."})

    return claims, None


def _parse_cognito_groups(raw_groups: Any) -> list[str]:
    if raw_groups is None:
        return []
    if isinstance(raw_groups, (list, tuple, set)):
        return [str(item).strip() for item in raw_groups if str(item).strip()]
    text = str(raw_groups).strip()
    if not text or text == "[]":
        return []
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


def _require_permission(groups: list[str], permission: str) -> dict[str, Any] | None:
    if not groups:
        return _http_response(
            403,
            {"error": "Access denied: no Cognito group assigned. Contact an Administrator."},
        )
    allowed_perms: set[str] = set()
    for group in groups:
        allowed_perms.update(ROLE_PERMISSIONS.get(group, set()))
    if not allowed_perms:
        return _http_response(403, {"error": f"Access denied: unrecognized group(s) {groups}."})
    if permission not in allowed_perms:
        return _http_response(403, {"error": ADMIN_FORBIDDEN_MSG})
    return None


def _detect_trigger_type(event: dict[str, Any], is_http: bool) -> str:
    if is_http:
        return "Manual"
    if isinstance(event, dict) and event.get("triggerType") in ("Manual", "Scheduled"):
        return str(event["triggerType"])
    return "Scheduled"


def _categorize_key(relative_key: str) -> str:
    if relative_key.startswith("patients/"):
        return "Patient Profile"
    if relative_key.startswith("prescriptions/"):
        return "Prescription"
    if relative_key.startswith("records/"):
        return "Medical Record"
    return "Hospital File"


def _load_history(s3_client: Any, bucket: str, history_key: str) -> list[dict[str, Any]]:
    try:
        obj = s3_client.get_object(Bucket=bucket, Key=history_key)
        raw = obj["Body"].read().decode("utf-8")
        data = json.loads(raw)
        if isinstance(data, list):
            return data
    except ClientError as exc:
        code = exc.response.get("Error", {}).get("Code", "")
        if code in ("NoSuchKey", "404", "NotFound"):
            return []
        logger.warning("Unable to read existing backup history: %s", exc)
    except Exception as exc:
        logger.warning("Corrupt backup history JSON ignored: %s", exc)
    return []


def _append_history(
    s3_client: Any,
    bucket: str,
    history_key: str,
    entry: dict[str, Any],
) -> None:
    history = _load_history(s3_client, bucket, history_key)
    updated = ([entry] + history)[:MAX_HISTORY_ENTRIES]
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
        logger.info("SNS_TOPIC_ARN not set; skipping SNS notification.")
        return None, "SNS_TOPIC_ARN is not configured."
    try:
        response = sns_client.publish(
            TopicArn=topic_arn,
            Subject=subject[:100],
            Message=message,
        )
        return response.get("MessageId"), None
    except Exception as exc:
        logger.error("Failed to publish SNS notification: %s", exc)
        return None, str(exc)


def _format_bytes(num_bytes: int) -> str:
    if num_bytes < 1024:
        return f"{num_bytes} B"
    if num_bytes < 1024 * 1024:
        return f"{num_bytes / 1024:.2f} KB"
    return f"{num_bytes / (1024 * 1024):.2f} MB"


def _build_success_message(
    timestamp_iso: str,
    trigger_type: str,
    source_bucket: str,
    source_prefix: str,
    backup_bucket: str,
    backup_prefix: str,
    copied_files: list[dict[str, Any]],
    total_bytes: int,
    duration_ms: int,
) -> str:
    lines = [
        "MediVault — Internal Hospital Data Backup & Recovery System",
        "===========================================================",
        "Status        : Success",
        f"Timestamp     : {timestamp_iso}",
        f"Trigger Type  : {trigger_type}",
        f"Source        : s3://{source_bucket}/{source_prefix}",
        f"Backup Bucket : s3://{backup_bucket}/{backup_prefix}",
        f"Files Copied  : {len(copied_files)}",
        f"Total Size    : {_format_bytes(total_bytes)} ({total_bytes} bytes)",
        f"Duration      : {duration_ms} ms",
        "",
        "Replicated Hospital Objects:",
    ]
    if copied_files:
        for idx, item in enumerate(copied_files, start=1):
            ver = item.get("versionId") or "N/A"
            lines.append(
                f"  {idx}. [{item['category']}] {item['relativeKey']} "
                f"({_format_bytes(item['sizeBytes'])}, VersionId: {ver})"
            )
    else:
        lines.append("  (No objects currently stored under input/.)")
    lines.append("")
    lines.append("All replicated data remains versioned and protected in Backup S3.")
    return "\n".join(lines)


def _build_failure_message(
    timestamp_iso: str,
    trigger_type: str,
    source_bucket: str,
    backup_bucket: str,
    error_message: str,
) -> str:
    return "\n".join(
        [
            "MediVault — Internal Hospital Data Backup & Recovery System",
            "===========================================================",
            "Status        : FAILED",
            f"Timestamp     : {timestamp_iso}",
            f"Trigger Type  : {trigger_type}",
            f"Source Bucket : {source_bucket or 'Unconfigured'}",
            f"Backup Bucket : {backup_bucket or 'Unconfigured'}",
            f"Error         : {error_message}",
            "",
            "Please inspect CloudWatch Logs for /aws/lambda/AutomatedBackupFunction.",
        ]
    )


def lambda_handler(event: dict[str, Any], context: Any) -> dict[str, Any]:
    """AWS Lambda entrypoint for EventBridge schedules and API Gateway POST /backup."""
    http_method = _extract_http_method(event)
    is_http = _is_http_event(event)

    if is_http and http_method == "OPTIONS":
        return _http_response(200, {"ok": True})

    if is_http:
        claims, auth_error = _authenticate_jwt_claims(event)
        if auth_error:
            return auth_error
        groups = _parse_cognito_groups(claims.get("cognito:groups"))
        denied = _require_permission(groups, "backup:manage")
        if denied:
            return denied
        if http_method != "POST":
            return _http_response(405, {"error": f"Method {http_method or 'UNKNOWN'} not allowed on /backup."})

    started_monotonic = time.monotonic()
    run_timestamp = _utc_iso()
    trigger_type = _detect_trigger_type(event, is_http)
    run_id = f"run-{_utc_now().strftime('%Y%m%dT%H%M%SZ')}-{uuid.uuid4().hex[:6]}"

    source_bucket = os.environ.get("SOURCE_BUCKET", "medivault-source-148").strip()
    backup_bucket = os.environ.get("BACKUP_BUCKET", "medivault-backup").strip()
    sns_topic_arn = os.environ.get(
        "SNS_TOPIC_ARN", "arn:aws:sns:eu-north-1:337664200394:BackupAlerts"
    ).strip()
    source_prefix = _normalize_prefix(os.environ.get("SOURCE_PREFIX"), "input/")
    backup_prefix = _normalize_prefix(os.environ.get("BACKUP_PREFIX"), "output/")
    metadata_prefix = _normalize_prefix(os.environ.get("METADATA_PREFIX"), "metadata/")
    history_key = f"{metadata_prefix}backup-history.json"

    s3_client = boto3.client("s3")
    sns_client = boto3.client("sns")

    try:
        if not source_bucket or not backup_bucket:
            raise ValueError(
                "Missing required environment variables: SOURCE_BUCKET and BACKUP_BUCKET must be set."
            )

        paginator = s3_client.get_paginator("list_objects_v2")
        copied_files: list[dict[str, Any]] = []
        total_bytes_copied = 0

        for page in paginator.paginate(Bucket=source_bucket, Prefix=source_prefix):
            for obj in page.get("Contents", []):
                source_key = obj["Key"]
                if source_key == source_prefix or source_key.endswith("/"):
                    continue

                relative_key = source_key[len(source_prefix):].lstrip("/")
                if not relative_key:
                    continue

                dest_key = f"{backup_prefix}{relative_key}"
                copy_res = s3_client.copy_object(
                    Bucket=backup_bucket,
                    Key=dest_key,
                    CopySource={"Bucket": source_bucket, "Key": source_key},
                    MetadataDirective="COPY",
                )

                size_bytes = int(obj.get("Size", 0))
                total_bytes_copied += size_bytes
                copy_result = copy_res.get("CopyObjectResult") or {}
                last_mod = obj.get("LastModified")

                copied_files.append(
                    {
                        "relativeKey": relative_key,
                        "category": _categorize_key(relative_key),
                        "sourceKey": source_key,
                        "backupKey": dest_key,
                        "sizeBytes": size_bytes,
                        "versionId": copy_res.get("VersionId"),
                        "etag": str(copy_result.get("ETag", "")).strip('"'),
                        "lastModified": _utc_iso(last_mod) if last_mod else run_timestamp,
                    }
                )

        duration_ms = int((time.monotonic() - started_monotonic) * 1000)
        completed_timestamp = _utc_iso()

        sns_message = _build_success_message(
            timestamp_iso=completed_timestamp,
            trigger_type=trigger_type,
            source_bucket=source_bucket,
            source_prefix=source_prefix,
            backup_bucket=backup_bucket,
            backup_prefix=backup_prefix,
            copied_files=copied_files,
            total_bytes=total_bytes_copied,
            duration_ms=duration_ms,
        )
        sns_message_id, sns_warning = _publish_sns(
            sns_client=sns_client,
            topic_arn=sns_topic_arn,
            subject="MediVault Backup Report: Success",
            message=sns_message,
        )

        history_entry: dict[str, Any] = {
            "id": run_id,
            "timestamp": completed_timestamp,
            "operation": "Backup",
            "triggerType": trigger_type,
            "status": "Success",
            "filesCopied": len(copied_files),
            "totalBytes": total_bytes_copied,
            "durationMs": duration_ms,
            "copiedFiles": [
                {
                    "relativeKey": item["relativeKey"],
                    "category": item["category"],
                    "sizeBytes": item["sizeBytes"],
                    "versionId": item.get("versionId"),
                }
                for item in copied_files
            ],
            "snsMessageId": sns_message_id,
            "error": None,
            "details": (
                f"Backed up {len(copied_files)} object(s) from "
                f"s3://{source_bucket}/{source_prefix} to s3://{backup_bucket}/{backup_prefix}"
            ),
        }
        _append_history(s3_client, backup_bucket, history_key, history_entry)

        result_payload: dict[str, Any] = {
            "status": "Success",
            "runId": run_id,
            "triggerType": trigger_type,
            "timestamp": completed_timestamp,
            "sourceBucket": source_bucket,
            "backupBucket": backup_bucket,
            "sourcePrefix": source_prefix,
            "backupPrefix": backup_prefix,
            "filesCopied": len(copied_files),
            "totalBytesCopied": total_bytes_copied,
            "durationMs": duration_ms,
            "copiedFiles": copied_files,
            "snsMessageId": sns_message_id,
        }
        if sns_warning:
            result_payload["snsWarning"] = sns_warning

        logger.info(
            json.dumps(
                {
                    "event": "BACKUP_COMPLETED",
                    "runId": run_id,
                    "triggerType": trigger_type,
                    "filesCopied": len(copied_files),
                    "totalBytesCopied": total_bytes_copied,
                    "durationMs": duration_ms,
                    "snsMessageId": sns_message_id,
                }
            )
        )

        if is_http:
            return _http_response(200, result_payload)
        return result_payload

    except Exception as exc:
        duration_ms = int((time.monotonic() - started_monotonic) * 1000)
        failed_timestamp = _utc_iso()
        error_text = str(exc)

        logger.error(
            json.dumps(
                {
                    "event": "BACKUP_FAILED",
                    "runId": run_id,
                    "triggerType": trigger_type,
                    "error": error_text,
                    "traceback": traceback.format_exc(),
                }
            )
        )

        sns_message = _build_failure_message(
            timestamp_iso=failed_timestamp,
            trigger_type=trigger_type,
            source_bucket=source_bucket,
            backup_bucket=backup_bucket,
            error_message=error_text,
        )
        sns_message_id, _ = _publish_sns(
            sns_client=sns_client,
            topic_arn=sns_topic_arn,
            subject="MediVault Backup Report: FAILED",
            message=sns_message,
        )

        if backup_bucket:
            try:
                failed_entry = {
                    "id": run_id,
                    "timestamp": failed_timestamp,
                    "operation": "Backup",
                    "triggerType": trigger_type,
                    "status": "Failed",
                    "filesCopied": 0,
                    "totalBytes": 0,
                    "durationMs": duration_ms,
                    "copiedFiles": [],
                    "snsMessageId": sns_message_id,
                    "error": error_text,
                    "details": f"Backup failed: {error_text}",
                }
                _append_history(s3_client, backup_bucket, history_key, failed_entry)
            except Exception as hist_exc:
                logger.warning("Failed to persist failure record to history: %s", hist_exc)

        if is_http:
            return _http_response(
                500,
                {
                    "status": "Failed",
                    "runId": run_id,
                    "triggerType": trigger_type,
                    "timestamp": failed_timestamp,
                    "error": error_text,
                    "snsMessageId": sns_message_id,
                },
            )
        raise
