import { useState } from 'react';
import { Play, Radio, Tv } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import type { LiveChannelItem, VodCatalogItem } from '@/lib/types';
import { cn } from '@/lib/utils';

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

interface MediaCardProps {
  item: LiveChannelItem | VodCatalogItem;
  live: boolean;
  href: string;
  sourceLabel?: string;
  onOpen: (event: React.MouseEvent<HTMLAnchorElement>, href: string) => void;
}

export function MediaCard({ item, live, href, sourceLabel, onOpen }: MediaCardProps) {
  const [imageState, setImageState] = useState<'idle' | 'loaded' | 'error'>('idle');

  const name = (live ? (item as LiveChannelItem).name : (item as VodCatalogItem).title) || '未命名';
  const imageUrl = live ? (item as LiveChannelItem).logo : (item as VodCatalogItem).image;
  const gradient = GRADIENTS[hashIndex(name)];
  const showImage = Boolean(imageUrl) && imageState !== 'error';

  if (live) {
    const channel = item as LiveChannelItem;
    return (
      <a
        href={href}
        onClick={event => onOpen(event, href)}
        className="group relative flex flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-card/80 transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/45 hover:bg-card hover:shadow-lg hover:shadow-black/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className={cn('relative aspect-[16/9] w-full overflow-hidden bg-gradient-to-br', gradient)}>
          <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_50%_120%,rgba(245,158,11,0.16),transparent_70%)] opacity-70 transition-opacity group-hover:opacity-100" />
          {(!showImage || imageState !== 'loaded') && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 px-3 text-center">
              <Tv className="h-5 w-5 text-white/25" />
              <span className="max-w-full truncate text-sm font-bold tracking-wide text-zinc-200">
                {[...name].slice(0, 10).join('')}
              </span>
            </div>
          )}
          {showImage && (
            <img
              src={imageUrl}
              alt=""
              loading="lazy"
              onLoad={() => setImageState('loaded')}
              onError={() => setImageState('error')}
              className={cn(
                'absolute inset-0 h-full w-full object-contain p-4 transition-all duration-300 group-hover:scale-105',
                imageState === 'loaded' ? 'opacity-100' : 'opacity-0',
              )}
            />
          )}
          <div className="absolute left-2.5 top-2.5 flex items-center gap-1 rounded-full bg-black/60 px-2 py-0.5 text-[10px] font-medium text-emerald-300 backdrop-blur-md border border-white/10">
            <Radio className="h-2.5 w-2.5 animate-pulse" />
            直播
          </div>
          {channel.lineCount > 1 && (
            <Badge variant="glass" className="absolute right-2.5 top-2.5 text-[10px] px-1.5 py-0">
              {channel.lineCount} 线路
            </Badge>
          )}
        </div>
        <div className="flex flex-col gap-1 p-3">
          <span className="truncate text-sm font-semibold text-foreground group-hover:text-primary transition-colors">
            {name}
          </span>
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="truncate">{channel.group}</span>
            {sourceLabel && (
              <span className="shrink-0 truncate text-[11px] text-primary/90" title={sourceLabel}>
                {sourceLabel}
              </span>
            )}
          </div>
        </div>
      </a>
    );
  }

  const vod = item as VodCatalogItem;
  return (
    <a
      href={href}
      onClick={event => onOpen(event, href)}
      className="group relative flex flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-card/75 transition-all duration-200 hover:-translate-y-1 hover:border-primary/45 hover:bg-card hover:shadow-xl hover:shadow-black/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className={cn('relative aspect-[2/3] w-full overflow-hidden bg-gradient-to-br', gradient)}>
        {(!showImage || imageState !== 'loaded') && (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-4 text-center">
            <span className="text-lg font-bold tracking-wide text-zinc-200/85 line-clamp-3">
              {[...name].slice(0, 8).join('')}
            </span>
          </div>
        )}
        {showImage && (
          <img
            src={imageUrl}
            alt=""
            loading="lazy"
            onLoad={() => setImageState('loaded')}
            onError={() => setImageState('error')}
            className={cn(
              'absolute inset-0 h-full w-full object-cover transition-all duration-500 ease-out group-hover:scale-105',
              imageState === 'loaded' ? 'opacity-100' : 'opacity-0',
            )}
          />
        )}

        {/* Subtle bottom vignette */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-black/85 via-black/35 to-transparent" />

        {/* Remarks / Subtitle badge */}
        {vod.subtitle && (
          <Badge
            variant="glass"
            className="absolute right-2 top-2 max-w-[calc(100%-1rem)] truncate px-2 py-0.5 text-[11px] font-medium"
          >
            {vod.subtitle}
          </Badge>
        )}

        {/* Hover play reveal */}
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/25 opacity-0 transition-opacity duration-200 group-hover:opacity-100">
          <span className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/95 text-primary-foreground shadow-lg shadow-amber-500/35 transition-transform duration-200 scale-90 group-hover:scale-100">
            <Play className="h-5 w-5 fill-current translate-x-[1px]" />
          </span>
        </div>
      </div>

      <div className="flex flex-1 flex-col justify-between gap-1.5 p-2.5 sm:p-3">
        <h3 className="line-clamp-2 text-[13px] sm:text-sm font-semibold leading-snug text-zinc-100 group-hover:text-primary transition-colors">
          {name}
        </h3>
        {sourceLabel && (
          <span className="truncate text-[11px] font-medium text-primary/90" title={sourceLabel}>
            {sourceLabel}
          </span>
        )}
      </div>
    </a>
  );
}
