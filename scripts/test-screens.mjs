// Screen contracts in Node. Real React renders the screen. Stub native views, storage and navigation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileFunction } from 'node:vm';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import dayjs from 'dayjs';
import * as format from '../src/lib/format.ts';

function render(screen, options = {}) {
  const views = [], alerts = [], routes = [], queries = [], deletes = [];
  const now = dayjs('2026-12-30T12:00').valueOf();
  const settings = { currency: 'INR ', monthStartDay: 25, hideAmounts: !!options.hide, lendSkipped: [] };
  const native = {
    Platform: { OS: 'android' }, StyleSheet: { create: x => x }, Alert: { alert: (...args) => alerts.push(args) },
    useSQLiteContext: () => ({}), useTheme: () => ({}), withAlpha: () => '', useSafeAreaInsets: () => ({ top: 0 }),
    useNow: () => now, useSettings: fn => fn(settings), usePullRefresh: () => ({}), smsSupported: () => false,
    defaultLendRemind: () => now, useLocalSearchParams: () => ({ entry: options.entry }),
    router: { push: route => routes.push(route) }, toast: () => {},
    useDbQuery: (query, deps, initial) => {
      queries.push({ query, deps });
      return { data: options.data ?? initial };
    },
    deleteTxn: async (_, id) => { deletes.push(id); return null; }, syncBillReminder: async () => {},
  };
  const components = new Proxy(native, {
    get(target, name) {
      if (!(name in target)) target[name] = props => {
        views.push({ name, ...props });
        return props.visible === false ? null : props.children ?? null;
      };
      return target[name];
    },
  });
  const react = options.period ? {
    ...React,
    useState: initial => React.useState(() => {
      const value = typeof initial === 'function' ? initial() : initial;
      return value?.kind === 'month' ? options.period : value;
    }),
  } : React;
  const imports = { react, dayjs, '@/lib/format': format, '@/db/repo': options.repo ?? native };
  const load = path => {
    const file = new URL('../src/' + path + '.tsx', import.meta.url);
    const code = ts.transpileModule(readFileSync(file, 'utf8'), {
      fileName: file.pathname, compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true,
      },
    }).outputText;
    const exports = {};
    compileFunction(code, ['require', 'exports'], { filename: file.pathname })(key => imports[key] ?? components, exports);
    return exports;
  };
  imports['@/components/finance'] = { ...components, ...load('components/finance') };
  const Screen = load('app/' + screen).default;
  const html = renderToStaticMarkup(React.createElement(Screen));
  return { views, alerts, routes, queries, deletes, html, now };
}

test('F24 both restore actions show local receipt count and allow sharing before restore', () => {
  const { views, alerts, routes } = render('data', { data: 3 });
  for (const title of ['Restore', 'Restore from backup']) {
    views.find(v => v.title === title).onPress();
    const [, message, actions] = alerts.at(-1);
    assert.match(message, /3 receipt files/);
    actions.find(a => a.text === 'View receipts').onPress();
    assert.equal(routes.at(-1), '/receipts');
  }
});

test('F32 Home reads current salary cycle for budgets independently of displayed period', async () => {
  const period = format.rangePeriod(dayjs('2025-03-17'), dayjs('2025-04-12'));
  const calls = [];
  const repo = new Proxy({}, { get: (_, key) => (_db, ...args) => {
    calls.push([key, ...args]);
    return [];
  } });
  const { queries, now } = render('(tabs)/index', { period, repo });
  const [from, to, budgetFrom, budgetTo] = queries[0].deps;
  const cycle = format.monthPeriod(dayjs(now), 25);
  assert.deepEqual([budgetFrom, budgetTo], [cycle.from, cycle.to]);
  assert.deepEqual([from, to], [period.from, period.to]);
  await queries[0].query({});
  assert.deepEqual(calls.find(([key]) => key === 'listBudgets'), ['listBudgets', cycle.from, cycle.to]);
  assert.deepEqual(calls.find(([key]) => key === 'summary'), ['summary', period.from, period.to]);
});

test('F40 category usage respects Hide amounts', () => {
  const data = { cats: [{ id: 'x', name: 'Example' }], usage: new Map([['x', { n: 1, total: 789 }]]) };
  assert.match(render('categories', { data }).html, /789/);
  const hidden = render('categories', { data, hide: true }).html;
  assert.doesNotMatch(hidden, /789/);
  assert.match(hidden, /••/);
});

test('F42 Pocket and lending open the specified ID even with identical names and amounts', () => {
  const entries = ['first', 'second'].map(id => ({
    id, note: 'note-' + id, person: 'Example', amount: 50, date: 123, kind: 'in', lent_on: 123, returned: 0,
  }));
  const data = { list: entries, items: entries, accounts: [], rows: [], cands: [], sum: { byPerson: [], total: 100, inBalance: 0, got: 100, tookOut: 0 } };
  for (const screen of ['pocket', 'lent']) {
    const { views } = render(screen, { data, entry: 'second' });
    assert.ok(views.some(v => v.value === 'note-second'), screen);
    assert.ok(!views.some(v => v.value === 'note-first'), screen);
  }
});

test('F14 and F43 long press requires confirmation and hides Duplicate on linked rows', async () => {
  const { views, alerts, deletes } = render('(tabs)/transactions');
  const list = views.find(v => v.renderItem);
  for (const id of ['ordinary', 'pocket-sample']) {
    const item = { id, amount: 200, type: 'expense' };
    const row = list.renderItem({ item }).props;
    row.onLong(item);
    const menu = alerts.at(-1)[2];
    assert.ok(menu.length <= 3);
    assert.equal(menu.some(a => a.text === 'Duplicate'), id === 'ordinary');
    menu.find(a => a.text === 'Delete').onPress();
    const [title, message, actions] = alerts.at(-1);
    assert.match(title, /Delete this transaction/);
    if (id.startsWith('pocket-')) assert.match(message, /Pocket/);
    assert.ok(!deletes.includes(id));
    await actions.find(a => a.text === 'Delete').onPress();
    assert.equal(deletes.at(-1), id);
  }
});

test('F29 changing only the range end invalidates Home and Reports', () => {
  for (const screen of ['(tabs)/index', '(tabs)/reports']) {
    const deps = end => render(screen, {
      period: format.rangePeriod(dayjs('2026-10-01'), dayjs(end)),
    }).queries[0].deps;
    assert.notDeepEqual(deps('2026-10-15'), deps('2026-10-16'));
  }
});
