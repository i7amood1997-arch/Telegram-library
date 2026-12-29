import type { CardContext } from './cards';
import type { Indexed } from './data';
import type { SearchIndex } from './search';
import type { Item } from './types';
import type { Vision } from './vision';

export interface AppCtx extends CardContext {
  idx: Indexed;
  search: SearchIndex;
  /** Navigate to a hash route like "#/browse?cat=Tables". */
  go: (hash: string) => void;
  /** Update the current route's query without adding history. */
  replace: (hash: string) => void;
  toast: (message: string) => void;
  openSearch: (q?: string) => void;
  pickCollections: (item: Item) => void;
  vision: Vision;
  /** Open photo search with this picture (or its start page without one). */
  searchPhoto: (file?: File) => Promise<void>;
  /** "Ctrl V" or "⌘V". */
  pasteKey: string;
  updatedAt: number;
}

export interface View {
  el: HTMLElement;
  destroy?: () => void;
}

export const browseHref = (params: Record<string, string>): string => {
  const p = new URLSearchParams(params);
  const qs = p.toString();
  return `#/browse${qs ? `?${qs}` : ''}`;
};
