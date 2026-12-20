import { Fragment } from 'react';

/** Preserve the exact identifier for copying and search while allowing whole words to wrap. */
export function ScreenName({ label }: { label: string }) {
  return (
    <span className="min-w-0 [overflow-wrap:anywhere]">
      {label.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/).map((word, index) => (
        <Fragment key={index}>
          {index > 0 && <wbr />}
          {word}
        </Fragment>
      ))}
    </span>
  );
}
