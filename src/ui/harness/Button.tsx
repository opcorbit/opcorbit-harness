'use client';

import type { ButtonHTMLAttributes, ReactNode } from 'react';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'default' | 'primary' | 'ghost';
  children: ReactNode;
}

export function Button({
  variant = 'default',
  className = '',
  type = 'button',
  children,
  ...rest
}: ButtonProps) {
  const variantClass =
    variant === 'primary'
      ? 'btn primary'
      : variant === 'ghost'
        ? 'btn ghost'
        : 'btn';

  return (
    <button
      type={type}
      className={`${variantClass}${className ? ` ${className}` : ''}`}
      {...rest}
    >
      {children}
    </button>
  );
}
