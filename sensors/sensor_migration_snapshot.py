"""PR3a read-only snapshot and schema inventory for BW-07 sensor migration.

Standalone module — no imports to/from daemon, API, or mapping layers.

Public API
----------
take_snapshot(source_db_path, output_dir, *, pages, sleep, progress, source_conn)
    Validate paths, create the requested output_dir exclusively 0700 (must not yet exist;
    every parent component must be a real non-symlink directory), open source read-only via
    percent-encoded file URI (mode=ro; no immutable=1), stream online backup into an
    exclusive 0600 partial file inside output_dir, close connections, rename partial to
    snapshot.sqlite3, compute and return SHA-256.  On any failure cleans up only the
    newly created output_dir and re-raises; if cleanup itself fails raises
    SnapshotCleanupError so the caller is never left with a silently incomplete directory.

schema_inventory(snapshot_path, table_names)
    Open completed snapshot read-only, return canonical schema inventory dict for the named
    tables and their owned objects.  Sorting is explicit UTF-8 unsigned bytewise.

schema_inventory_fingerprint(inventory)
    SHA-256 of compact JSON+LF serialisation of the inventory.

table_text_pk_coverage(snapshot_path, table_name)
    Return {row_count, sorted_key_sha256} for a named text-PK table.  Queries exact
    CAST(<pk_col> AS BLOB) values, sorts unsigned bytewise, hashes concatenated u64-BE
    length-prefixed bytes.

coverage_summary(snapshot_path, table_names)
    Return per-table coverage dicts for every named table that has a TEXT primary key.
    Dict is keyed by table name; each value is the {row_count, sorted_key_sha256} object
    from table_text_pk_coverage.
"""

import hashlib
import json
import os
import sqlite3
import stat
import urllib.parse
from pathlib import Path

# ---------------------------------------------------------------------------
# Exceptions
# ---------------------------------------------------------------------------

class SnapshotCleanupError(OSError):
    """Raised when cleanup of a failed snapshot run directory itself fails.

    The ``__cause__`` attribute holds the original snapshot error so the caller
    can surface both.  The run directory may be in an indeterminate state and must
    not be treated as a valid artifact.
    """


# ---------------------------------------------------------------------------
# Internal sentinel for injectable source connection
# ---------------------------------------------------------------------------

_SENTINEL = object()


# ---------------------------------------------------------------------------
# Path helpers
# ---------------------------------------------------------------------------

def _require_absolute(path, label):
    p = Path(path)
    if not p.is_absolute():
        raise ValueError(f"{label} must be an absolute path, got: {path!r}")
    return p


def _validate_parent_chain(path):
    """Walk every ancestor of *path* (without following symlinks) and verify each
    component exists and is a plain directory — not a symlink, not a file.

    Stops once a component no longer changes (reached filesystem root).

    Raises
    ------
    FileNotFoundError
        An ancestor component does not exist.
    PermissionError
        An ancestor component is a symlink.
    NotADirectoryError
        An ancestor component exists but is not a directory.
    """
    current = Path(path).parent
    visited = set()
    while True:
        key = str(current)
        if key in visited:
            break
        visited.add(key)
        try:
            lst = os.lstat(str(current))
        except FileNotFoundError:
            raise FileNotFoundError(
                f"Parent directory does not exist: {current!r}"
            )
        if stat.S_ISLNK(lst.st_mode):
            raise PermissionError(
                f"Parent path component is a symlink and is refused: {current!r}"
            )
        if not stat.S_ISDIR(lst.st_mode):
            raise NotADirectoryError(
                f"Parent path component is not a directory: {current!r}"
            )
        parent = current.parent
        if parent == current:
            break
        current = parent


def _create_exclusive_output_dir(output_dir):
    """Create *output_dir* exclusively with mode 0700.

    *output_dir* must be an absolute path that does not yet exist.  Every ancestor
    in its parent chain must be a real non-symlink directory.

    Raises
    ------
    ValueError
        output_dir is not absolute.
    FileExistsError
        output_dir already exists (EEXIST — refusing to overwrite).
    FileNotFoundError / PermissionError / NotADirectoryError
        Parent chain validation failed.
    """
    p = _require_absolute(output_dir, "output_dir")

    # Validate parent chain without following any symlinks.
    _validate_parent_chain(p)

    # The target itself must not exist yet.
    try:
        p.mkdir(mode=0o700, exist_ok=False)
    except FileExistsError:
        raise FileExistsError(
            f"output_dir already exists (EEXIST); refusing to overwrite: {p!r}"
        )
    # Ensure mode is exactly 0700 regardless of umask.
    os.chmod(str(p), 0o700)
    return p


