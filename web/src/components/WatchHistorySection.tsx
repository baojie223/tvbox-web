import { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, History, Play, Trash2, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn, formatTime } from '@/lib/utils';
import {
  buildHistoryWatchUrl,
  formatRelativeWatchedAt,
  watchProgressPercent,
  type WatchHistoryItem,
} from '@/lib/watch-history';

const DEFAULT_VISIBLE = 4;

const GRADIENTS = [
  'from-amber-950/80 via-zinc-900 to-zinc-950',
  'from-indigo-950/80 via-zinc-900 to-zinc-950',
  'from-emerald-950/80 via-zinc-900 to-zinc-950',
  'from-rose-950/80 via-zinc-900 to-zinc-950',
  'from-cyan-950/80 via-zinc-900 to-zinc-950',
  'from-violet-950/80 via-zinc-900 to-zinc-950',
];

function hashIndex(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) | 0;
  return Math.abs(hash) % GRADIENTS.length;
}

interface WatchHistoryCardProps {
  item: WatchHistoryItem;
  onOpen: (event: React.MouseEvent<HTMLAnchorElement>, href: string) => void;
  onRemove: (key: string) => void;
}

function WatchHistoryCard({ item, onOpen, onRemove }: WatchHistoryCardProps) {
  const [imageState, setImageState] = useState<'idle' | 'loaded' | 'error'>('idle');
  const href = buildHistoryWatchUrl(item);
  const progressPct = watchProgressPercent(item);
  const gradient = GRADIENTS[hashIndex(item.title)];
  const showImage = Boolean(item.image) && imageState !== 'error';

  const progressText = item.duration
    ? `看到 ${formatTime(item.time)} / ${formatTime(item.duration)}`
    : `看到 ${formatTime(item.time)}`;

  return (
    <div className="group relative overflow-hidden rounded-xl border border-white/[0.08] bg-card/80 transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/45 hover:bg-card hover:shadow-lg hover:shadow-black/50">
      <a
        href={href}
        onClick={event => onOpen(event, href)}
        className="flex items-stretch gap-3 rounded-xl p-2.5 pr-9 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {/* Compact 2:3 Poster Thumbnail */}
        <div
          className={cn(
            'relative aspect-[2/3] w-14 shrink-0 overflow-hidden rounded-lg bg-gradient-to-br sm:w-16',
            gradient,
          )}
        >
          {(!showImage || imageState !== 'loaded') && (
            <div className="absolute inset-0 flex items-center justify-center p-1.5 text-center">
              <span className="line-clamp-3 text-[11px] font-bold leading-tight text-zinc-200/85">
                {[...item.title].slice(0, 6).join('')}
              </span>
            </div>
          )}
          {showImage && (
            <img
              src={item.image}
              alt=""
              loading="lazy"
              onLoad={() => setImageState('loaded')}
              onError={() => setImageState('error')}
              className={cn(
                'absolute inset-0 h-full w-full object-cover transition-transform duration-300 group-hover:scale-105',
                imageState === 'loaded' ? 'opacity-100' : 'opacity-0',
              )}
            />
          )}
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/30 opacity-0 transition-opacity duration-200 group-hover:opacity-100">
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-primary/95 text-primary-foreground shadow-md shadow-amber-500/30">
              <Play className="h-3.5 w-3.5 translate-x-[0.5px] fill-current" />
            </span>
          </div>
        </div>

        {/* Details */}
        <div className="flex min-w-0 flex-1 flex-col justify-between gap-1.5 py-0.5">
          <div className="space-y-0.5">
            <h3
              title={item.title}
              className="truncate text-sm font-semibold text-zinc-100 transition-colors group-hover:text-primary"
            >
              {item.title}
            </h3>
            <p title={item.episode} className="truncate text-xs text-zinc-300">
              {item.episode}
            </p>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="truncate font-medium text-primary/90 tabular-nums">{progressText}</span>
              <span className="shrink-0 text-zinc-500">{formatRelativeWatchedAt(item.updatedAt)}</span>
            </div>

            {progressPct !== null ? (
              <div className="h-1 w-full overflow-hidden rounded-full bg-white/10" aria-hidden="true">
                <div
                  className="h-full rounded-full bg-primary transition-all"
                  style={{ width: `${Math.max(2, progressPct)}%` }}
                />
              </div>
            ) : (
              <div className="truncate text-[11px] text-muted-foreground">{item.sourceName}</div>
            )}

            {progressPct !== null && (
              <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                <span className="truncate">{item.sourceName}</span>
                <span className="shrink-0 tabular-nums">{progressPct}%</span>
              </div>
            )}
          </div>
        </div>
      </a>

      <button
        type="button"
        onClick={() => onRemove(item.key)}
        aria-label={`移除「${item.title}」的观看记录`}
        title="移除记录"
        className="absolute right-2 top-2 flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-zinc-500 opacity-100 transition-all hover:bg-white/10 hover:text-zinc-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:opacity-0 sm:group-hover:opacity-100"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

interface WatchHistorySectionProps {
  items: WatchHistoryItem[];
  onOpen: (event: React.MouseEvent<HTMLAnchorElement>, href: string) => void;
  onRemove: (key: string) => void;
  onClear: () => void;
}

export function WatchHistorySection({ items, onOpen, onRemove, onClear }: WatchHistorySectionProps) {
  const [expanded, setExpanded] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => {
    if (!confirmClear) return;
    const timer = setTimeout(() => setConfirmClear(false), 3500);
    return () => clearTimeout(timer);
  }, [confirmClear]);

  if (!items.length) return null;

  const hasMore = items.length > DEFAULT_VISIBLE;
  const visibleItems = expanded ? items : items.slice(0, DEFAULT_VISIBLE);

  return (
    <section aria-label="继续观看" className="mt-6 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <History className="h-4 w-4 text-primary" />
          <h2 className="text-base font-semibold tracking-tight text-foreground sm:text-lg">继续观看</h2>
          <Badge variant="secondary" className="font-normal tabular-nums">
            {items.length}
          </Badge>
        </div>

        <div className="flex items-center gap-1.5">
          {hasMore && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setExpanded(prev => !prev)}
              className="h-7 rounded-lg px-2.5 text-xs text-muted-foreground hover:text-foreground"
            >
              {expanded ? (
                <>
                  收起
                  <ChevronUp className="h-3.5 w-3.5" />
                </>
              ) : (
                <>
                  查看全部 ({items.length})
                  <ChevronDown className="h-3.5 w-3.5" />
                </>
              )}
            </Button>
          )}
          <Button
            type="button"
            variant={confirmClear ? 'destructive' : 'ghost'}
            size="sm"
            onClick={() => {
              if (confirmClear) {
                setConfirmClear(false);
                onClear();
              } else {
                setConfirmClear(true);
              }
            }}
            className={cn(
              'h-7 rounded-lg px-2.5 text-xs',
              !confirmClear && 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Trash2 className="h-3.5 w-3.5" />
            {confirmClear ? '确认清空？' : '清空'}
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {visibleItems.map(item => (
          <WatchHistoryCard key={item.key} item={item} onOpen={onOpen} onRemove={onRemove} />
        ))}
      </div>
    </section>
  );
}
