import datetime
import re


class ContractError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


FRAME_FILENAME = re.compile(r"^([^\r\n\u2028\u2029]+?)([0-9]{14})\.(jpe?g)$", re.IGNORECASE)
_JS_WS = r"\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
UPLOADED_PREFIX = re.compile(rf"^uploaded(?:[{_JS_WS}_.-]|$)", re.IGNORECASE)
CAMERA_DELIMITER = re.compile(rf"[{_JS_WS}_.-]")
_JS_TRIM = re.compile(rf"^[{_JS_WS}]+|[{_JS_WS}]+$")
JPEG_EXTENSION = re.compile(r"\.jpe?g$", re.IGNORECASE)


def _digits(value, width):
    return isinstance(value, str) and len(value) == width and all("0" <= c <= "9" for c in value)


def valid_timestamp(timestamp: str) -> bool:
    if not _digits(timestamp, 14):
        return False
    year, month, day = int(timestamp[:4]), int(timestamp[4:6]), int(timestamp[6:8])
    hour, minute, second = int(timestamp[8:10]), int(timestamp[10:12]), int(timestamp[12:])
    leap = year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)
    days = (31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
    return 1 <= month <= 12 and 1 <= day <= days[month - 1] and (
        hour <= 23 and minute <= 59 and second <= 59
    )


def _unsafe(name):
    return not isinstance(name, str) or not name or any(
        c in "/\0" or ord(c) < 32 or ord(c) == 127 for c in name
    )


def parse_camera_frame_filename(filename: str) -> dict | None:
    if _unsafe(filename) or "\\" in filename:
        return None
    match = FRAME_FILENAME.fullmatch(filename)
    if not match or UPLOADED_PREFIX.match(match[1]):
        return None
    basename, timestamp, extension = match.groups()
    return {"cameraBasename": basename, "timestamp": timestamp, "extension": extension.lower(),
            "validTimestamp": valid_timestamp(timestamp)}


def match_camera_prefix(camera_basename: str, camera_prefix: str) -> bool:
    basename = str(camera_basename).lower()
    prefix = _JS_TRIM.sub("", str(camera_prefix)).lower()
    return bool(prefix and basename.startswith(prefix) and (
        len(basename) == len(prefix) or CAMERA_DELIMITER.match(basename[len(prefix)])
    ))


def is_valid_date_parts(year: str, month: str, day: str) -> bool:
    if not all(_digits(part, width) for part, width in zip((year, month, day), (4, 2, 2))):
        return False
    try:
        datetime.date(int(year), int(month), int(day))
        return True
    except ValueError:
        return False


def validate_relative_frame_path(relpath: str) -> dict:
    try:
        parts = relpath.split("/")
        if len(parts) != 4 or any(part in ("", ".", "..") for part in parts):
            raise ValueError
        year, month, day, filename = parts
        parsed = parse_camera_frame_filename(filename)
        if (not is_valid_date_parts(year, month, day) or not parsed
                or not parsed["validTimestamp"] or parsed["timestamp"][:8] != year + month + day
                or len(filename.encode("utf-8")) > 255):
            raise ValueError
        return {**parsed, "date": f"{year}-{month}-{day}", "path": relpath}
    except (AttributeError, TypeError, ValueError, UnicodeError):
        raise ContractError("INVALID_FRAME_PATH") from None


def classify_directory_entry(depth: int, name: str, *, date_parts: tuple[str, ...] = (),
                             is_dir: bool) -> str:
    if _unsafe(name) or name in (".", ".."):
        raise ContractError("SOURCE_INVALID_NAME")
    if depth in (0, 1, 2):
        if is_dir:
            if (not _digits(name, (4, 2, 2)[depth]) or
                    (depth == 2 and (len(date_parts) != 2 or
                                     not is_valid_date_parts(*date_parts, name)))):
                raise ContractError("SOURCE_INVALID_DIRECTORY")
            return "date_dir"
        if JPEG_EXTENSION.search(name):
            raise ContractError("SOURCE_INVALID_FILE")
        return "ignore"
    if depth == 3:
        if is_dir:
            raise ContractError("SOURCE_INVALID_DIRECTORY")
        if JPEG_EXTENSION.search(name):
            try:
                validate_relative_frame_path("/".join((*date_parts, name)))
            except ContractError:
                raise ContractError("SOURCE_INVALID_FILE") from None
            return "frame"
        return "ignore"
    raise ContractError("SOURCE_INVALID_DIRECTORY")


def project_camera_registry(registry: dict) -> list[dict]:
    items = registry.get("terrariums") if isinstance(registry, dict) else None
    if not isinstance(items, list):
        return []
    result = []
    for item in items:
        if not isinstance(item, dict):
            continue
        ident = item.get("id")
        prefix = item.get("camera_prefix")
        if (not isinstance(ident, str) or not _JS_TRIM.sub("", ident)
                or ident.startswith("demo-") or item.get("role") == "reference"):
            continue
        trimmed_prefix = _JS_TRIM.sub("", prefix) if isinstance(prefix, str) else ""
        normalized = trimmed_prefix if trimmed_prefix else None
        if item.get("has_camera") is False and not normalized:
            continue
        result.append({"id": ident, "camera_prefix": normalized})
    return sorted(result, key=lambda item: item["id"])
