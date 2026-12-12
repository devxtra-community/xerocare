'use client';

import { useCallback, useEffect, useState } from 'react';
import { FileText, Loader2, Mail, MessageCircle, Paperclip, SendHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Communication,
  CommunicationChannel,
  CommunicationDirection,
  getCustomerCommunications,
  getLeadCommunications,
} from '@/lib/communication';

export function CommunicationHistoryPanel({
  target,
  id,
}: {
  target: 'lead' | 'customer';
  id: string;
}) {
  const [items, setItems] = useState<Communication[]>([]);
  const [channel, setChannel] = useState<'ALL' | CommunicationChannel>('ALL');
  const [direction, setDirection] = useState<'ALL' | CommunicationDirection>('ALL');
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const result =
        target === 'lead'
          ? await getLeadCommunications(id, {
              page,
              limit: 20,
              channel: channel === 'ALL' ? undefined : channel,
              direction: direction === 'ALL' ? undefined : direction,
            })
          : await getCustomerCommunications(id, {
              page,
              limit: 20,
              channel: channel === 'ALL' ? undefined : channel,
              direction: direction === 'ALL' ? undefined : direction,
            });
      setItems(result.data);
      setTotal(result.total);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [channel, direction, id, page, target]);
  useEffect(() => {
    load();
  }, [load]);
  const totalPages = Math.max(1, Math.ceil(total / 20));
  return (
    <section className="bg-card rounded-xl shadow-sm p-4 border border-primary/30">
      <div className="flex flex-wrap items-center gap-2 border-b border-border pb-3 mb-4">
        <h3 className="text-xs font-bold text-primary uppercase flex items-center gap-2 mr-auto">
          <MessageCircle className="h-3.5 w-3.5" /> Communication History
        </h3>
        <select
          aria-label="Channel filter"
          value={channel}
          onChange={(e) => {
            setChannel(e.target.value as typeof channel);
            setPage(1);
          }}
          className="h-8 rounded border bg-background px-2 text-xs"
        >
          <option value="ALL">All channels</option>
          <option value="WHATSAPP">WhatsApp</option>
          <option value="EMAIL">Email</option>
        </select>
        <select
          aria-label="Direction filter"
          value={direction}
          onChange={(e) => {
            setDirection(e.target.value as typeof direction);
            setPage(1);
          }}
          className="h-8 rounded border bg-background px-2 text-xs"
        >
          <option value="ALL">All directions</option>
          <option value="INBOUND">Inbound</option>
          <option value="OUTBOUND">Outbound</option>
        </select>
      </div>
      {loading ? (
        <div className="py-10 flex justify-center">
          <Loader2 className="animate-spin text-primary" />
        </div>
      ) : error ? (
        <div className="py-8 text-center text-xs text-destructive">
          Could not load communications.{' '}
          <Button variant="link" className="h-auto p-0 text-xs" onClick={load}>
            Try again
          </Button>
        </div>
      ) : items.length === 0 ? (
        <div className="py-8 text-center text-xs text-muted-foreground">
          <FileText className="h-7 w-7 mx-auto mb-2 opacity-40" />
          No communications yet.
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((item) => (
            <article
              key={item._id}
              className={`rounded-lg border p-3 ${item.direction === 'INBOUND' ? 'border-primary/30 bg-primary/5' : 'border-border bg-muted/30'}`}
            >
              <div className="flex gap-2">
                <div className="mt-0.5">
                  {item.channel === 'WHATSAPP' ? (
                    <MessageCircle className="h-4 w-4 text-success" />
                  ) : (
                    <Mail className="h-4 w-4 text-primary" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap gap-x-2 gap-y-1 text-[11px]">
                    <span className="font-bold">
                      {item.direction === 'INBOUND' ? 'Incoming' : 'Outgoing'}
                    </span>
                    <span className="text-muted-foreground">
                      {item.senderName || item.senderAddress || 'Unknown'}{' '}
                      {item.recipientAddress ? `→ ${item.recipientAddress}` : ''}
                    </span>
                    <time className="ml-auto text-muted-foreground">
                      {new Date(item.messageTimestamp).toLocaleString()}
                    </time>
                  </div>
                  {item.subject && <p className="mt-1 text-xs font-semibold">{item.subject}</p>}
                  <p className="mt-1 whitespace-pre-wrap text-xs text-foreground">{item.content}</p>
                  <div className="mt-2 flex flex-wrap gap-2 text-[10px] text-muted-foreground">
                    {item.deliveryStatus && <span>{item.deliveryStatus}</span>}
                    {item.attachments?.map((a, index) => (
                      <a
                        key={index}
                        href={a.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 underline"
                      >
                        <Paperclip className="h-3 w-3" />
                        {a.name}
                      </a>
                    ))}
                  </div>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}
      {totalPages > 1 && (
        <div className="mt-4 flex items-center justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={page === 1}
            onClick={() => setPage(page - 1)}
          >
            Previous
          </Button>
          <span className="text-xs text-muted-foreground">
            {page} / {totalPages}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={page === totalPages}
            onClick={() => setPage(page + 1)}
          >
            Next
          </Button>
        </div>
      )}
    </section>
  );
}
