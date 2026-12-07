CREATE INDEX ingestion_job_recent ON ingestion_job (scope_key, updated_at DESC, job_id);
