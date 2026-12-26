/**
 * The commands of the toolbars as a list, for the shortcut list and the Tools panel. They are read from the toolbar's own buttons, so
 * a command always has the same name, state and explanation everywhere and needs to be written only once.
 */
import { cloneElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { shortcutsOf, type ShortcutChoices } from '../../shared/shortcuts';
import type { BarGroup } from './OverflowBar';

export interface Command {
  id: string;
  label: string;
  group: string;
  hint: string;
  disabled: boolean;
  /** For commands that are switched on and off. */
  pressed: boolean | null;
  run(): void;
}

interface ButtonProps {
  disabled?: boolean;
  onClick?: () => void;
  title?: string;
  'aria-pressed'?: boolean;
  children?: ReactNode;
}

const textOf = (node: ReactNode): string => (Array.isArray(node) ? node.map(textOf).join('') : typeof node === 'string' || typeof node === 'number' ? String(node) : '').trim();
export const isButton = (node: ReactNode): node is ReactElement<ButtonProps> => isValidElement(node) && node.type === 'button';

export function commandsOf(groups: readonly BarGroup[]): Command[] {
  return groups.flatMap((g) =>
    g.items.flatMap(({ key, node }) => {
      if (!isButton(node)) return [];
      const { disabled, onClick, title, children } = node.props;
      return [{ id: key, label: textOf(children), group: g.label, hint: title ?? '', disabled: disabled === true, pressed: node.props['aria-pressed'] ?? null, run: () => onClick?.() }];
    }),
  );
}

/** `hint` with the command's shortcut behind it, as tooltips show it. */
export function withShortcut(hint: string, id: string, choices: ShortcutChoices): string {
  const [combo] = shortcutsOf(id, choices);
  return combo ? `${hint} (${combo})` : hint;
}

/** The same groups with the current shortcuts in the buttons' tooltips. */
export function labelled(groups: readonly BarGroup[], choices: ShortcutChoices): BarGroup[] {
  return groups.map((g) => ({
    ...g,
    items: g.items.map((item) => {
      const [combo] = shortcutsOf(item.key, choices);
      if (!combo || !isButton(item.node)) return item;
      return { ...item, node: cloneElement(item.node as ReactElement<ButtonProps & { 'aria-keyshortcuts'?: string }>, { title: withShortcut(item.node.props.title ?? '', item.key, choices), 'aria-keyshortcuts': combo.replace('Ctrl', 'Control') }) };
    }),
  }));
}
