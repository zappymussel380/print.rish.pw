-- Where a live preset came from: "upload" (admin, setup tour) or "folder" (the
-- read-only profiles folder mounted at /profiles). A folder preset is keyed by
-- its path, SHA-256 and preset name, so an unchanged file is never re-tested.
ALTER TABLE "SlicerProfileUpload" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'upload'
  CHECK ("source" IN ('upload', 'folder'));
ALTER TABLE "SlicerProfileUpload" ADD COLUMN "sourceKey" TEXT;
CREATE INDEX "SlicerProfileUpload_source_sourceKey_idx" ON "SlicerProfileUpload" ("source", "sourceKey");
