'use client';

import { useEffect, useState } from 'react';
import { apiClient } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import { LoadError } from '@/components/ui/LoadError';
import { StatusPill, type StatusTone } from '@/components/ui/StatusPill';
import { useToast } from '@/components/ui/toast';
import { formatDateTime } from '@/lib/utils';
import { useT } from '@/lib/i18n';
import { accountMessages } from '@/lib/i18n/messages/account';

interface TicketSummary {
  id: string;
  ticketNumber: string;
  subject: string;
  category: string;
  priority: string;
  status: string;
  createdAt: string;
}

interface TicketMessage {
  id: string;
  message: string;
  authorType: string;
  authorName: string;
  createdAt: string;
}

interface TicketDetail extends TicketSummary {
  description: string;
  messages: TicketMessage[];
}

const STATUS_TONE: Record<string, StatusTone> = { open: 'waiting', in_progress: 'good', resolved: 'neutral', closed: 'ended' };

export default function MyTickets() {
  const { showToast } = useToast();
  const t = useT(accountMessages);
  const statusLabel = (status: string) => {
    const key = `ticketStatus.${status}` as keyof typeof accountMessages.en;
    return key in accountMessages.en ? t(key) : status.replace('_', ' ');
  };
  const [tickets, setTickets] = useState<TicketSummary[]>([]);
  const [loading, setLoading] = useState(true);
  // Why the tickets could not be read; shown instead of "no tickets", which would say the person never wrote to support.
  const [loadError, setLoadError] = useState<unknown>(null);
  const [selected, setSelected] = useState<TicketDetail | null>(null);
  const [reply, setReply] = useState('');
  const [sending, setSending] = useState(false);

  const loadTickets = async () => {
    try {
      setLoading(true);
      setLoadError(null);
      const res = await apiClient.get('/support/tickets');
      if (res.data.success) setTickets(res.data.data.tickets || []);
    } catch (error) {
      setLoadError(error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadTickets();
  }, []);

  const openTicket = async (id: string) => {
    try {
      const res = await apiClient.get(`/support/tickets/${id}`);
      if (res.data.success) setSelected(res.data.data);
    } catch {
      showToast(t('loadTicketFailed'), 'error');
    }
  };

  const sendReply = async () => {
    if (!selected || !reply.trim()) return;
    try {
      setSending(true);
      const res = await apiClient.post(`/support/tickets/${selected.id}/messages`, { message: reply.trim() });
      if (res.data.success) {
        setSelected(res.data.data);
        setReply('');
        loadTickets();
      }
    } catch {
      showToast(t('sendReplyFailed'), 'error');
    } finally {
      setSending(false);
    }
  };

  if (selected) {
    return (
      <div className="max-w-3xl rounded-[20px] border border-line bg-surface shadow-[var(--shadow-card)] p-4 sm:p-6">
        <button type="button" onClick={() => setSelected(null)} className="min-h-11 -mt-2 text-sm font-semibold text-brand-ink hover:underline">
          {t('backToTickets')}
        </button>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-1">
          <h2 className="text-xl font-semibold tracking-tight text-ink break-words">{selected.subject}</h2>
          <StatusPill tone={STATUS_TONE[selected.status]}>{statusLabel(selected.status)}</StatusPill>
        </div>
        <p className="text-xs text-muted mb-4"><span data-ltr>{selected.ticketNumber}</span></p>
        <p className="text-ink whitespace-pre-line break-words border-b border-line pb-4 mb-4">{selected.description}</p>

        <div className="space-y-4 mb-4">
          {selected.messages.map((m) => (
            <div
              key={m.id}
              className={`rounded-xl p-3 max-w-lg ${
                m.authorType === 'admin' ? 'bg-brand-soft ms-0' : 'bg-raised ms-auto'
              }`}
            >
              <p className="text-xs font-medium text-muted mb-1">{m.authorName}</p>
              <p className="text-sm text-ink">{m.message}</p>
              <p className="text-xs text-muted mt-1">{formatDateTime(m.createdAt)}</p>
            </div>
          ))}
        </div>

        {selected.status !== 'closed' && (
          <div className="flex gap-2">
            <input
              type="text"
              value={reply}
              onChange={(e) => setReply(e.target.value)}
              placeholder={t('typeReply')}
              aria-label={t('typeReply')}
              className="flex-1 min-w-0 h-11 px-4 border border-line-strong rounded-xl bg-surface text-ink focus:ring-2 focus:ring-brand/30 focus:border-brand"
            />
            <Button onClick={sendReply} disabled={sending || !reply.trim()}>
              {sending ? t('sendingDots') : t('send')}
            </Button>
          </div>
        )}
      </div>
    );
  }

  if (loading) {
    return <div className="text-sm text-muted py-6">{t('loadingTickets')}</div>;
  }

  if (loadError && tickets.length === 0) {
    return <LoadError error={loadError} onRetry={loadTickets} title={t('loadTicketsFailed')} />;
  }

  if (tickets.length === 0) {
    return <p className="py-6 text-sm text-muted">{t('noTickets')}</p>;
  }

  return (
    <div className="max-w-3xl divide-y divide-line border-y border-line">
      {tickets.map((ticket) => (
        <button
          key={ticket.id}
          onClick={() => openTicket(ticket.id)}
          className="w-full text-start py-4 hover:bg-raised/60 transition-colors flex items-start justify-between gap-3"
        >
          <div className="min-w-0">
            <p className="text-base font-semibold text-ink break-words">{ticket.subject}</p>
            <p className="text-sm text-muted"><span data-ltr>{ticket.ticketNumber}</span> · {formatDateTime(ticket.createdAt)}</p>
          </div>
          <StatusPill tone={STATUS_TONE[ticket.status]}>{statusLabel(ticket.status)}</StatusPill>
        </button>
      ))}
    </div>
  );
}
