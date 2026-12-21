// Only fixed, tenant-checked in-app templates are executable during the pilot.
// Booking confirmation, reminders and reviews belong to the durable graph.
export function sandboxAction(event: { event_type: string; payload: Record<string, unknown> },
  action: { action_type: string; config?: Record<string, unknown> }) {
  const config = action.config ?? {};
  if (action.action_type !== 'send_notification' || (config.channel ?? 'in_app') !== 'in_app') {
    throw new Error('AUTOMATION_ACTION_DENIED');
  }
  if (['booking.confirmed','booking.completed','payment.succeeded'].includes(event.event_type)) return null;
  const field = String(config.user_id ?? '');
  if (!['payload.user_id','payload.client_id','payload.artisan_id'].includes(field)) throw new Error('RECIPIENT_DENIED');
  const recipient = event.payload[field.slice(8)];
  if (typeof recipient !== 'string' || !recipient) throw new Error('RECIPIENT_REQUIRED');
  const title = String(config.title ?? '');
  const body = String(config.body ?? '');
  if (!title || !body || title.length > 100 || body.length > 500 || /[{}]|^(payload|event)\./i.test(title + body)) {
    throw new Error('INVALID_TEMPLATE');
  }
  return { recipient, provider: field === 'payload.artisan_id', title, body };
}
