import { Activity } from 'lucide-react';
export function BrandMark() {
  return (
    <span className="brand">
      <Activity className="brand-mark" size={28} aria-hidden />{' '}
      <span className="brand-word">
        Lion<span>scope</span>
      </span>
    </span>
  );
}
