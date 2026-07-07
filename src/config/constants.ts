// Nostr Event Kinds
export const KIND_WORKER_ADVERTISEMENT = 10100;
export const KIND_JOB_REQUEST = 5100;
export const KIND_JOB_STATUS = 30100;
export const KIND_JOB_RESULT = 5101;
export const KIND_JOB_CANCELLATION = 5102;

// Job Status Values
export const STATUS_QUEUED = 'queued';
export const STATUS_RUNNING = 'running';
export const STATUS_COMPLETED = 'completed';
export const STATUS_FAILED = 'failed';
export const STATUS_CANCELLED = 'cancelled';
export const STATUS_TIMEOUT = 'timeout';
