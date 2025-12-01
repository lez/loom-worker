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

// Default Relays
export const DEFAULT_RELAYS = [
  'wss://relay.damus.io',
  'wss://relay.nostr.band',
  'wss://nos.lol'
];

// Advertisement Interval (1 minute)
export const ADVERTISEMENT_INTERVAL_MS = 1 * 60 * 1000;

// Status Update Interval (10 seconds)
export const STATUS_UPDATE_INTERVAL_MS = 10 * 1000;

// Blossom Configuration
export const BLOSSOM_MAX_RETRIES = 3;
export const BLOSSOM_RETRY_DELAY_MS = 1000;
export const BLOSSOM_SERVERS = ['https://cdn.sovbit.host/'];