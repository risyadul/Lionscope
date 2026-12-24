import { Activity } from 'lucide-react';
export function BrandMark() {
  return (
    <span className="brand flex items-center gap-2 text-base font-semibold tracking-tight lg:text-[17px]">
      <Activity
        className="brand-mark rounded-[8px] bg-primary p-1 text-primary-foreground"
        size={28}
        aria-hidden
      />{' '}
      <span className="brand-word">
        Lion<span>scope</span>
      </span>
    </span>
  );
}
