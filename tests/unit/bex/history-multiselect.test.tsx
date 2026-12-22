import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import { useMultiSelect, type MultiSelectState } from '../../../src-bex/tooltip/hooks/useMultiSelect';
import type { TooltipItem } from '../../../src-bex/history-panel/actions';
const items: TooltipItem[] = ['a','b','c'].map((id,index) => ({ id, type: 'text', content: id, preview: id, timestamp: index, source: 'extension', isPinned: false, hasPayload: true, thumbnailState: 'missing' }));
const root = document.createElement('div');
let state: MultiSelectState;
const copy = vi.fn(); const paste = vi.fn();
function Harness({ rows = items, onDelete = async () => true }: {
  rows?: TooltipItem[];
  onDelete?: (ids: string[]) => Promise<boolean>;
}) {
  state = useMultiSelect({ items: rows, onDelete, onCopy: copy, onPaste: paste });
  return h('div', null);
}
afterEach(() => { render(null, root); copy.mockClear(); paste.mockClear(); });
it('copies and pastes in insertion order and reselecting appends', async () => {
  await act(() => render(h(Harness, { rows: items }), root));
  await act(() => { state.toggleItem('c'); state.toggleItem('a'); state.toggleItem('b'); });
  state.copySelected(); state.pasteSelected();
  expect(copy.mock.calls[0]![0].map((item: TooltipItem) => item.id)).toEqual(['c','a','b']);
  expect(paste.mock.calls[0]![0].map((item: TooltipItem) => item.id)).toEqual(['c','a','b']);
  await act(() => state.toggleItem('a')); await act(() => state.toggleItem('a'));
  expect([...state.selectedIds]).toEqual(['c','b','a']);
});
it('select all uses shown order and deletion resets mode', async () => {
  await act(() => render(h(Harness, { rows: items }), root));
  await act(() => state.toggleSelectMode()); await act(() => state.selectAll());
  expect([...state.selectedIds]).toEqual(['a','b','c']);
  await act(() => state.deleteSelected()); expect(state.selectedIds.size).toBe(0); expect(state.isSelectMode).toBe(false);
});

it('drops hidden clips from bulk actions even if they later reappear', async () => {
  const onDelete = vi.fn(async (_ids: string[]) => true);
  await act(() => render(h(Harness, { onDelete }), root));
  await act(() => state.toggleSelectMode());
  await act(() => { state.toggleItem('c'); state.toggleItem('b'); state.toggleItem('a'); });
  await act(() => render(h(Harness, { rows: [items[0]!, items[2]!], onDelete }), root));
  expect([...state.selectedIds]).toEqual(['c', 'a']);
  await act(() => render(h(Harness, { onDelete }), root));
  await act(() => state.deleteSelected());
  expect(onDelete).toHaveBeenCalledWith(['c', 'a']);
});
