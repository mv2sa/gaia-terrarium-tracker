import json
import re
import struct


class FramingError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


FRAME_MAX = 65536
DEFAULT_MAX_METADATA_JSON = 16 * 1024 * 1024
HARD_MAX_METADATA_JSON = 32 * 1024 * 1024
MAX_COMPLETION_BYTES = 512
CMD_OK_PREFIX = "C13-CMD-OK "


def validate_run_id(run_id: str) -> str:
    if not isinstance(run_id, str) or not re.fullmatch(r"[0-9a-f]{32}", run_id):
        raise FramingError("INVALID_RUN_ID")
    return run_id


def canonical_json(obj) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True,
                      allow_nan=False).encode("ascii") + b"\n"


def parse_strict_json(raw: bytes, *, max_bytes: int = DEFAULT_MAX_METADATA_JSON,
                      max_depth: int = 16):
    def pairs_hook(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate key")
            result[key] = value
        return result

    def reject_constant(value):
        raise ValueError(value)

    try:
        if not isinstance(raw, bytes) or not 0 < len(raw) <= max_bytes:
            raise ValueError
        obj = json.loads(raw.decode("utf-8"), object_pairs_hook=pairs_hook,
                         parse_constant=reject_constant)
        stack = [(obj, 0)]
        while stack:
            value, depth = stack.pop()
            if isinstance(value, (list, dict)):
                depth += 1
                if depth > max_depth:
                    raise ValueError
                stack.extend((child, depth) for child in
                             (value.values() if isinstance(value, dict) else value))
        return obj
    except (ValueError, UnicodeError, RecursionError, TypeError):
        raise FramingError("INVALID_JSON") from None


class FrameWriter:
    def __init__(self, raw_out, check=None):
        self.raw_out = raw_out
        self.check = check

    def _write(self, data):
        view = memoryview(data)
        while view:
            if self.check:
                self.check()
            count = self.raw_out.write(view)
            if isinstance(count, bool) or not isinstance(count, int) or count <= 0 or count > len(view):
                raise FramingError("WRITE_FAILED")
            view = view[count:]

    def write(self, data):
        for start in range(0, len(data), FRAME_MAX):
            chunk = data[start:start + FRAME_MAX]
            self._write(struct.pack(">I", len(chunk)))
            self._write(chunk)
        return len(data)

    def flush(self):
        if self.check:
            self.check()
        self.raw_out.flush()
        if self.check:
            self.check()

    def finish_stream(self):
        self._write(struct.pack(">I", 0))
        self.flush()


class FramedSubstream:
    def __init__(self, raw_in, run_id, *, check=None, ok_prefix=CMD_OK_PREFIX):
        self.raw_in = raw_in
        self.run_id = validate_run_id(run_id)
        self.check = check
        self.ok_prefix = ok_prefix
        self.remaining = 0
        self.finished = False

    def _read_exact(self, size):
        chunks = []
        while size:
            if self.check:
                self.check()
            chunk = self.raw_in.read(size)
            if not isinstance(chunk, bytes) or not chunk:
                raise FramingError("STREAM_TRUNCATED")
            chunks.append(chunk)
            size -= len(chunk)
        return b"".join(chunks)

    def _status(self):
        line = bytearray()
        while len(line) < 128:
            if self.check:
                self.check()
            byte = self.raw_in.read(1)
            if not byte:
                break
            line.extend(byte)
            if byte == b"\n":
                break
        if bytes(line) != (self.ok_prefix + self.run_id + "\n").encode("ascii"):
            raise FramingError("CMD_STATUS_MISSING")
        self.finished = True

    def read(self, size=-1):
        if size == 0:
            return b""
        chunks = []
        unlimited = size is None or size < 0
        while not self.finished and (unlimited or size > 0):
            if not self.remaining:
                length = struct.unpack(">I", self._read_exact(4))[0]
                if length > FRAME_MAX:
                    raise FramingError("FRAME_BOUND")
                if not length:
                    self._status()
                    break
                self.remaining = length
            amount = self.remaining if unlimited else min(size, self.remaining)
            chunks.append(self._read_exact(amount))
            self.remaining -= amount
            if not unlimited:
                size -= amount
        return b"".join(chunks)
