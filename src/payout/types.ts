export type PayoutState = 'pending' | 'operator_paid' | 'completed' | 'failed';
export type OperatorPayoutMethod = 'lightning' | 'nip17_dm';

export interface PayoutRecord {
  id: number;
  created_at: number;
  state: PayoutState;
  operator_method: OperatorPayoutMethod;
  mint_url: string;
  total_amount: number;
  dev_amount: number;
  operator_amount: number;
  // Lightning: melt quote ID used to pay operator
  operator_quote_id: string | null;
  // NIP-17 DM: the encoded Cashu token (stored so DM can be retried)
  operator_token: string | null;
  // Dev always receives via NIP-17 DM
  dev_token: string | null;
  operator_paid_at: number | null;
  dev_paid_at: number | null;
  error: string | null;
  attempt_count: number;
  last_attempt_at: number | null;
  completed_at: number | null;
}