# ---------------------------------------------------------------------------
# URI helper
# ---------------------------------------------------------------------------

def _percent_encode_uri(path):
    """Return a percent-encoded ``file:`` URI with ``mode=ro`` for sqlite3.connect.

    Uses RFC 3986 encoding: only unreserved characters are left unencoded.
    ``immutable=1`` is intentionally omitted — it would prevent WAL reads from
    live databases and is not required for read-only access.
    """
    encoded = urllib.parse.quote(str(path), safe="/")
    return f"file:{encoded}?mode=ro"


def _immutable_snapshot_uri(path):
    """Return a read-only immutable URI for a completed, closed snapshot artifact."""
    encoded = urllib.parse.quote(str(path), safe="/")
    return f"file:{encoded}?mode=ro&immutable=1"


# ---------------------------------------------------------------------------
# Source connection
# ---------------------------------------------------------------------------

def _open_source_readonly(source_path):
    """Open source DB via percent-encoded read-only file URI.

    No PRAGMA assignments, checkpoint, vacuum, or mutating transactions are
    issued on this connection.
    """
    uri = _percent_encode_uri(source_path)
    return sqlite3.connect(uri, uri=True)


# ---------------------------------------------------------------------------
# Partial file helpers
# ---------------------------------------------------------------------------

def _partial_path(output_dir):
    return output_dir / "snapshot.sqlite3.partial"


def _final_path(output_dir):
    return output_dir / "snapshot.sqlite3"


