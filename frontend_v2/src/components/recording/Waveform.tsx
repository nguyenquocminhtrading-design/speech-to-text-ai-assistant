import { cn } from '@/lib/utils';

const BAR_HEIGHTS = ['h-2', 'h-4', 'h-3', 'h-5', 'h-3', 'h-4', 'h-2', 'h-5', 'h-3', 'h-4', 'h-2', 'h-3'];

interface WaveformProps {
  active?: boolean;
  bars?: number;
  className?: string;
}

export function Waveform({ active = true, bars = 10, className }: WaveformProps) {
  return (
    <div className={cn('flex h-6 items-center gap-[3px]', className)} aria-hidden="true">
      {Array.from({ length: bars }, (_, index) => (
        <span
          key={index}
          className={cn(
            'w-[3px] rounded-full bg-current',
            BAR_HEIGHTS[index % BAR_HEIGHTS.length] ?? 'h-3',
            active ? 'animate-wave' : 'opacity-40',
          )}
          style={active ? { animationDelay: `${(index % 6) * 90}ms` } : undefined}
        />
      ))}
    </div>
  );
}
