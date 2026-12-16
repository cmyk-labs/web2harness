const path = require("node:path");

const { RETENTION_DAYS, MAX_RETAINED_BYTES, pruneLogDirectory, managedLogFiles } = require("../../shared/log-retention.cjs");
function logFiles(filePath) {
  // Share ownership checks with rotation; export must not follow linked archive names.
  return managedLogFiles(filePath);
}
function pruneLogs(filePath, now = Date.now()) {
  return pruneLogDirectory(path.dirname(filePath), now);
}
module.exports = { logFiles, pruneLogs, RETENTION_DAYS, MAX_RETAINED_BYTES };
