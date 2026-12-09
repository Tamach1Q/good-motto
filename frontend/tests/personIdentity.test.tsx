import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import TargetPicker, { canSelectPerson } from '../src/TargetPicker';
import type { Api, Person } from '../src/types';

const duplicates: Person[] = [
  { id: '00000000-0000-4000-8000-000000000001', name: '田中 太郎' },
  { id: '00000000-0000-4000-8000-000000000002', name: '田中 太郎' },
];
function setup(people: Person[]) {
  const onSelect = vi.fn();
  const api = { people: vi.fn().mockResolvedValue(people) } as unknown as Api;
  render(<TargetPicker api={api} initialType="person" onSelect={onSelect} onCancel={vi.fn()} />);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '田' } });
  return onSelect;
}
it('名前と内部UUIDだけの同姓同名候補はクリックでもEnterでも選択できない', async () => {
  const onSelect = setup(duplicates);
  const options = await screen.findAllByRole('option');
  for (const option of options) { expect(option).toBeDisabled(); fireEvent.click(option); }
  const input = screen.getByRole('combobox');
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.keyDown(input, { key: 'ArrowUp' });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(input).not.toHaveAttribute('aria-activedescendant');
  expect(onSelect).not.toHaveBeenCalled();
  expect(screen.getByText(/同姓同名で区別できない/)).toBeVisible();
  expect(screen.queryByText(/00000000/)).not.toBeInTheDocument();
});
it('同じ識別情報・同じworkspace・別アバターだけでは区別した扱いにしない', () => {
  const people = duplicates.map((p, i) => ({ ...p, username: i ? ' @TANAKA ' : 'tanaka', workspace_label: '学校', avatar_url: `https://example.com/${i}.png` }));
  expect(people.map(p => canSelectPerson(p, people))).toEqual([false, false]);
});
it('表記の空白・全角半角の違いも同姓同名として扱い、識別情報の片方欠落も許可しない', () => {
  const people = [{ ...duplicates[0], name: '田中　太郎', username: 'tanaka.a' }, duplicates[1]];
  expect(people.map(p => canSelectPerson(p, people))).toEqual([false, false]);
});
it('ユーザー名が異なる同姓同名候補は明示的に選べる', async () => {
  const people = duplicates.map((p, i) => ({ ...p, username: `tanaka.${i}`, workspace_label: '学校' }));
  const onSelect = setup(people);
  const option = await screen.findByRole('option', { name: /@tanaka.1/ });
  expect(option).toBeEnabled();
  await userEvent.click(option);
  expect(onSelect).toHaveBeenCalledWith({ type: 'person', person: people[1] });
});
it('キーボードでは選択不可の候補を飛ばし、識別できる候補を選ぶ', async () => {
  const unique = { id: 'unique', name: '田中 花子' };
  const onSelect = setup([...duplicates, unique]);
  await screen.findAllByRole('option');
  const input = screen.getByRole('combobox');
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(input).toHaveAttribute('aria-activedescendant', 'target-2');
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onSelect).toHaveBeenCalledWith({ type: 'person', person: unique });
});
it('異なるworkspace表示で区別できる候補と、一意の名前は選択可能', () => {
  const people = duplicates.map((p, i) => ({ ...p, workspace_label: `テスト校${i}` }));
  expect(people.map(p => canSelectPerson(p, people))).toEqual([true, true]);
  expect(canSelectPerson(duplicates[0], [duplicates[0]])).toBe(true);
});
