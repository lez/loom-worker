export interface JobRequest {
  id: string;
  pubkey: string;
  workerPubkey: string;
  cmd: string;
  args: string[];
  stdin: string;
  env: Record<string, string>;
  secrets: Record<string, string>;
  paymentToken?: string;
  timestamp: number;
}

export interface Job {
  id: string;
  request: JobRequest;
  status: JobStatus;
  free?: boolean;         // true when the job runs free of charge (freelist member without a payment token)
  paidAmount?: number;
  mintUrl?: string;
  startTime?: number;
  endTime?: number;
  duration?: number;
  exitCode?: number;
  stdoutUrl?: string;
  stderrUrl?: string;
  errorMessage?: string;
}

export type JobStatus = 
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timeout';

export interface JobResult {
  success: boolean;
  exitCode: number;
  duration: number;
  stdoutUrl: string;
  stderrUrl: string;
  changeToken?: string;
  errorMessage?: string;
}