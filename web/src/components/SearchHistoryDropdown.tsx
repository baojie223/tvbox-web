import { Clock, Trash2, X } from 'lucide-react';
import { cn } from '@/lib/utils';

interface SearchHistoryDropdownProps {
  items: string[];
  activeIndex: number;
  onSelect: (keyword: string) => void;
  onRemove: (keyword: string) => void;
  onClear: () => void;
  onHoverIndex: (index: number) => void;
  compact?: boolean;
}

export function SearchHistoryDropdown({
  items,
  activeIndex,
  onSelect,
  onRemove,
  onClear,
  onHoverIndex,
  compact = false,
}: SearchHistoryDropdownProps) {
  if (!items.length) return null;

  return (
    <div
      role="listbox"
      aria-label="搜索历史"
      onMouseDown={event => event.preventDefault()}
      className="absolute left-0 right-0 top-[calc(100%+6px)] z-40 overflow-hidden rounded-xl border border-white/12 bg-popover/95 shadow-2xl shadow-black/70 backdrop-blur-xl"
    >
      <div className="flex items-center justify-between border-b border-white/[0.07] px-3 py-1.5">
        <span className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
          <Clock className="h-3 w-3 text-primary/80" />
          最近搜索
        </span>
        <button
          type="button"
          onClick={onClear}
          className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-white/10 hover:text-foreground"
        >
          <Trash2 className="h-3 w-3" />
          清空
        </button>
      </div>

      <ul className="max-h-64 overflow-y-auto py-1">
        {items.map((keyword, index) => {
          const isActive = index === activeIndex;
          return (
            <li
              key={keyword}
              role="option"
              aria-selected={isActive}
              onMouseEnter={() => onHoverIndex(index)}
              className={cn(
                'group flex items-center justify-between gap-2 px-2 transition-colors',
                isActive ? 'bg-white/[0.08]' : 'hover:bg-white/[0.06]',
              )}
            >
              <button
                type="button"
                onClick={() => onSelect(keyword)}
                className={cn(
                  'flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left',
                  compact ? 'py-1.5 text-xs' : 'py-2 text-sm',
                  isActive ? 'text-primary' : 'text-zinc-200 group-hover:text-primary',
                )}
              >
                <Clock className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                <span className="truncate">{keyword}</span>
              </button>
              <button
                type="button"
                onClick={() => onRemove(keyword)}
                aria-label={`删除搜索记录「${keyword}」`}
                className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-white/10 hover:text-zinc-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