def _create_exclusive_partial(output_dir):
    """Atomically create exclusive 0600 partial destination file; return its Path."""
    partial = _partial_path(output_dir)
    # O_CREAT|O_EXCL|O_WRONLY — raises FileExistsError if file already exists.
    fd = os.open(str(partial), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    os.close(fd)
    return partial


# ---------------------------------------------------------------------------
# Cleanup
# ---------------------------------------------------------------------------

def _cleanup_run_dir(output_dir):
    """Remove the owned output_dir and its immediate file children.

    Returns True if the directory was fully removed.  Raises OSError if any
    step fails — the caller is responsible for surfacing this as a
    SnapshotCleanupError so the incomplete directory is not mistaken for a
    valid artifact.
    """
    for child in output_dir.iterdir():
        child.unlink()
    output_dir.rmdir()
    return True


# ---------------------------------------------------------------------------
# Hash helper
# ---------------------------------------------------------------------------

def _file_sha256(path):
    """Compute SHA-256 of file at *path*, returning lowercase hex string."""
    h = hashlib.sha256()
    with open(str(path), "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


# ---------------------------------------------------------------------------
# Public: take_snapshot
# ---------------------------------------------------------------------------

def take_snapshot(
    source_db_path,
    output_dir,
    *,
    pages=-1,
    sleep=0.250,
    progress=None,
    source_conn=_SENTINEL,
):
    """Create an immutable online backup of *source_db_path* into *output_dir*.

    Parameters
    ----------
    source_db_path : str or Path
        Absolute path to the live SQLite source database.  Must exist and be a
        regular file (symlinks are refused — production input is exact).
    output_dir : str or Path
        Absolute path for the new run directory.  Must **not** exist yet.  Every
        parent component must be a real non-symlink directory.  Created exclusively
        with mode 0700.
    pages : int
        Passed to ``Connection.backup()``; ``-1`` copies the entire database in
        one step.  Set to a positive integer for paged / yielding behaviour.
    sleep : float
        Seconds to sleep between page-copy iterations (passed to
        ``Connection.backup()``).
    progress : callable or None
        Optional ``progress(status, remaining, total)`` hook forwarded to
        ``Connection.backup()``.
    source_conn : sqlite3.Connection or _SENTINEL
        Injectable source connection for testing.  When omitted the source is
        opened read-only via a percent-encoded file URI.  The caller retains
        ownership when injected; ``take_snapshot`` will not close it.

    Returns
    -------
    dict with keys:

    ``run_dir`` : Path
        The exclusively owned output directory.
    ``snapshot_path`` : Path
        The renamed final snapshot (``<output_dir>/snapshot.sqlite3``).
    ``sha256`` : str
        Lowercase hex SHA-256 of the closed snapshot file.

    Raises
    ------
    ValueError
        Paths are not absolute.
    FileNotFoundError
        *source_db_path* or a required parent directory does not exist.
    PermissionError
        *source_db_path* is a symlink, or a parent path component is a symlink.
    TypeError
        *source_db_path* is not a regular file (directory, device, etc.).
    FileExistsError
        *output_dir* already exists (EEXIST).
    SnapshotCleanupError
        The primary operation failed **and** cleanup of the newly created
        *output_dir* also failed.  The ``__cause__`` is the original error.
        The run directory is in an indeterminate state.
    sqlite3.Error, OSError
        Propagated after cleanup of the owned run directory.
    """
    # --- validate source ---
    source_path = _require_absolute(source_db_path, "source_db_path")
    try:
        src_stat = os.lstat(str(source_path))
    except FileNotFoundError:
        raise FileNotFoundError(
            f"source_db_path does not exist: {source_db_path!r}"
        )
    if stat.S_ISLNK(src_stat.st_mode):
        raise PermissionError(
            f"source_db_path is a symlink and is refused (production input must be exact): "
            f"{source_db_path!r}"
        )
    if not stat.S_ISREG(src_stat.st_mode):
        raise TypeError(
            f"source_db_path is not a regular file: {source_db_path!r}"
        )

    # --- create exclusive output directory ---
    run_dir = _create_exclusive_output_dir(output_dir)

    try:
        # Create exclusive 0600 partial destination file inside run_dir.
        partial = _create_exclusive_partial(run_dir)

        # Open source connection (injected or default read-only URI).
        if source_conn is _SENTINEL:
            src = _open_source_readonly(source_path)
            owns_src = True
        else:
            src = source_conn
            owns_src = False

        try:
            # Destination always opens the exclusive partial path — never injected.
            dst = sqlite3.connect(str(partial))
            try:
                src.backup(dst, pages=pages, sleep=sleep, progress=progress)
            finally:
                # Close destination before rename/hash.
                dst.close()
        finally:
            # Close source if we opened it.
            if owns_src:
                src.close()

        # Rename partial → final (atomic on POSIX).
        final = _final_path(run_dir)
        os.rename(str(partial), str(final))

        # Verify final is a regular file (belt-and-suspenders post-rename check).
        final_stat = os.lstat(str(final))
        if not stat.S_ISREG(final_stat.st_mode):
            raise OSError(f"Snapshot final path is not a regular file: {final!r}")

        # Hash after close and after rename.
        sha256 = _file_sha256(final)

        return {"run_dir": run_dir, "snapshot_path": final, "sha256": sha256}

    except Exception as primary_exc:
        # Attempt cleanup of the newly owned run directory.
        try:
            _cleanup_run_dir(run_dir)
        except Exception as cleanup_exc:
            raise SnapshotCleanupError(
                f"Snapshot failed and cleanup of {run_dir!r} also failed; "
                f"run directory is in an indeterminate state: {cleanup_exc}"
            ) from primary_exc
        raise


# ---------------------------------------------------------------------------
# Public: schema_inventory
# ---------------------------------------------------------------------------

# Frozen table sets per PR3a contract (deepwork §schema inventory fingerprints).
MIGRATION_TABLES = ("sensor_samples", "sensor_readings")
SOURCE_INVENTORY_TABLES = ("sensor_samples", "sensor_readings", "sensor_readings_secondary")
SUPPORTING_TABLES = (
    "sensor_local_schema_migrations",
    "sensor_capture_assignments",
    "sensor_sample_event_map",
    "sensor_outbox",
    "sensor_outbox_sequences",
    "sensor_activation_epochs",
    "sensor_generation_seals",
)
RECOVERY_SUPPORTING_TABLES = SUPPORTING_TABLES + (
    "sensor_capture_faults",
    "sensor_migration_fault_manifests",
    "sensor_migration_fault_bindings",
)


def schema_inventory(snapshot_path, table_names):
    """Return canonical schema inventory dict for *table_names* from the snapshot.

    The snapshot must be a completed (renamed) snapshot file, not a partial.

    Returns
    -------
    dict with keys:

    ``objects``
        List of dicts with keys ``type, name, tbl_name, rootpage, sql`` copied
        from ``sqlite_master``.  Restricted to rows whose ``tbl_name`` or
        ``name`` is in *table_names*.  Sorted **ascending by (type, name) using
        explicit UTF-8 unsigned bytewise comparison** (not locale collation).

    ``tables``
        List of dicts with keys ``name, columns``, sorted by table name using
        explicit UTF-8 unsigned bytewise comparison.  Only tables that actually
        exist in the snapshot are included.  Columns are in ``cid`` order with
        keys ``cid, name, type, notnull, default_value, pk, hidden`` from
        ``PRAGMA table_xinfo``.
    """
    snapshot_path = _require_absolute(snapshot_path, "snapshot_path")
    if not snapshot_path.exists():
        raise FileNotFoundError(f"snapshot_path does not exist: {snapshot_path!r}")

    uri = _immutable_snapshot_uri(snapshot_path)
    conn = sqlite3.connect(uri, uri=True)
    try:
        return _build_inventory(conn, table_names)
    finally:
        conn.close()


def _build_inventory(conn, table_names):
    table_set = set(table_names)

    # Fetch all relevant sqlite_master rows.  SQLite's default collation for
    # ORDER BY on TEXT columns is BINARY (bytewise), which for UTF-8 text equals
    # unsigned bytewise order.  We additionally re-sort in Python with an explicit
    # bytes key to guarantee the contract regardless of any SQLite collation changes.
    if not table_set:
        return {"objects": [], "tables": []}
    placeholders = ",".join("?" * len(table_set))
    params = list(table_set) + list(table_set)
    rows = conn.execute(
        f"SELECT type, name, tbl_name, rootpage, sql FROM sqlite_master "
        f"WHERE tbl_name IN ({placeholders}) OR name IN ({placeholders})",
        params,
    ).fetchall()

    # Sort explicitly by UTF-8 unsigned bytewise (type, name).
    rows.sort(key=lambda r: (r[0].encode("utf-8"), r[1].encode("utf-8")))

    objects = [
        {
            "type": row[0],
            "name": row[1],
            "tbl_name": row[2],
            "rootpage": row[3],
            "sql": row[4],
        }
        for row in rows
    ]

    # Tables: sorted by name using explicit UTF-8 bytewise key.
    sorted_names = sorted(table_set, key=lambda n: n.encode("utf-8"))
    tables = []
    for name in sorted_names:
        exists = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)
        ).fetchone()
        if exists is None:
            continue
        xinfo_rows = conn.execute(f"PRAGMA table_xinfo({name})").fetchall()
        columns = [
            {
                "cid": xi[0],
                "name": xi[1],
                "type": xi[2],
                "notnull": xi[3],
                "default_value": xi[4],
                "pk": xi[5],
                "hidden": xi[6],
            }
            for xi in xinfo_rows
        ]
        tables.append({"name": name, "columns": columns})

    return {"objects": objects, "tables": tables}


