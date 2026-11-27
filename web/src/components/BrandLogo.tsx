import { Play } from 'lucide-react';
import { cn } from '@/lib/utils';

export function BrandLogo({ className }: { className?: string }) {
  return (
    <a
      href="/"
      className={cn(
        'group inline-flex items-center gap-2.5 text-foreground no-underline select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-lg',
        className,
      )}
    >
      <span className="relative flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-amber-400 via-amber-500 to-orange-600 text-zinc-950 shadow-lg shadow-amber-500/25 transition-transform duration-200 group-hover:scale-105">
        <Play className="h-4 w-4 fill-current translate-x-[1px]" />
      </span>
      <span className="flex flex-col leading-none">
        <span className="text-base font-bold tracking-wider text-foreground">放映室</span>
        <span className="text-[10px] font-medium tracking-[0.2em] text-muted-foreground uppercase mt-0.5">CINEMA</span>
      </span>
    </a>
  );
}
