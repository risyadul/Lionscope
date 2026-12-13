import type { HTMLAttributes, ReactNode } from 'react';
import './panel.css';

export interface PanelProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  title?: ReactNode;
  headingLevel?: 2 | 3;
  meta?: ReactNode;
  actions?: ReactNode;
  variant?: 'default' | 'suspected';
  padding?: 'default' | 'compact' | 'none';
  children: ReactNode;
}

/** Framed dashboard panel supporting header metadata, actions, and suspected dashed border. */
export function Panel({
  title,
  headingLevel = 2,
  meta,
  actions,
  variant = 'default',
  padding = 'default',
  className,
  children,
  ...rest
}: PanelProps) {
  const classes = ['r-panel', `r-panel--${variant}`, `r-panel--pad-${padding}`, className]
    .filter(Boolean)
    .join(' ');
  const Heading = headingLevel === 3 ? 'h3' : 'h2';

  return (
    <section className={classes} {...rest}>
      {(title !== undefined || meta !== undefined || actions !== undefined) && (
        <header className="r-panel-header">
          <div className="r-panel-heading">
            {title !== undefined && <Heading className="r-panel-title">{title}</Heading>}
            {meta !== undefined && <span className="r-panel-meta">{meta}</span>}
          </div>
          {actions !== undefined && <div className="r-panel-actions">{actions}</div>}
        </header>
      )}
      <div className="r-panel-body">{children}</div>
    </section>
  );
}