# ---------------------------------------------------------------------------
# Public: schema_inventory_fingerprint
# ---------------------------------------------------------------------------

def schema_inventory_fingerprint(inventory):
    """Return SHA-256 hex fingerprint of the canonical compact JSON+LF of *inventory*."""
    serialized = _canonical_json_lf(inventory)
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


def _canonical_json_lf(value):
    """Compact JSON with no optional whitespace, exactly one trailing LF, non-ASCII literal."""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n"


# ---------------------------------------------------------------------------
# Public: table_text_pk_coverage
# ---------------------------------------------------------------------------

def table_text_pk_coverage(snapshot_path, table_name):
    """Return coverage object for a single named table with a TEXT primary key.

    Queries ``CAST(<pk_column> AS BLOB)`` for every row, sorts the resulting
    byte strings using unsigned bytewise order, then hashes the concatenation
    of u64-BE length-prefixed blobs with SHA-256.

    Parameters
    ----------
    snapshot_path : str or Path
        Absolute path to the completed snapshot file.
    table_name : str
        Name of the table.  Must exist in the snapshot and have exactly one
        primary-key column whose declared type starts with ``TEXT`` (case-insensitive).

    Returns
    -------
    dict with keys:

    ``row_count`` : int
        Number of rows in the table.
    ``sorted_key_sha256`` : str
        Lowercase hex SHA-256 over the concatenation of u64-BE length-prefixed
        ``CAST(pk_col AS BLOB)`` bytes, sorted ascending by unsigned byte value.
        For an empty table this is the SHA-256 of the empty byte string
        (``e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855``).

    Raises
    ------
    ValueError
        Table does not exist, has no TEXT primary key, or has a composite primary key.
    """
    snapshot_path = _require_absolute(snapshot_path, "snapshot_path")
    if not snapshot_path.exists():
        raise FileNotFoundError(f"snapshot_path does not exist: {snapshot_path!r}")

    uri = _immutable_snapshot_uri(snapshot_path)
    conn = sqlite3.connect(uri, uri=True)
    try:
        return _table_text_pk_coverage(conn, table_name)
    finally:
        conn.close()


