import type { ReactNode } from 'react';
import { navigateAdmin } from './navigation';

export function AdminLink({ href, current, className, children }: {
  href: string; current?: boolean; className?: string; children: ReactNode;
}) {
  return <a href={href} className={className} aria-current={current ? 'page' : undefined} onClick={event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigateAdmin(href);
  }}>{children}</a>;
}
