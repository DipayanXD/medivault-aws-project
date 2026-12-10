"""MediVaultApiFunction (AWS Lambda, Python 3.12).

REST API handler behind Amazon API Gateway (HTTP API) for MediVault:
  - POST /upload    : Validates extension and <= 2 MB cap, stores in Source S3, sends SNS alert.
  - GET  /files     : Aggregates live Source & Backup S3 status, retained backups, history, and settings.
  - GET  /versions  : Lists real Amazon S3 Version IDs for a backed-up document.
  - POST /restore   : Restores a chosen S3 version from Backup S3 back into Source S3 + SNS alert.
  - POST /schedule  : Saves backup schedule to S3 metadata and updates Amazon EventBridge rule.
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

import boto3
from botocore.exceptions import ClientError

logger = logging.getLogger("MediVaultApiFunction")
logger.setLevel(logging.INFO)

ALLOWED_EXTENSIONS = {".pdf", ".png", ".jpg", ".jpeg", ".txt", ".docx", ".xlsx", ".csv"}
DEFAULT_MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024  # 2,097,152 bytes (strictly 2 MB)
MAX_HISTORY_ENTRIES = 50
MAX_HEAD_OBJECT_CALLS = 100

OVERSIZE_ERROR_MESSAGE = (
    "The file size is too large; it cannot be uploaded. "
    "Please reduce your file size to under 2 MB."
)

SCHEDULE_DEFAULTS = {
    "testing_5min": {
        "expression": "rate(5 minutes)",
        "label": "Every 5 Minutes (Testing)",
        "intervalSeconds": 300,
    },
    "daily": {
        "expression": "rate(1 day)",
        "label": "Daily",
        "intervalSeconds": 86400,
    },
    "weekly": {
        "expression": "rate(7 days)",
        "label": "Weekly",
        "intervalSeconds": 604800,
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
        "Access-Control-Allow-Headers": "Content-Type,Authorization,X-Requested-With",
        "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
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

    method = str(
        http_ctx.get("method") or event.get("httpMethod") or "GET"
    ).upper()
    raw_path = str(
        http_ctx.get("path") or event.get("rawPath") or event.get("path") or "/"
    )

    stage = req_ctx.get("stage")
    if stage and stage != "$default" and raw_path.startswith(f"/{stage}"):
        raw_path = raw_path[len(stage) + 1:] or "/"

    normalized = "/" + raw_path.strip("/") if raw_path.strip("/") else "/"
    return method, normalized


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


def _sanitize_filename(raw_name: str) -> str:
    base = os.path.basename(raw_name.replace("\\", "/")).strip()
    stem, ext = os.path.splitext(base)
    clean_stem = re.sub(r"[^A-Za-z0-9._-]+", "_", stem).strip("._-")
    if not clean_stem:
        clean_stem = f"document_{uuid.uuid4().hex[:6]}"
    return f"{clean_stem}{ext.lower()}"


def _sanitize_relative_key(raw_key: str, source_prefix: str, backup_prefix: str) -> str:
    cleaned = raw_key.replace("\\", "/").strip().lstrip("/")
    for prefix in (source_prefix, backup_prefix):
        if prefix and cleaned.startswith(prefix):
            cleaned = cleaned[len(prefix):]
    cleaned = cleaned.lstrip("/")
    if not cleaned or ".." in cleaned.split("/"):
        raise ValueError("Invalid file key specified.")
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


def _read_json_from_s3(s3_client: Any, bucket: str, key: str, default: Any) -> Any:
    try:
        obj = s3_client.get_object(Bucket=bucket, Key=key)
        return json.loads(obj["Body"].read().decode("utf-8"))
    except ClientError as exc:
        code = exc.response.get("Error", {}).get("Code", "")
        if code in ("NoSuchKey", "404", "NotFound"):
            return default
        logger.warning("S3 read error for %s: %s", key, exc)
        return default
    except Exception as exc:
        logger.warning("Malformed JSON at %s: %s", key, exc)
        return default


def _append_history(
    s3_client: Any,
    bucket: str,
    history_key: str,
    entry: dict[str, Any],
) -> None:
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
        logger.info("SNS_TOPIC_ARN not configured; skipping SNS publish for '%s'.", subject)
        return None, "SNS_TOPIC_ARN not configured."
    try:
        res = sns_client.publish(
            TopicArn=topic_arn,
            Subject=subject[:100],
            Message=message,
        )
        return res.get("MessageId"), None
    except Exception as exc:
        logger.error("SNS publish error: %s", exc)
        return None, str(exc)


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
                "relativeName": rel,
                "sizeBytes": int(item.get("Size", 0)),
                "etag": str(item.get("ETag", "")).strip('"'),
                "lastModifiedDt": item["LastModified"].astimezone(timezone.utc),
                "lastModified": _utc_iso(item["LastModified"]),
            }
    return objects


def _fetch_head_metadata(
    s3_client: Any,
    bucket: str,
    key: str,
) -> dict[str, Any]:
    try:
        head = s3_client.head_object(Bucket=bucket, Key=key)
        meta = head.get("Metadata") or {}
        return {
            "department": meta.get("department", "General"),
            "uploadedBy": meta.get("uploaded-by", "Hospital Administrator"),
            "originalFilename": meta.get("original-filename", ""),
            "notes": meta.get("notes", ""),
            "contentType": head.get("ContentType", "application/octet-stream"),
            "versionId": head.get("VersionId"),
        }
    except Exception as exc:
        logger.debug("head_object failed for %s/%s: %s", bucket, key, exc)
        return {}


def _fetch_metadata_batch(
    s3_client: Any,
    bucket: str,
    keys: list[str],
) -> dict[str, dict[str, Any]]:
    capped_keys = keys[:MAX_HEAD_OBJECT_CALLS]
    if not capped_keys:
        return {}
    results: dict[str, dict[str, Any]] = {}
    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = {key: pool.submit(_fetch_head_metadata, s3_client, bucket, key) for key in capped_keys}
        for key, fut in futures.items():
            results[key] = fut.result()
    return results


def _get_bucket_versioning_status(s3_client: Any, bucket: str) -> str:
    try:
        res = s3_client.get_bucket_versioning(Bucket=bucket)
        return str(res.get("Status") or "Disabled")
    except Exception as exc:
        logger.warning("Unable to inspect versioning for %s: %s", bucket, exc)
        return "Unknown"


def _compute_next_backup_iso(
    schedule_expr: str,
    last_success_iso: str | None,
) -> str | None:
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

    cron_match = re.match(r"^cron\((\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\?\s+\*\)$", expr)
    if cron_match:
        minute = int(cron_match.group(1))
        hour = int(cron_match.group(2))
        candidate = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
        if candidate <= now:
            candidate += timedelta(days=1)
        return _utc_iso(candidate)

    weekly_cron_match = re.match(r"^cron\((\d{1,2})\s+(\d{1,2})\s+\?\s+\*\s+MON\s+\*\)$", expr)
    if weekly_cron_match:
        minute = int(weekly_cron_match.group(1))
        hour = int(weekly_cron_match.group(2))
        days_ahead = (0 - now.weekday()) % 7
        candidate = (now + timedelta(days=days_ahead)).replace(
            hour=hour, minute=minute, second=0, microsecond=0
        )
        if candidate <= now:
            candidate += timedelta(days=7)
        return _utc_iso(candidate)

    return None


def _handle_upload(
    event: dict[str, Any],
    s3_client: Any,
    sns_client: Any,
    source_bucket: str,
    source_prefix: str,
    sns_topic_arn: str,
) -> dict[str, Any]:
    body = _parse_json_body(event)
    raw_name = str(body.get("fileName") or "").strip()
    raw_content = body.get("fileContent")
    department = _ascii_meta(body.get("department"), "Administration", 100)
    uploaded_by = _ascii_meta(body.get("uploadedBy"), "Hospital Administrator", 100)
    notes = _ascii_meta(body.get("notes"), "", 256)
    content_type = str(body.get("contentType") or "").strip()

    if not raw_name:
        return _response(400, {"error": "File name is required."})

    ext = os.path.splitext(raw_name.lower())[1]
    if ext not in ALLOWED_EXTENSIONS:
        allowed_str = ", ".join(sorted(ALLOWED_EXTENSIONS))
        return _response(
            400,
            {"error": f"Invalid file type '{ext or 'none'}'. Allowed types: {allowed_str}."},
        )

    if not raw_content or not isinstance(raw_content, str):
        return _response(400, {"error": "Empty file cannot be uploaded."})

    b64_payload = raw_content.split(",", 1)[1] if "," in raw_content and raw_content.startswith("data:") else raw_content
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
    object_key = f"{source_prefix}{safe_name}"
    if not content_type:
        guessed, _ = mimetypes.guess_type(safe_name)
        content_type = guessed or "application/octet-stream"

    put_res = s3_client.put_object(
        Bucket=source_bucket,
        Key=object_key,
        Body=file_bytes,
        ContentType=content_type,
        Metadata={
            "department": department,
            "uploaded-by": uploaded_by,
            "original-filename": _ascii_meta(raw_name, safe_name, 180),
            "notes": notes,
        },
    )

    now_iso = _utc_iso()
    version_id = put_res.get("VersionId")
    etag = str(put_res.get("ETag", "")).strip('"')

    sns_body = "\n".join(
        [
            "MediVault Document Upload Confirmation",
            "======================================",
            f"Document       : {safe_name}",
            f"Department     : {department}",
            f"Uploaded By    : {uploaded_by}",
            f"File Size      : {file_size} bytes",
            f"Source Bucket  : {source_bucket}",
            f"S3 Key         : {object_key}",
            f"Version ID     : {version_id or 'N/A'}",
            f"Timestamp      : {now_iso}",
            "",
            "Status: Stored in Source S3 (input/) and queued for automated backup.",
        ]
    )
    sns_message_id, sns_warning = _publish_sns(
        sns_client=sns_client,
        topic_arn=sns_topic_arn,
        subject=f"MediVault Upload Received: {safe_name}",
        message=sns_body,
    )

    logger.info(
        json.dumps(
            {
                "event": "DOCUMENT_UPLOADED",
                "fileName": safe_name,
                "key": object_key,
                "sizeBytes": file_size,
                "department": department,
                "versionId": version_id,
                "snsMessageId": sns_message_id,
            }
        )
    )

    payload: dict[str, Any] = {
        "message": (
            f"Document '{safe_name}' stored in Source S3 ({source_prefix}) "
            "and queued for automated backup."
        ),
        "fileName": safe_name,
        "key": object_key,
        "bucket": source_bucket,
        "sizeBytes": file_size,
        "contentType": content_type,
        "department": department,
        "uploadedBy": uploaded_by,
        "notes": notes,
        "etag": etag,
        "versionId": version_id,
        "timestamp": now_iso,
        "backupStatus": "Pending",
        "snsMessageId": sns_message_id,
    }
    if sns_warning:
        payload["snsWarning"] = sns_warning

    return _response(201, payload)


def _handle_files(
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

    source_keys = [item["key"] for item in source_objs.values()]
    source_meta_map = _fetch_metadata_batch(s3_client, source_bucket, source_keys)

    retained_keys = [
        item["key"]
        for rel, item in backup_objs.items()
        if rel not in source_objs
    ]
    retained_meta_map = _fetch_metadata_batch(s3_client, backup_bucket, retained_keys)

    files: list[dict[str, Any]] = []
    synced_count = 0
    pending_count = 0
    total_source_bytes = 0

    for rel, src in source_objs.items():
        total_source_bytes += src["sizeBytes"]
        bkp = backup_objs.get(rel)
        meta = source_meta_map.get(src["key"], {})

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

        ext = os.path.splitext(rel)[1].lstrip(".").upper() or "FILE"
        files.append(
            {
                "fileName": rel,
                "sourceKey": src["key"],
                "backupKey": bkp["key"] if bkp else f"{backup_prefix}{rel}",
                "department": meta.get("department", "General"),
                "uploadedBy": meta.get("uploadedBy", "Hospital Administrator"),
                "notes": meta.get("notes", ""),
                "fileType": ext,
                "contentType": meta.get("contentType", "application/octet-stream"),
                "sizeBytes": src["sizeBytes"],
                "uploadDate": src["lastModified"],
                "lastBackedUpAt": bkp["lastModified"] if bkp else None,
                "sourceVersionId": meta.get("versionId"),
                "backupStatus": status,
                "inSource": True,
                "inBackup": bkp is not None,
            }
        )

    files.sort(key=lambda item: item["uploadDate"], reverse=True)

    retained_backups: list[dict[str, Any]] = []
    total_backup_bytes = sum(item["sizeBytes"] for item in backup_objs.values())

    for rel, bkp in backup_objs.items():
        if rel not in source_objs:
            meta = retained_meta_map.get(bkp["key"], {})
            ext = os.path.splitext(rel)[1].lstrip(".").upper() or "FILE"
            retained_backups.append(
                {
                    "fileName": rel,
                    "backupKey": bkp["key"],
                    "department": meta.get("department", "General"),
                    "uploadedBy": meta.get("uploadedBy", "Hospital Administrator"),
                    "fileType": ext,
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
        "timeUtc": None,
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

    source_versioning = _get_bucket_versioning_status(s3_client, source_bucket)
    backup_versioning = _get_bucket_versioning_status(s3_client, backup_bucket)
    region = os.environ.get("AWS_REGION") or boto3.session.Session().region_name or "unknown"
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
                "sourceVersioning": source_versioning,
                "backupVersioning": backup_versioning,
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

    try:
        relative_name = _sanitize_relative_key(raw_key, source_prefix, backup_prefix)
    except ValueError as exc:
        return _response(400, {"error": str(exc)})

    backup_key = f"{backup_prefix}{relative_name}"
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

    return _response(
        200,
        {
            "fileName": relative_name,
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
    raw_name = str(body.get("fileName") or "").strip()
    version_id = str(body.get("versionId") or "").strip() or None

    if not raw_name:
        return _response(400, {"error": "Field 'fileName' is required for restore."})

    try:
        relative_name = _sanitize_relative_key(raw_name, source_prefix, backup_prefix)
    except ValueError as exc:
        return _response(400, {"error": str(exc)})

    backup_key = f"{backup_prefix}{relative_name}"
    source_key = f"{source_prefix}{relative_name}"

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

    sns_body = "\n".join(
        [
            "MediVault Disaster Recovery — File Restored",
            "===========================================",
            f"Document            : {relative_name}",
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
        subject="MediVault File Restored",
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
                "fileName": relative_name,
                "sizeBytes": restored_size,
                "versionId": resolved_backup_version,
                "restoredToVersionId": new_source_version,
            }
        ],
        "snsMessageId": sns_message_id,
        "error": None,
        "details": (
            f"Restored {relative_name} (Version: {resolved_backup_version}) "
            f"from output/ to input/"
        ),
    }
    _append_history(
        s3_client, backup_bucket, f"{metadata_prefix}backup-history.json", restore_entry
    )

    payload: dict[str, Any] = {
        "message": f"Restored '{relative_name}' back into Source S3 ({source_key}).",
        "fileName": relative_name,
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
    time_utc = str(body.get("timeUtc") or "").strip() or None

    if frequency not in SCHEDULE_DEFAULTS:
        return _response(
            400,
            {"error": "Invalid frequency. Allowed values: 'daily', 'weekly', 'testing_5min'."},
        )

    schedule_expr = SCHEDULE_DEFAULTS[frequency]["expression"]
    label = SCHEDULE_DEFAULTS[frequency]["label"]

    if time_utc and frequency in ("daily", "weekly"):
        match = re.match(r"^([01]\d|2[0-3]):([0-5]\d)$", time_utc)
        if not match:
            return _response(400, {"error": "Invalid timeUtc format. Expected HH:MM (24-hour UTC)."})
        hh, mm = int(match.group(1)), int(match.group(2))
        if frequency == "daily":
            schedule_expr = f"cron({mm} {hh} * * ? *)"
            label = f"Daily at {time_utc} UTC"
        else:
            schedule_expr = f"cron({mm} {hh} ? * MON *)"
            label = f"Weekly (Mon {time_utc} UTC)"

    settings_payload = {
        "frequency": frequency,
        "scheduleExpression": schedule_expr,
        "label": label,
        "timeUtc": time_utc,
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
                f"could not be updated ({code}: {exc.response.get('Error', {}).get('Message', str(exc))})."
            )
            logger.warning(warning)
    else:
        warning = (
            "Settings saved to Backup S3 (metadata/settings.json). "
            "Set EVENTBRIDGE_RULE_NAME in Lambda environment variables to sync EventBridge automatically."
        )

    response_payload: dict[str, Any] = {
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
        response_payload["warning"] = warning

    return _response(200, response_payload)


def lambda_handler(event: dict[str, Any], context: Any) -> dict[str, Any]:
    """Main AWS Lambda entrypoint for MediVault REST API endpoints."""
    method, path = _extract_method_and_path(event)

    if method == "OPTIONS":
        return _response(200, {"ok": True})

    source_bucket = os.environ.get("SOURCE_BUCKET", "").strip()
    backup_bucket = os.environ.get("BACKUP_BUCKET", "").strip()
    sns_topic_arn = os.environ.get("SNS_TOPIC_ARN", "").strip()
    source_prefix = _normalize_prefix(os.environ.get("SOURCE_PREFIX"), "input/")
    backup_prefix = _normalize_prefix(os.environ.get("BACKUP_PREFIX"), "output/")
    metadata_prefix = _normalize_prefix(os.environ.get("METADATA_PREFIX"), "metadata/")

    if path == "/health" and method == "GET":
        return _response(
            200,
            {
                "status": "ok",
                "service": "MediVaultApiFunction",
                "configured": bool(source_bucket and backup_bucket),
                "timestamp": _utc_iso(),
            },
        )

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

    s3_client = boto3.client("s3")
    sns_client = boto3.client("sns")
    events_client = boto3.client("events")

    try:
        if path == "/upload" and method == "POST":
            return _handle_upload(
                event=event,
                s3_client=s3_client,
                sns_client=sns_client,
                source_bucket=source_bucket,
                source_prefix=source_prefix,
                sns_topic_arn=sns_topic_arn,
            )

        if path == "/files" and method == "GET":
            return _handle_files(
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
            return _handle_versions(
                event=event,
                s3_client=s3_client,
                backup_bucket=backup_bucket,
                source_prefix=source_prefix,
                backup_prefix=backup_prefix,
            )

        if path == "/restore" and method == "POST":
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
