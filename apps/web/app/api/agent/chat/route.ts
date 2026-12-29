import Anthropic from '@anthropic-ai/sdk';
import type { Tool, MessageParam, ToolResultBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs';
import { NextRequest, NextResponse } from 'next/server';
import { ALL_AGENTS } from '@kajola/agent-os';
import { listProviders, getProvider } from '@/lib/local-handlers';
import { store } from '@/lib/store';

export const runtime = 'nodejs';
export const maxDuration = 60;

// ── Tool definitions (Anthropic tool_use format) ──────────────────────────

const TOOL_REGISTRY: Record<string, { def: Tool; exec: (input: Record<string, unknown>, tenantId: string) => Promise<unknown> }> = {
  'tool.provider.search': {
    def: {
      name: 'tool__provider__search',
      description: 'Search for service providers by category, city, or keyword. Returns provider profiles with ratings and job counts.',
      input_schema: {
        type: 'object' as const,
        properties: {
          category: { type: 'string', description: 'Service category (e.g. beauty, plumbing, electrical)' },
          city:     { type: 'string', description: 'City name (e.g. Lagos, Abuja)' },
          keyword:  { type: 'string', description: 'Free-text search term' },
          limit:    { type: 'number', description: 'Maximum results to return (default 5)' },
        },
      },
    },
    exec: async (input) => {
      const providers = listProviders({
        city:     input.city     as string | undefined,
        category: input.category as string | undefined,
        limit:    (input.limit   as number | undefined) ?? 5,
      });
      return providers.map((p) => ({
        id:          p.id,
        name:        p.business_name,
        category:    p.category,
        city:        p.city,
        rating:      p.avg_rating,
        reviewCount: p.total_reviews,
        jobsDone:    p.completed_jobs,
        verified:    p.is_verified,
        profileUrl:  `/discovery/${p.id}`,
      }));
    },
  },

  'tool.availability.read': {
    def: {
      name: 'tool__availability__read',
      description: 'Get available booking slots for a specific provider.',
      input_schema: {
        type: 'object' as const,
        properties: {
          providerId: { type: 'string', description: 'Provider ID' },
          date:       { type: 'string', description: 'Date to check in YYYY-MM-DD format (defaults to today)' },
        },
        required: ['providerId'],
      },
    },
    exec: async (input) => {
      const provider = getProvider(input.providerId as string);
      if (!provider) return { error: 'Provider not found' };
      const services = store.services.filter((s) => s.provider_id === provider.id && s.is_active);
      return {
        providerId: provider.id,
        providerName: provider.business_name,
        services: services.map((s) => ({ id: s.id, name: s.name, durationMin: s.duration_minutes, priceNaira: s.price_kobo / 100 })),
        note: 'Live slot availability depends on provider schedule. Use the booking page to confirm.',
        bookingUrl: `/discovery/${provider.id}`,
      };
    },
  },

  'tool.booking.read': {
    def: {
      name: 'tool__booking__read',
      description: 'Get details of a specific booking.',
      input_schema: {
        type: 'object' as const,
        properties: {
          bookingId: { type: 'string', description: 'Booking ID' },
        },
        required: ['bookingId'],
      },
    },
    exec: async (input, tenantId) => {
      const booking = store.bookings.find((b) => b.id === input.bookingId && b.tenant_id === tenantId);
      if (!booking) return { error: 'Booking not found' };
      const provider = store.providers.find((p) => p.id === booking.provider_id);
      return {
        id:        booking.id,
        status:    booking.status,
        startsAt:  booking.starts_at,
        provider:  provider?.business_name ?? booking.provider_id,
        amountNaira: booking.total_amount_kobo / 100,
      };
    },
  },

  'tool.payment.read': {
    def: {
      name: 'tool__payment__read',
      description: 'Read payment status for a booking.',
      input_schema: {
        type: 'object' as const,
        properties: {
          bookingId: { type: 'string', description: 'Booking ID' },
        },
        required: ['bookingId'],
      },
    },
    exec: async (input, tenantId) => {
      const booking = store.bookings.find((b) => b.id === input.bookingId && b.tenant_id === tenantId);
      if (!booking) return { error: 'Booking not found' };
      return {
        bookingId:    booking.id,
        depositPaid:  !!booking.deposit_paid_at,
        paymentRef:   booking.payment_ref,
        amountNaira:  booking.total_amount_kobo / 100,
        status:       booking.status,
      };
    },
  },

  'tool.feedback.request': {
    def: {
      name: 'tool__feedback__request',
      description: 'Request a review or feedback from a customer for a completed booking.',
      input_schema: {
        type: 'object' as const,
        properties: {
          customerId: { type: 'string' },
          bookingId:  { type: 'string' },
          message:    { type: 'string', description: 'Optional personalised message' },
        },
        required: ['customerId', 'bookingId'],
      },
    },
    exec: async (input) => ({
      requested: true,
      reviewUrl: `/booking/${input.bookingId as string}/review`,
      message: input.message ?? 'Please share your experience to help others find great providers.',
    }),
  },

  'tool.notification.send': {
    def: {
      name: 'tool__notification__send',
      description: 'Draft a notification message to send to a customer or provider. Does not send directly.',
      input_schema: {
        type: 'object' as const,
        properties: {
          to:      { type: 'string', description: 'Recipient role or ID' },
          channel: { type: 'string', enum: ['sms', 'whatsapp', 'in_app'], description: 'Delivery channel' },
          message: { type: 'string', description: 'Message content' },
        },
        required: ['to', 'message'],
      },
    },
    exec: async (input) => ({
      drafted: true,
      to:      input.to,
      channel: input.channel ?? 'in_app',
      preview: (input.message as string).slice(0, 160),
    }),
  },

  'tool.rebooking.create': {
    def: {
      name: 'tool__rebooking__create',
      description: 'Suggest a rebooking for a customer based on their last service.',
      input_schema: {
        type: 'object' as const,
        properties: {
          bookingId:  { type: 'string', description: 'Original booking ID' },
          suggestIn:  { type: 'number', description: 'Days until suggested next appointment' },
        },
        required: ['bookingId'],
      },
    },
    exec: async (input) => ({
      suggested: true,
      originalBookingId: input.bookingId,
      bookingUrl: `/discovery`,
      message: `Your next appointment is recommended in ${input.suggestIn ?? 28} days.`,
    }),
  },
};

function toolName(internalName: string): string {
  return TOOL_REGISTRY[internalName]?.def.name ?? internalName.replace(/\./g, '__');
}

function reverseToolName(sdkName: string): string {
  return sdkName.replace(/__/g, '.');
}

// ── Route handler ─────────────────────────────────────────────────────────

export async function POST(req: NextRequest) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return NextResponse.json({ error: 'ANTHROPIC_API_KEY not configured.' }, { status: 503 });
  }

  const body = await req.json() as {
    agentId: string;
    messages: Array<{ role: 'user' | 'assistant'; content: string }>;
    tenantId?: string;
    context?: Record<string, unknown>;
  };

  const { agentId, messages, tenantId = 'default', context = {} } = body;

  if (!agentId || !messages?.length) {
    return NextResponse.json({ error: 'agentId and messages are required.' }, { status: 400 });
  }

  const agentDef = ALL_AGENTS.find((a) => a.id === agentId);
  if (!agentDef) {
    return NextResponse.json({ error: `Unknown agent: ${agentId}` }, { status: 404 });
  }

  // Build tool list from agent's allowedTools
  const tools: Tool[] = agentDef.allowedTools
    .map((name) => TOOL_REGISTRY[name]?.def)
    .filter((t): t is Tool => !!t);

  const systemPrompt = `You are ${agentDef.name} — ${agentDef.purpose}.

Platform: Kajola — Africa's service commerce OS (Nigeria-first, Paystack payments, Naira currency).
Tenant: ${tenantId}. Risk limit: ${agentDef.riskLimit}.
${Object.keys(context).length > 0 ? `Context: ${JSON.stringify(context)}` : ''}

Guidelines:
- Use the provided tools to look up real data before answering.
- Always confirm prices in Naira (₦), times in WAT (UTC+1).
- Keep responses concise and actionable.
- Never exceed your risk limit (${agentDef.riskLimit}) — escalate R3+ actions to a human.
- Prohibited actions: ${agentDef.prohibitedActions.join(', ')}.`;

  const client = new Anthropic({ apiKey });
  const apiMessages: MessageParam[] = messages.map((m) => ({ role: m.role, content: m.content }));

  let steps = 0;

  while (steps < agentDef.maxSteps) {
    steps++;
    const response = await client.messages.create({
      model:      'claude-sonnet-5-6',
      max_tokens: 2048,
      system:     systemPrompt,
      tools,
      messages:   apiMessages,
    });

    if (response.stop_reason === 'tool_use') {
      // Execute all tool_use blocks in this turn
      apiMessages.push({ role: 'assistant', content: response.content });

      const toolResults: ToolResultBlockParam[] = [];
      for (const block of response.content) {
        if (block.type !== 'tool_use') continue;
        const internalName = reverseToolName(block.name);
        const executor = TOOL_REGISTRY[internalName]?.exec;
        let result: unknown;
        try {
          if (executor) {
            result = await executor(block.input as Record<string, unknown>, tenantId);
          } else {
            result = { error: `Tool ${block.name} not implemented` };
          }
        } catch (err) {
          result = { error: err instanceof Error ? err.message : String(err) };
        }
        toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(result) });
      }

      apiMessages.push({ role: 'user', content: toolResults });
      continue;
    }

    // Final answer
    const textBlock = response.content.find((b) => b.type === 'text');
    const text = textBlock?.type === 'text' ? textBlock.text : '';
    return NextResponse.json({
      agentId,
      response: text,
      steps,
      inputTokens:  response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
    });
  }

  return NextResponse.json({ error: `Agent exceeded max steps (${agentDef.maxSteps})` }, { status: 500 });
}
