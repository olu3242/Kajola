import { ApiError } from '../_shared.ts';
import { type DB, limit, paystack, sandboxKey } from '../payments/sandbox.ts';
import { validAmount, verifiedTransfer } from '../payments/policy.ts';

export function recipient() {
  const code = Deno.env.get('KAJOLA_SANDBOX_RECIPIENT_CODE');
  if (!code || !/^RCP_[a-zA-Z0-9]+$/.test(code)) throw new ApiError('SANDBOX_RECIPIENT_UNAVAILABLE', 503);
  return code;
}

export async function verifyTransfer(db: DB, reference: string) {
  const { data: row, error } = await db.from('settlements').select('id,amount,attempts,status')
    .eq('provider_reference', reference).single();
  if (error || !row) throw new ApiError('Transfer not found', 404);
  const proof = await paystack('/transfer/verify/' + encodeURIComponent(reference));
  if (!verifiedTransfer(proof, { reference, recipient: recipient(), amount: Number(row.amount) })) {
    throw new ApiError('Transfer pending or under review', 503);
  }
  const result = proof.status === 'reversed'
    ? await db.rpc('pilot_reverse_transfer', { target_id: row.id, external_reference: reference })
    : await db.rpc('finish_settlement_attempt', {
      target_settlement_id: row.id,
      target_attempt_number: row.attempts,
      target_succeeded: proof.status === 'success',
      target_provider_reference: reference,
      target_failure_category: proof.status === 'failed' ? 'PROVIDER_FAILED' : null,
    });
  if (result.error) throw new ApiError('Could not record transfer', 503);
  return { kind: 'transfer', id: row.id, status: proof.status, mode: 'sandbox' };
}

export async function verifyRefund(db: DB, reference: string) {
  const proof = await paystack('/refund/' + encodeURIComponent(reference));
  const { data: row, error } = await db.from('refunds').select('id,amount,payment_id')
    .eq('provider_reference', reference).single();
  if (error || !row) throw new ApiError('Refund not found', 404);
  const payment = await db.from('payments').select('sandbox_transaction_id').eq('id', row.payment_id).single();
  if (
    payment.error || !payment.data?.sandbox_transaction_id || proof.domain !== 'test' ||
    proof.amount !== Number(row.amount) || proof.currency !== 'NGN' || String(proof.id) !== reference ||
    String(proof.transaction?.id ?? proof.transaction) !== payment.data.sandbox_transaction_id ||
    !['processed', 'failed'].includes(proof.status)
  ) throw new ApiError('Refund pending or under review', 503);
  const recorded = await db.rpc('pilot_finish_refund', {
    target_refund: row.id,
    provider_id: reference,
    final_status: proof.status,
  });
  if (recorded.error) throw new ApiError('Could not record refund', 503);
  return { kind: 'refund', id: row.id, status: proof.status, mode: 'sandbox' };
}

// One operator-invoked work item. An ambiguous POST is never repeated. Poll the
// original provider reference. Refunds without an ID need manual reconciliation.
export async function runFinance(db: DB, bookingId: string) {
  sandboxKey();
  const ceiling = limit();
  const allowTransfer = Deno.env.get('KAJOLA_SANDBOX_TRANSFERS_ENABLED') === 'true';
  if (allowTransfer) recipient();
  const { data: job, error } = await db.rpc('pilot_claim_finance', {
    target_booking: bookingId,
    allow_transfer: allowTransfer,
    ceiling_kobo: ceiling,
    sandbox_recipient: allowTransfer ? recipient() : null,
  });
  if (error || !job) throw new ApiError('Finance dispatch blocked', 409);
  if (job.kind === 'empty') return { kind: 'empty' };
  if (!validAmount(job.amount, ceiling)) throw new ApiError('Invalid transaction amount', 409);
  if (job.kind === 'refund') {
    let reference = job.reference;
    if (job.dispatch) {
      const refund = await paystack('/refund', {
        transaction: job.payment_reference,
        amount: job.amount,
        currency: 'NGN',
        merchant_note: 'kajola-' + job.id,
      });
      if (!refund.id) throw new ApiError('Refund requires reconciliation', 503);
      reference = String(refund.id);
      const result = await db.from('refunds').update({ provider_reference: reference }).eq('id', job.id)
        .is('provider_reference', null).eq('status', 'REFUND_PROCESSING').select('id').single();
      if (result.error) throw new ApiError('Refund requires reconciliation', 503);
    }
    if (!reference) throw new ApiError('Refund outcome unknown. Reconcile with Paystack before retrying.', 409);
    return await verifyRefund(db, reference);
  }
  if (job.kind !== 'transfer' || !allowTransfer) throw new ApiError('SANDBOX_TRANSFERS_DISABLED', 503);
  if (job.dispatch) {
    await paystack('/transfer', {
      source: 'balance',
      amount: job.amount,
      currency: 'NGN',
      reference: job.reference,
      recipient: recipient(),
      reason: 'Kajola sandbox settlement',
    });
  }
  return await verifyTransfer(db, job.reference);
}
