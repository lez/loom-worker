// Nostr Event Kinds
export const KIND_WORKER_ADVERTISEMENT = 10100;
export const KIND_JOB_REQUEST = 5100;
export const KIND_JOB_STATUS = 30100;
export const KIND_JOB_RESULT = 5101;
export const KIND_JOB_CANCELLATION = 5102;
export const KIND_RELAY_LIST = 10002;      // NIP-65 relay list (inbox/outbox)
export const KIND_BLOSSOM_SERVERS = 10063; // BUD-03 user server list

// Job Status Values
export const STATUS_QUEUED = 'queued';
export const STATUS_RUNNING = 'running';
export const STATUS_COMPLETED = 'completed';
export const STATUS_FAILED = 'failed';
export const STATUS_CANCELLED = 'cancelled';
export const STATUS_TIMEOUT = 'timeout';
