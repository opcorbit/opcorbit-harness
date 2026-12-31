import { BookOpen, Code2, Megaphone, PanelsTopLeft, Sparkles, type LucideIcon } from 'lucide-react';
import type { ChatBot, ChatGlyph } from './types';
import styles from './chat.module.css';

const botIcons: Record<ChatGlyph, LucideIcon> = {
  book: BookOpen,
  sparkles: Sparkles,
  layout: PanelsTopLeft,
  code: Code2,
  megaphone: Megaphone,
};

export function BotBadge({ bot, size = 'normal' }: { bot: ChatBot; size?: 'small' | 'normal' | 'large' }) {
  const Icon = botIcons[bot.glyph ?? 'book'];
  return (
    <span className={styles.badge} data-tone={bot.tone ?? 'blue'} data-size={size} aria-hidden="true">
      <Icon />
    </span>
  );
}

export function Tool({ icon: Icon, label, onClick, pressed }: {
  icon: LucideIcon;
  label: string;
  onClick: (trigger: HTMLButtonElement) => void;
  pressed?: boolean;
}) {
  return (
    <button
      type="button" className={styles.tool} title={label} aria-label={label} aria-pressed={pressed}
      onClick={(event) => onClick(event.currentTarget)}
    >
      <Icon size={16} aria-hidden="true" />
    </button>
  );
}

export function themeProps(theme: 'light' | 'dark' | undefined) {
  return theme ? { 'data-theme': theme } : {};
}