def _find_text_pk_column(conn, table_name):
    """Return the name of the single TEXT primary-key column for *table_name*.

    Raises ValueError if the table does not exist, has no TEXT PK, or has a
    composite (multi-column) primary key.
    """
    exists = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table_name,)
    ).fetchone()
    if exists is None:
        raise ValueError(f"Table does not exist in snapshot: {table_name!r}")

    xinfo = conn.execute(f"PRAGMA table_xinfo({table_name})").fetchall()
    # col: (cid, name, type, notnull, dflt_value, pk, hidden)
    pk_cols = [(xi[1], xi[2]) for xi in xinfo if xi[5] > 0]

    if not pk_cols:
        raise ValueError(f"Table {table_name!r} has no primary key column")
    if len(pk_cols) > 1:
        raise ValueError(
            f"Table {table_name!r} has a composite primary key ({pk_cols!r}); "
            f"text-PK coverage requires a single-column TEXT primary key"
        )

    col_name, col_type = pk_cols[0]
    if not (col_type or "").upper().startswith("TEXT"):
        raise ValueError(
            f"Table {table_name!r} primary key column {col_name!r} has type "
            f"{col_type!r}, not TEXT"
        )
    return col_name


def _quote_identifier(identifier):
    """Quote a SQLite identifier after it has been read from sqlite_master."""
    return '"' + identifier.replace('"', '""') + '"'


def _table_text_pk_coverage(conn, table_name):
    pk_col = _find_text_pk_column(conn, table_name)

    # Fetch CAST(pk_col AS BLOB) — returns bytes for TEXT values.
    # sqlite3's python adapter returns BLOB columns as bytes objects.
    col_quoted = _quote_identifier(pk_col)
    table_quoted = _quote_identifier(table_name)
    rows = conn.execute(
        f"SELECT CAST({col_quoted} AS BLOB) FROM {table_quoted}"
    ).fetchall()

    row_count = len(rows)
    # Sort unsigned bytewise (ascending).
    blobs = sorted((r[0] for r in rows), key=lambda b: b)

    # Hash: SHA-256 of concatenated u64-BE length-prefixed blobs.
    h = hashlib.sha256()
    for blob in blobs:
        h.update(len(blob).to_bytes(8, "big"))
        h.update(blob)

    return {"row_count": row_count, "sorted_key_sha256": h.hexdigest()}


# ---------------------------------------------------------------------------
# Public: coverage_summary
# ---------------------------------------------------------------------------

def coverage_summary(snapshot_path, table_names):
    """Return per-table coverage for every named table with a TEXT primary key.

    Parameters
    ----------
    snapshot_path : str or Path
        Absolute path to the completed snapshot file.
    table_names : iterable of str
        Table names to inspect.  Tables that do not exist in the snapshot or
        whose primary key is not a single TEXT column are silently skipped.

    Returns
    -------
    dict keyed by table name.  Each value is a dict with keys:

    ``row_count`` : int
    ``sorted_key_sha256`` : str

    as returned by :func:`table_text_pk_coverage`.  Tables with no TEXT PK are
    not included.
    """
    snapshot_path = _require_absolute(snapshot_path, "snapshot_path")
    if not snapshot_path.exists():
        raise FileNotFoundError(f"snapshot_path does not exist: {snapshot_path!r}")

    uri = _immutable_snapshot_uri(snapshot_path)
    conn = sqlite3.connect(uri, uri=True)
    try:
        result = {}
        for name in table_names:
            try:
                result[name] = _table_text_pk_coverage(conn, name)
            except ValueError:
                # Table absent, no TEXT PK, or composite PK — skip silently.
                pass
        return result
    finally:
        conn.close()
