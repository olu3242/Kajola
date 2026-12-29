'use client';

import { useState, useRef, useEffect } from 'react';

type Message = { role: 'user' | 'assistant'; content: string };

export function ConciergeWidget() {
  const [open, setOpen]       = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput]     = useState('');
  const [loading, setLoading] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  async function send() {
    const text = input.trim();
    if (!text || loading) return;
    setInput('');
    const next: Message[] = [...messages, { role: 'user', content: text }];
    setMessages(next);
    setLoading(true);
    try {
      const res = await fetch('/api/agent/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId: 'agt_customer_concierge_v1',
          messages: next,
        }),
      });
      const data = await res.json();
      if (data.response) {
        setMessages([...next, { role: 'assistant', content: data.response }]);
      } else {
        setMessages([...next, { role: 'assistant', content: 'Sorry, something went wrong. Please try again.' }]);
      }
    } catch {
      setMessages([...next, { role: 'assistant', content: 'Connection error. Please try again.' }]);
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      {/* Floating button */}
      <button
        onClick={() => setOpen((v) => !v)}
        aria-label="Open AI Concierge"
        style={{
          position: 'fixed', bottom: 24, right: 24, zIndex: 1000,
          width: 56, height: 56, borderRadius: '50%',
          background: open ? '#1d4ed8' : '#2563eb',
          border: 'none', cursor: 'pointer',
          boxShadow: '0 4px 16px rgba(37,99,235,0.5)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontSize: 24, color: '#fff', transition: 'background 0.15s',
        }}
      >
        {open ? '✕' : '✦'}
      </button>

      {/* Chat drawer */}
      {open && (
        <div style={{
          position: 'fixed', bottom: 92, right: 24, zIndex: 999,
          width: 360, maxHeight: 520,
          display: 'flex', flexDirection: 'column',
          borderRadius: 16, background: '#fff',
          boxShadow: '0 8px 32px rgba(0,0,0,0.18)',
          border: '1px solid #E5E7EB',
          overflow: 'hidden',
        }}>
          {/* Header */}
          <div style={{ padding: '14px 20px', background: '#2563eb', color: '#fff' }}>
            <div style={{ fontWeight: 700, fontSize: 15 }}>Kajola Concierge</div>
            <div style={{ fontSize: 12, opacity: 0.85, marginTop: 2 }}>AI-powered booking assistant</div>
          </div>

          {/* Messages */}
          <div style={{ flex: 1, overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
            {messages.length === 0 && (
              <div style={{ color: '#9CA3AF', fontSize: 13, textAlign: 'center', marginTop: 16 }}>
                <p style={{ margin: 0 }}>Hi! I can help you find providers, check availability, or answer questions about bookings.</p>
                <p style={{ margin: '12px 0 0', color: '#6B7280', fontSize: 12 }}>Try: &ldquo;Find a beauty salon in Lekki&rdquo;</p>
              </div>
            )}
            {messages.map((m, i) => (
              <div key={i} style={{
                display: 'flex',
                justifyContent: m.role === 'user' ? 'flex-end' : 'flex-start',
              }}>
                <div style={{
                  maxWidth: '82%',
                  padding: '10px 14px',
                  borderRadius: m.role === 'user' ? '14px 14px 2px 14px' : '14px 14px 14px 2px',
                  background: m.role === 'user' ? '#2563eb' : '#F3F4F6',
                  color: m.role === 'user' ? '#fff' : '#111827',
                  fontSize: 13,
                  lineHeight: 1.5,
                  whiteSpace: 'pre-wrap',
                }}>
                  {m.content}
                </div>
              </div>
            ))}
            {loading && (
              <div style={{ display: 'flex', justifyContent: 'flex-start' }}>
                <div style={{ padding: '10px 14px', borderRadius: '14px 14px 14px 2px', background: '#F3F4F6', fontSize: 13, color: '#6B7280' }}>
                  Thinking…
                </div>
              </div>
            )}
            <div ref={bottomRef} />
          </div>

          {/* Input */}
          <div style={{ padding: '12px 14px', borderTop: '1px solid #E5E7EB', display: 'flex', gap: 8 }}>
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && send()}
              placeholder="Ask me anything…"
              disabled={loading}
              style={{
                flex: 1, padding: '8px 12px', borderRadius: 8,
                border: '1px solid #D1D5DB', fontSize: 13,
                outline: 'none', background: loading ? '#F9FAFB' : '#fff',
              }}
            />
            <button
              onClick={send}
              disabled={loading || !input.trim()}
              style={{
                padding: '8px 14px', borderRadius: 8, border: 'none',
                background: loading || !input.trim() ? '#93C5FD' : '#2563eb',
                color: '#fff', cursor: loading || !input.trim() ? 'default' : 'pointer',
                fontSize: 13, fontWeight: 600,
              }}
            >
              Send
            </button>
          </div>
        </div>
      )}
    </>
  );
}
