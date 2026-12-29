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
import { evalAmount } from '../src/lib/calc.ts';
import { billRemindAt, isPocketLoan } from '../src/db/repo.ts';
import * as recurring from '../src/lib/recurring.ts';

function render(screen, options = {}) {
  const views = [], alerts = [], routes = [], queries = [], deletes = [];
  const now = dayjs('2026-12-30T12:00').valueOf();
  const settings = { currency: 'INR ', monthStartDay: 25, hideAmounts: !!options.hide, lendSkipped: [], ...options.settings };
  const native = {
    isPocketLoan, billRemindAt,
    useAccess: () => options.access,
    useFocusEffect: options.onFocus ?? (() => {}),
    AppState: options.appState,
    Platform: { OS: 'android' }, StyleSheet: { create: x => x }, Alert: { alert: (...args) => alerts.push(args) },
    useSQLiteContext: () => ({}), useTheme: () => ({}), withAlpha: () => '', useSafeAreaInsets: () => ({ top: 0 }),
    useNow: () => now, useSettings: fn => fn ? fn(settings) : settings, usePullRefresh: () => ({}), smsSupported: () => false,
    FONT_OPTIONS: [{ key: 'inter', label: 'Inter' }], ACCENTS: { teal: { name: 'Teal' } }, tapFeedback: () => {},
    loansSummary: bills => ({ count: bills.length, perMonth: 0, left: 0 }),
    defaultLendRemind: () => now, useLocalSearchParams: () => ({ entry: options.entry, id: options.card, ...options.params }),
    useLayoutWidth: () => [320, () => {}],
    router: { push: route => routes.push(route), canGoBack: () => true, back: () => routes.push('back') }, toast: () => {},
    evalAmount, saveAttachments: async () => 0, checkBudgetAlerts: async () => {}, buzz: { success() {} },
    useDbQuery: (query, deps, initial) => {
      queries.push({ query, deps });
      return { data: options.results?.[queries.length - 1] ?? options.data ?? initial };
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
  // Replay state updates between two static renders so tests can fill and submit a form.
  let slot = 0;
  const react = options.formState ? {
    ...React,
    useState: initial => {
      const i = slot++;
      const [value] = React.useState(initial);
      return [options.formState.has(i) ? options.formState.get(i) : value, next => options.formState.set(i, next)];
    },
  } : options.period || options.tab || options.devices ? {
    ...React,
    useState: initial => React.useState(() => {
      const value = typeof initial === 'function' ? initial() : initial;
      if (options.devices && Array.isArray(value)) return options.devices;
      if (options.tab && value === 'Cards') return options.tab;
      return options.period && value?.kind === 'month' ? options.period : value;
    }),
  } : React;
  const imports = { react, dayjs, '@/lib/format': format, '@/lib/recurring': recurring, '@/db/repo': options.repo ?? native };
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
  imports['./finance'] = imports['@/components/finance'];
  if (screen === 'transaction/new') imports['@/components/TransactionForm'] = load('components/TransactionForm');
  if (screen === '(tabs)/more' || screen === 'settings') imports['@/components/AppearanceCard'] = load('components/AppearanceCard');
  const Screen = options.chart ? load('components/charts')[screen]
    : screen === 'CategoryGrid' || screen === 'TxnRow' ? imports['./finance'][screen]
    : screen === 'ActivityReport' ? load('components/ActivityReport').ActivityReport : load('app/' + screen).default;
  const html = renderToStaticMarkup(React.createElement(Screen, options.props));
  return { views, alerts, routes, queries, deletes, html, now };
}

test('101 categories collapse into one field that keeps the chosen subcategory and parent visible', () => {
  const categories = Array.from({ length: 101 }, (_, i) => ({ id: String(i), name: 'Choice ' + i }));
  categories[100] = { id: '100', name: 'Bike EMI', parent_id: '11' };
  const { views, html } = render('CategoryGrid', { props: { categories, value: '100' } });
  assert.match(html, /Bike EMI.*Choice 11/);
  assert.doesNotMatch(html, /Choice 99/);
  assert.equal(views.filter(v => v.name === 'Pressable').length, 1);
});

test('Activity category search limits visible rows, selects by ID, clears and shows no matches', () => {
  const categories = Array.from({ length: 30 }, (_, id) => ({ id: String(id), name: 'Travel ' + id }));
  let value = '12';
  const props = { categories, value, search: 'travel', onChange: id => { value = id; }, onClear: () => { value = null; } };
  const { views } = render('CategoryGrid', { props });
  const rows = views.filter(v => v.accessibilityState?.selected !== undefined);
  assert.equal(rows.length, 4);
  rows[1].onPress();
  assert.equal(value, '1');
  views.find(v => v.name === 'Pressable' && !v.accessibilityState).onPress();
  assert.equal(value, null);
  assert.match(render('CategoryGrid', { props: { ...props, search: 'zzz' } }).html, /No categories found/);
});

test('Admin separates per-installation activity from approvals and handles older server responses', () => {
  const access = { device: { admin: true }, session: {} };
  const row = { id: '12345678', platform: 'android', email: 'user@example.com', status: 'pending',
    last_seen: '2026-11-20T13:20:00' };
  const devices = [
    { ...row, online: true, first_login_at: '2025-04-12T08:00:00' },
    { ...row, id: '98765432', status: 'approved', online: false, first_login_at: '2026-11-19T07:00:00' },
  ];
  const { html } = render('(tabs)/admin', { access, devices });
  assert.match(html, /2 user installations · 1 online/);
  assert.match(html, /Online.*PENDING.*First login · 12 Apr 2025, 8:00 AM.*Last check-in · 20 Nov 2026, 1:20 PM/);
  assert.match(html, /Offline.*APPROVED.*First login · 19 Nov 2026/);
  const legacy = render('(tabs)/admin', { access, devices: [row] }).html;
  assert.match(legacy, /Status unavailable.*First login · Unavailable/);
  assert.doesNotMatch(legacy, /Invalid Date|Offline/);
  assert.equal(render('(tabs)/admin', { devices }).html, '');
});

test('Admin refreshes while focused, pauses in background and cancels unfinished requests', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals = [];
  let focus, change, removed = false;
  const session = { list: async signal => { signals.push(signal); return []; } };
  const appState = { currentState: 'active', addEventListener: (_, fn) => {
    change = state => { appState.currentState = state; fn(state); };
    return { remove: () => { removed = true; } };
  } };
  render('(tabs)/admin', { access: { device: { admin: true }, session }, appState, onFocus: fn => { focus = fn; } });
  const blur = focus();
  await Promise.resolve();
  assert.equal(signals.length, 1);
  t.mock.timers.tick(10000);
  assert.equal(signals.length, 2);
  change('background');
  assert.ok(signals[1].aborted);
  await Promise.resolve();
  t.mock.timers.tick(30000);
  assert.equal(signals.length, 2);
  change('active');
  assert.equal(signals.length, 3);
  blur();
  assert.ok(removed && signals[2].aborted);
  await Promise.resolve();
  t.mock.timers.tick(30000);
  assert.equal(signals.length, 3);
});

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

test('Pocket offers Money reminder only on Take out', () => {
  for (const kind of ['out', 'in']) {
    const data = { list: [{ id: 'one', kind, amount: 10, date: 123 }], accounts: [], sum: { byPerson: [], total: 100, inBalance: 0, got: 100, tookOut: 0 } };
    const { views } = render('pocket', { data, entry: 'one' });
    const toggle = views.find(v => v.title === 'Money reminder');
    assert.equal(toggle?.value, kind === 'out' ? false : undefined);
  }
});

test('More and Settings show the current appearance and open the full editor', () => {
  for (const screen of ['(tabs)/more', 'settings']) {
    const { views, routes, html } = render(screen, { settings: { themeMode: 'dark', accent: 'teal', fontStyle: 'inter' } });
    assert.match(html, /Dark mode/);
    assert.match(html, /Teal/);
    assert.match(html, /Inter/);
    const card = views.find(v => v.accessibilityLabel === 'Appearance, Dark mode, Teal, Inter font');
    assert.equal(card.accessibilityRole, 'button');
    card.onPress();
    assert.deepEqual(routes, ['/appearance']);
  }
});

test('More and Settings expose the same payment destinations', () => {
  for (const screen of ['(tabs)/more', 'settings']) {
    const { views, routes } = render(screen);
    for (const title of ['Loans & EMIs', 'Credit cards', 'Bills & subscriptions']) {
      views.find(v => v.title === title).onPress();
    }
    assert.deepEqual(routes, [
      { pathname: '/bills', params: { section: 'loans' } },
      '/credit-cards',
      { pathname: '/bills', params: { section: 'bills' } },
    ]);
  }
});

test('Loans and bills shortcuts filter the totals, lists and add buttons independently', () => {
  const base = { next_date: dayjs('2027-01-10').valueOf(), frequency: 'monthly', active: 1, type: 'expense', remind_days_before: 1 };
  const data = { bills: [
    { ...base, kind: 'emi', id: 'one', title: 'Bike', amount: 500, tenure_months: 12 },
    { ...base, kind: 'bill', id: 'two', title: 'Netflix', amount: 200 },
  ], cats: [], accs: [] };
  for (const [section, total] of [['loans', 500], ['bills', 200], [undefined, 700]]) {
    const { views, html } = render('bills', { params: { section }, results: [[], data] });
    assert.ok(html.includes(String(total)), section);
    assert.equal(views.some(v => v.name === 'EmiCard'), section !== 'bills');
    assert.equal(html.includes('Netflix'), section !== 'loans');
    assert.equal(views.some(v => v.title === 'Add loan EMI'), section !== 'bills');
    assert.equal(views.some(v => v.title === 'Add bill'), section !== 'loans');
  }
});

test('Credit card screen opens the selected account and sends its ID to the EMI form', () => {
  const cards = ['first', 'second'].map(id => ({
    card: { id, name: id, credit_limit: 10000 }, liability: 250, available: 9750, next: 1, nextDue: 2,
    history: [], statements: [], receipts: [], advance: 0, overdue: 0, payable: 0, unbilled: 250,
  }));
  const { views, routes } = render('credit-cards', { data: { cards, sources: [] }, card: 'second' });
  assert.ok(views.find(v => v.title === 'Record payment'));
  views.find(v => v.title === 'Add card EMI').onPress();
  assert.deepEqual(routes.at(-1), { pathname: '/bills', params: { emiCard: 'second' } });
  views.find(v => v.title === 'Transfer to bank').onPress();
  assert.deepEqual(routes.at(-1), { pathname: '/transaction/new', params: { type: 'transfer', fromCard: 'second' } });
  views.find(v => v.label === 'Add card').onPress();
  assert.deepEqual(routes.at(-1), { pathname: '/accounts', params: { newCard: '1' } });
});

test('New credit card opens with both limits and billing days, without a conflicting signed balance', () => {
  const { views } = render('accounts', { params: { newCard: '1' } });
  const labels = views.filter(v => v.name === 'Input').map(v => v.label);
  for (const name of ['Total credit limit', 'Available limit', 'Statement day', 'Due day']) assert.ok(labels.includes(name), name);
  assert.ok(!labels.includes('Opening balance'));
});

test('Default cash transaction shows only Cash and the card shortcut selects the right source', () => {
  const accs = [{ id: 'cash', name: 'Pocket', type: 'cash' }, { id: 'bank', name: 'Savings', type: 'bank' }, { id: 'card', name: 'Platinum', type: 'card' }];
  const results = [{ accs, cats: [], payees: [] }, []];
  const { views } = render('transaction/new', { results });
  assert.ok(views.some(v => v.name === 'Chip' && v.label === 'Cash' && v.selected));
  assert.ok(!views.some(v => v.name === 'Chip' && v.label === 'UPI'));
  const transfer = render('transaction/new', { results, params: { type: 'transfer', fromCard: 'card' } });
  assert.match(transfer.html, /To bank account.*From credit card · Platinum/);
  assert.ok(transfer.views.some(v => v.label === 'Platinum' && v.selected));
  assert.equal(transfer.views.find(v => accs.some(a => a.name === v.label)).label, 'Platinum');
  assert.equal(transfer.views.filter(v => v.label === 'Savings').length, 2);
  assert.equal(transfer.views.filter(v => v.label === 'Pocket').length, 1);
});

test('Transfer Save and Save & add another share one lock before the SMS lookup', async () => {
  const accs = [{ id: 'card', type: 'card', name: 'Platinum' }, { id: 'bank', type: 'bank', name: 'Savings' }];
  const pending = Promise.withResolvers();
  const writes = [];
  let lookups = 0;
  const options = {
    results: [{ accs, cats: [], payees: [] }, []], formState: new Map(),
    params: { type: 'transfer', fromCard: 'card' },
    repo: {
      findTransferTwins: () => { lookups++; return pending.promise; },
      saveTxn: async (_, values) => { writes.push(values); return 'saved'; },
    },
  };
  const initial = render('transaction/new', options);
  initial.views.find(v => v.placeholder === '0').onChangeText('5000');
  initial.views.filter(v => v.label === 'Savings').at(-1).onPress();
  const { views, routes } = render('transaction/new', options);
  const press = title => views.find(v => v.title === title).onPress();
  const first = press('Save');
  const second = press('Save');
  const third = press('Save & add another');
  pending.resolve({});
  await Promise.all([first, second, third]);
  assert.equal(lookups, 1);
  assert.deepEqual(writes.map(v => [v.amount, v.account_id, v.to_account_id]), [[5000, 'card', 'bank']]);
  assert.deepEqual(routes, ['back']);
});

test('Activity identifies a card-funded bank transfer and keeps a repayment distinct', () => {
  const t = { type: 'transfer', date: 1000, amount: 500, payment_mode: 'netbanking', account_type: 'card', to_account_type: 'bank', account_name: 'Platinum', to_account_name: 'Savings' };
  const row = render('TxnRow', { props: { t } });
  assert.match(row.html, /Platinum → Savings.*From credit card/);
  assert.doesNotMatch(row.html, /Net banking/);
  assert.doesNotMatch(render('TxnRow', { props: { t: { ...t, account_type: 'bank', to_account_type: 'card' } } }).html, /From credit card/);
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

test('Reports keeps both custom dates when opening Compare', () => {
  const period = format.rangePeriod(dayjs('2026-10-03'), dayjs('2026-10-15'));
  const { views, routes } = render('(tabs)/reports', { period });
  views.find(v => v.title === 'Compare periods').onPress();
  const compare = render('compare', { params: routes[0].params });
  assert.deepEqual(compare.queries[0].deps.slice(2), [period.from, period.to]);
});

test('Activity report tabs send the selected totals and correct series to each graph', () => {
  const period = format.monthPeriod(dayjs('2027-01-06'), 25);
  const cycles = format.trendPeriods(period, 12, 25);
  const selected = { purchases: 1250, repayments: 300, emi: 550, interest: 50, principal: 500, pocketOut: 400, pocketIn: 1150, lent: 400, returned: 150 };
  const series = cycles.map(() => selected);
  for (const [tab, out, incoming] of [['Cards',1250,300], ['Loans',550,50], ['Pocket',400,1150], ['Lending',400,150]]) {
    const { views } = render('ActivityReport', { tab, props: { period, months: 12, startDay: 25 }, results: [{ selected, series, cycles, period }] });
    const points = views.find(v => v.name === 'TrendChart').points;
    assert.equal(points.length, 12);
    assert.deepEqual([points[11].expense, points[11].income], [out, incoming]);
    assert.deepEqual(views.find(v => v.name === 'RankBars').items.map(i => i.value), [out, incoming]);
  }
});

test('Chart components retain all twelve months, legend labels and hidden amounts', () => {
  const points = Array.from({ length: 12 }, (_, i) => ({ label: String(i + 1), expense: 100 + i, income: 40 + i }));
  const options = { chart: true, hide: true, props: { points, labels: ['Charges', 'Payments'] } };
  const trend = render('TrendChart', options);
  const line = trend.views.find(v => v.name === 'LineChart');
  assert.deepEqual(line.data.map(d => d.value), points.map(p => p.expense));
  assert.deepEqual(line.data2.map(d => d.value), points.map(p => p.income));
  assert.match(trend.html, /Charges/);
  assert.match(trend.html, /Payments/);
  assert.doesNotMatch(line.formatYLabel('12345'), /\d/);
  const popup = renderToStaticMarkup(line.pointerConfig.pointerLabelComponent([], null, 11));
  assert.doesNotMatch(popup, /111|51/);
  const bars = render('IncomeExpenseBars', options).views.find(v => v.name === 'BarChart');
  assert.deepEqual(bars.data.map(d => d.value), points.flatMap(p => [p.income, p.expense]));
  assert.doesNotMatch(bars.formatYLabel('12345'), /\d/);
});
