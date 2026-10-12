# Terrarium Tracker security review overlay

For backup, restore, migration, or data-rewrite changes, require the repository's documented
semantics and verify that the operation is dry-run by default, atomic, idempotent, and gated by an
explicit apply flag. It must preserve unrelated content and blank or unparseable lines verbatim;
never silently discard or mutate observation history.

Also review secrets handling and deployment safety: no credentials, tokens, private data, or
personal paths in source, fixtures, logs, or output; validate permissions, destructive scope,
rollback/recovery behavior, and safe configuration of deployed services. Flag welfare or data
integrity impact as a security concern where applicable.
