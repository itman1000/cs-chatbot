import { useEffect, useRef, type ReactNode } from 'react';

export function DocumentHeading({ children }: { children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (window.matchMedia('(max-width: 700px)').matches) heading.current?.focus();
  }, []);
  return <h2 ref={heading} tabIndex={-1}>{children}</h2>;
}
