import type { ReactNode } from 'react';

export interface CardProps {
  title?: string;
  subtitle?: string;
  pretty?: boolean;
  className?: string;
  children: ReactNode;
}

export function Card({
  title,
  subtitle,
  pretty = false,
  className = '',
  children,
}: CardProps) {
  const baseClass = pretty ? 'intro pretty' : 'tile';
  return (
    <section
      className={`${baseClass}${className ? ` ${className}` : ''}`}
      style={pretty ? undefined : { padding: '16px 18px' }}
    >
      {title && (
        <div className="between" style={{ marginBottom: subtitle ? 4 : 10 }}>
          <strong>{title}</strong>
          {subtitle && <small>{subtitle}</small>}
        </div>
      )}
      {children}
    </section>
  );
}
