-- One turn at a time per conversation, across all server instances. Self-expires if a process dies.
ALTER TABLE conversations ADD COLUMN busy_until timestamptz;
