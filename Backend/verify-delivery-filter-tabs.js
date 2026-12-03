/**
 * Dependency-free check for the Delivery Staff "Active Deliveries" filter tabs
 * (Frontend/src/pages/delivery/deliveries.html + js/delivery/deliveries.js).
 *
 * Focus: the stage filter bar. Every tab rendered on the page must be wired to a
 * real filter, a click must move the active state, and the rendered list must
 * actually shrink to that stage. A tab that silently renders the whole queue is
 * indistinguishable from a dead button, so "it does not throw" is not enough.
 *
 * The tab definitions are read from the real HTML so a tab added there without
 * a matching rule fails here instead of doing nothing in the browser.
 *
 * Run: node Backend/verify-delivery-filter-tabs.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const DeliveryModel = require(path.join(__dirname, 'src', 'models', 'Delivery'));
const deliveryController = require(path.join(__dirname, 'src', 'controllers', 'delivery.controller'));

const ROOT = path.join(__dirname, '..');
const PAGE = path.join(ROOT, 'Frontend', 'src', 'pages', 'delivery', 'deliveries.html');
const QUEUE = path.join(ROOT, 'Frontend', 'src', 'js', 'delivery', 'deliveries.js');
const SHARED = path.join(ROOT, 'Frontend', 'src', 'js', 'delivery', 'shared.js');

let passed = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`  FAIL ${name}`);
    console.log(`       ${e.message}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// --- tab definitions straight from the real page -----------------------------
function tabsFromPage() {
  const html = fs.readFileSync(PAGE, 'utf8');
  const block = html.match(/<div class="delivery-tabs">([\s\S]*?)<\/div>/);
  assert(block, 'deliveries.html has no .delivery-tabs block');
  const tabs = [];
  const re = /<button[^>]*data-filter="([^"]+)"[^>]*>([\s\S]*?)<\/button>/g;
  let m;
  while ((m = re.exec(block[1])) !== null) {
    // The label is the text left after dropping the icon and the count badge.
    const label = m[2]
      .replace(/<span class="tab-count"[\s\S]*?<\/span>/g, '')
      .replace(/<[^>]*>/g, '')
      .trim();
    tabs.push({ filter: m[1], label });
  }
  return tabs;
}

// --- minimal DOM -------------------------------------------------------------
function el(id) {
  return {
    id,
    innerHTML: '',
    textContent: '',
    value: '',
    style: {},
    disabled: false,
    isConnected: true,
    attrs: {},
    classes: new Set(),
    listeners: {},
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    removeEventListener() {},
    getAttribute(k) { return this.attrs[k]; },
    setAttribute(k, v) { this.attrs[k] = v; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    appendChild() {},
    remove() {},
    dataset: {},
    classList: {
      add(c) { this.owner.classes.add(c); },
      remove(c) { this.owner.classes.delete(c); },
      contains(c) { return this.owner.classes.has(c); },
      toggle(c, force) {
        const on = force === undefined ? !this.owner.classes.has(c) : !!force;
        if (on) this.owner.classes.add(c); else this.owner.classes.delete(c);
        return on;
      },
      get owner() { return null; },
    },
  };
}

/**
 * A tab stub behaves like the real <button data-filter="...">: `closest()`
 * resolves it for the [data-filter] selector and null for anything else, which
 * is what makes the page's delegated click handler find it. It also carries the
 * `.tab-count` badge the page writes its live count into.
 */
function tabEl(filter) {
  const node = el('tab-' + filter);
  node.tagName = 'BUTTON';
  node.attrs['data-filter'] = filter;
  const owner = node;
  node.classList = {
    add: (c) => owner.classes.add(c),
    remove: (c) => owner.classes.delete(c),
    contains: (c) => owner.classes.has(c),
    toggle: (c, force) => {
      const on = force === undefined ? !owner.classes.has(c) : !!force;
      if (on) owner.classes.add(c); else owner.classes.delete(c);
      return on;
    },
  };
  if (filter === 'all') owner.classes.add('active');
  node.closest = (sel) => (sel === '[data-filter]' ? node : null);
  node.count = { textContent: '', attrs: {} };
  node.count.setAttribute = (k, v) => { node.count.attrs[k] = v; };
  node.count.removeAttribute = (k) => { delete node.count.attrs[k]; };
  node.count.getAttribute = (k) => node.count.attrs[k];
  node.setAttribute = (k, v) => { owner.attrs[k] = v; };
  node.removeAttribute = (k) => { delete owner.attrs[k]; };
  node.querySelector = (sel) => (sel === '.tab-count' ? node.count : null);
  return node;
}

function textNode(id) {
  const node = el(id);
  let raw = '';
  Object.defineProperty(node, 'textContent', {
    get() { return raw; },
    set(v) {
      raw = v == null ? '' : String(v);
      node.innerHTML = raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    },
  });
  return node;
}

function loadShared(sandbox) {
  const src = fs.readFileSync(SHARED, 'utf8').replace(/^export\s+/gm, '');
  vm.createContext(sandbox);
  vm.runInContext(
    src + '\nglobalThis.__shared = { esc, tr, statusLabel, deliveryState, normalizeStatus, itemsChips, deliveryAddress, deliveryPhone, navUrl, getMyUserId, isAssignedToMe, apiErrorMessage, setRefreshLoading, money, statusClass };',
    sandbox,
    { filename: SHARED }
  );
  return sandbox.__shared;
}

/** Load deliveries.js with its imports injected as sandbox globals. */
function loadQueue(sandbox) {
  const src = fs.readFileSync(QUEUE, 'utf8')
    .replace(/^\s*import[\s\S]*?from\s+["'][^"']+["'];\s*$/gm, '')
    .replace(/document\.addEventListener\(["']DOMContentLoaded["'][\s\S]*$/m, '')
    + '\nglobalThis.__queue = { bindEvents, render, loadQueues, matchesFilter, currentFilter };'
    + '\nglobalThis.__getFilter = () => currentFilter;';
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: QUEUE });
  return sandbox.__queue;
}

const ORDERS = [
  {
    orderId: 'D-RECEIVED', customerName: 'Received One', totalAmount: 80, deliveryFee: 10, paymentStatus: 'PAID',
    status: 'PENDING', deliveryAcceptanceStatus: 'PENDING_ACCEPTANCE',
    deliveryInfo: { subCity: 'Bole', location: 'House 0', phone: '0699' }, items: [{ name: 'Soup', quantity: 1 }],
  },
  {
    orderId: 'D-PREPARING', customerName: 'Preparing One', totalAmount: 90, deliveryFee: 10, paymentStatus: 'PAID',
    status: 'PREPARING', deliveryAcceptanceStatus: 'PENDING_ACCEPTANCE',
    deliveryInfo: { subCity: 'Bole', location: 'House 0A', phone: '0698' }, items: [{ name: 'Pasta', quantity: 1 }],
  },
  {
    orderId: 'D-SENT', customerName: 'Sent One', totalAmount: 95, deliveryFee: 10, paymentStatus: 'PAID',
    status: 'READY_FOR_DELIVERY', deliveryStatus: 'ACCEPTED', deliveryAcceptanceStatus: 'ACCEPTED',
    deliveryStaffAssigned: { id: 'RIDER1', name: 'Rider' },
    deliveryInfo: { subCity: 'Bole', location: 'House 0B', phone: '0697' }, items: [{ name: 'Pasta', quantity: 1 }],
  },
  {
    orderId: 'D-ACCEPTED-NOT-READY', customerName: 'Accepted Before Ready', totalAmount: 100,
    deliveryFee: 10, paymentStatus: 'PAID', status: 'PREPARING', deliveryStatus: 'ACCEPTED',
    deliveryAcceptanceStatus: 'ACCEPTED', deliveryStaffAssigned: { id: 'RIDER1', name: 'Rider' },
    deliveryInfo: { subCity: 'Bole', location: 'House 0C', phone: '0696' }, items: [{ name: 'Pasta', quantity: 1 }],
  },
  {
    orderId: 'D-READY', customerName: 'Ready One', totalAmount: 100, deliveryFee: 10, paymentStatus: 'PAID',
    status: 'READY', deliveryStatus: 'ACCEPTED', deliveryAcceptanceStatus: 'ACCEPTED',
    deliveryStaffAssigned: { id: 'RIDER1', name: 'Rider' },
    deliveryInfo: { subCity: 'Bole', location: 'House 1', phone: '0700' }, items: [{ name: 'Shiro', quantity: 1 }],
  },
  {
    orderId: 'D-PICKED', customerName: 'Picked One', totalAmount: 120, deliveryFee: 10, paymentStatus: 'PAID',
    status: 'READY', deliveryStatus: 'PICKED_UP', deliveryAcceptanceStatus: 'ACCEPTED',
    deliveryStaffAssigned: { id: 'RIDER1', name: 'Rider' },
    deliveryInfo: { subCity: 'Bole', location: 'House 2', phone: '0701' }, items: [{ name: 'Kitfo', quantity: 2 }],
  },
  {
    orderId: 'D-OUT', customerName: 'Out One', totalAmount: 130, deliveryFee: 10, paymentStatus: 'PENDING',
    status: 'OUT_FOR_DELIVERY', deliveryStatus: 'OUT_FOR_DELIVERY', deliveryAcceptanceStatus: 'ACCEPTED',
    deliveryStaffAssigned: { id: 'RIDER1', name: 'Rider' },
    deliveryInfo: { subCity: 'Bole', location: 'House 3', phone: '0702' }, items: [{ name: 'Firfir', quantity: 1 }],
  },
  {
    orderId: 'D-ARRIVED', customerName: 'Arrived One', totalAmount: 140, deliveryFee: 10, paymentStatus: 'PAID',
    status: 'ARRIVED', deliveryStatus: 'ARRIVED', deliveryAcceptanceStatus: 'ACCEPTED',
    deliveryStaffAssigned: { id: 'RIDER1', name: 'Rider' },
    deliveryInfo: { subCity: 'Bole', location: 'House 4', phone: '0703' }, items: [{ name: 'Doro', quantity: 1 }],
  },
  {
    orderId: 'D-DELIVERED', customerName: 'Delivered One', totalAmount: 150, deliveryFee: 10, paymentStatus: 'PAID',
    status: 'DELIVERED', deliveryStatus: 'DELIVERED', deliveryAcceptanceStatus: 'ACCEPTED',
    deliveryStaffAssigned: { id: 'RIDER1', name: 'Rider' },
    deliveryInfo: { subCity: 'Bole', location: 'House 5', phone: '0704' }, items: [{ name: 'Misir', quantity: 1 }],
  },
  {
    orderId: 'D-COMPLETED', customerName: 'Completed One', totalAmount: 155, deliveryFee: 10, paymentStatus: 'PAID',
    status: 'COMPLETED', deliveryStatus: 'COMPLETED', deliveryAcceptanceStatus: 'ACCEPTED',
    deliveryStaffAssigned: { id: 'RIDER1', name: 'Rider' },
    deliveryInfo: { subCity: 'Bole', location: 'House 5A', phone: '0706' }, items: [{ name: 'Misir', quantity: 1 }],
  },
  {
    orderId: 'D-FAILED', customerName: 'Failed One', totalAmount: 155, deliveryFee: 10, paymentStatus: 'PAID',
    status: 'FAILED', deliveryStatus: 'FAILED', deliveryStaffAssigned: { id: 'RIDER1', name: 'Rider' },
    deliveryInfo: { subCity: 'Bole', location: 'House 5B', phone: '0707' }, items: [{ name: 'Misir', quantity: 1 }],
  },
  {
    orderId: 'D-CANCELLED', customerName: 'Cancelled One', totalAmount: 155, deliveryFee: 10, paymentStatus: 'PAID',
    status: 'CANCELLED', deliveryStatus: 'CANCELLED', deliveryStaffAssigned: { id: 'RIDER1', name: 'Rider' },
    deliveryInfo: { subCity: 'Bole', location: 'House 5C', phone: '0708' }, items: [{ name: 'Misir', quantity: 1 }],
  },
];

const AVAILABLE = [
  {
    ...ORDERS[0],
    orderId: 'D-CLAIM',
    status: 'READY_FOR_DELIVERY',
    deliveryStatus: 'REQUESTED',
    deliveryAcceptanceStatus: 'PENDING_ACCEPTANCE',
    deliveryStaffAssigned: null,
    deliveryPersonId: null,
  },
];

const PAST = [
  {
    orderId: 'D-DONE', customerName: 'Done One', totalAmount: 160, deliveryFee: 10, paymentStatus: 'PAID',
    status: 'COMPLETED', deliveryStatus: 'COMPLETED', deliveryAcceptanceStatus: 'ACCEPTED',
    deliveryStaffAssigned: { id: 'RIDER1', name: 'Rider' },
    deliveryInfo: { subCity: 'Bole', location: 'House 6', phone: '0705' }, items: [{ name: 'Atkilt', quantity: 1 }],
  },
];

/**
 * Expected visible order ids per tab, derived independently of the page.
 * All contains active delivery work, including handovers awaiting completion;
 * completed/failed/cancelled deliveries stay out and remain in History.
 */
const EXPECTED = {
  ready: ['D-SENT', 'D-READY', 'D-CLAIM'],
  picked: ['D-PICKED'],
  out: ['D-OUT'],
  arrived: ['D-ARRIVED'],
  delivered: [],
  all: [
    'D-RECEIVED', 'D-PREPARING', 'D-SENT', 'D-ACCEPTED-NOT-READY', 'D-READY', 'D-PICKED',
    'D-OUT', 'D-ARRIVED', 'D-DELIVERED', 'D-CLAIM',
  ],
};

function makePage() {
  const nodes = {};
  ['deliveryList', 'errorBanner', 'refreshBtn', 'statReady', 'statOut', 'statArrived',
    'statAwaitingComplete', 'statCompleted'].forEach((id) => {
    nodes[id] = el(id);
  });

  const tabs = tabsFromPage().map((t) => tabEl(t.filter));
  const docListeners = {};
  const tabsWrapper = { querySelectorAll: (sel) => (sel === '[data-filter]' ? tabs : []) };

  const sandbox = {
    console,
    Date, JSON, Number, String, Array, Object, Math, Boolean, RegExp, Error, Promise, Set, Map,
    encodeURIComponent, parseInt, parseFloat, isNaN, Intl,
    setInterval: () => 1, clearInterval: () => {},
    setTimeout: (fn) => { fn(); return 1; }, clearTimeout: () => {},
    localStorage: {
      getItem: (k) => {
        if (k === 'current_user') return JSON.stringify({ id: 'RIDER1', role: 'delivery' });
        return null;
      },
      setItem: () => {}, removeItem: () => {},
    },
    document: {
      readyState: 'complete',
      hidden: false,
      getElementById: (id) => nodes[id] || null,
      querySelector: (sel) => (sel === '.delivery-tabs' ? tabsWrapper : null),
      querySelectorAll: (sel) => (sel === '[data-filter]' ? tabs : []),
      addEventListener: (type, fn) => { (docListeners[type] = docListeners[type] || []).push(fn); },
      createElement: () => textNode('tmp'),
      body: el('body'),
    },
    window: {
      addEventListener: () => {},
      location: { search: '', href: '' },
      open: () => null,
      getText: () => '',
      confirm: () => true,
    },
    confirm: () => true,
    alert: () => {},
    api: {
      get: async (p) => {
        if (p === '/deliveries/mine') return { orders: ORDERS };
        if (p === '/deliveries/available') return { orders: AVAILABLE };
        if (p === '/deliveries/my-history?status=completed') return { orders: PAST };
        return { orders: [] };
      },
      patch: async () => ({ success: true }),
      post: async () => ({ success: true }),
    },
    socketClient: {
      on: () => {}, joinOrderRoom: () => {}, joinDeliveryRoom: () => {},
      disconnect: () => {}, isDeliveryStaff: () => true, connect: () => {}, socket: null,
    },
    gpsTracker: {
      // start() is async and permission-guarded in the real module, so the stub
      // resolves rather than returning undefined - the dashboard awaits it.
      start: async () => null, stop: () => {}, stopAll: () => {}, watchPosition: () => {}, getPosition: () => null,
      getStatusText: () => '', isActive: false, syncActiveDeliveries: () => {}, onChange: () => {},
      retryAfterPermissionChange: async () => null,
      watchPermissionChanges: () => {}, unwatchPermissionChanges: () => {},
      refreshPermission: async () => ({ state: 'unknown', known: false }),
    },
    syncGpsPanels: () => {},
    gpsControlsHtml: () => '',
    // Live-map helpers (delivery/dashboard-map.js). The dashboard reconciles one
    // Leaflet map per active card; there is no DOM/Leaflet here, so they are
    // inert. syncDashboardMaps returns the (empty) measurement Map the GPS panel
    // reads - the shape is the part the harness must honour.
    gpsMapHtml: () => '',
    syncDashboardMaps: () => new Map(),
    applyServerFixToMap: () => {},
    rememberServerFix: () => {},
    destroyDashboardMaps: () => {},
    openReportIssue: () => {},
    issueBadge: () => '',
    sosButtonHtml: () => '',
    bindSos: () => {},
    openProofModal: () => {},
    CSS: { escape: (v) => String(v) },
  };
  sandbox.globalThis = sandbox;
  sandbox.window.document = sandbox.document;

  Object.assign(sandbox, loadShared(sandbox));
  const queue = loadQueue(sandbox);

  queue.bindEvents();
  return { sandbox, queue, nodes, tabs, docListeners };
}

function clickOn(page, tab) {
  page.docListeners.click.forEach((fn) => fn({ target: tab, preventDefault() {}, stopPropagation() {} }));
}

/** Order ids actually present in the rendered list html. */
function renderedIds(html) {
  const ids = [];
  const re = /<div class="delivery-card[^"]*" data-order="([^"]+)"/g;
  let m;
  while ((m = re.exec(html)) !== null) ids.push(m[1]);
  return ids;
}

(async function main() {
  console.log('Delivery Active Deliveries: filter tab bar\n');

  const defs = tabsFromPage();

  await check('the page renders a tab for every delivery stage plus All', () => {
    const filters = defs.map((t) => t.filter);
    ['ready', 'picked', 'out', 'arrived', 'all'].forEach((f) => {
      assert(filters.includes(f), `tab "${f}" is missing from deliveries.html`);
    });
    assert(!filters.includes('past'), 'Completed history should not appear in the Delivery Queue tabs');
  });

  const page = makePage();
  await page.queue.loadQueues();

  for (const def of defs) {
    await check(`clicking "${def.label}" filters the queue to that stage`, () => {
      clickOn(page, page.tabs.find((t) => t.getAttribute('data-filter') === def.filter));
      assert(
        page.sandbox.__getFilter() === def.filter,
        `filter is "${page.sandbox.__getFilter()}" after clicking "${def.filter}"`
      );
      const active = page.tabs.filter((t) => t.classes.has('active'));
      assert(
        active.length === 1 && active[0].getAttribute('data-filter') === def.filter,
        `exactly one tab must be active, got [${active.map((t) => t.getAttribute('data-filter')).join(', ')}]`
      );
      const shown = renderedIds(page.nodes.deliveryList.innerHTML);
      assert(
        shown.join(',') === EXPECTED[def.filter].join(','),
        `expected [${EXPECTED[def.filter].join(', ')}], rendered [${shown.join(', ')}]`
      );
    });
  }

  await check('All shows active work and retains the Claim Delivery action', () => {
    clickOn(page, page.tabs.find((t) => t.getAttribute('data-filter') === 'all'));
    const html = page.nodes.deliveryList.innerHTML;
    assert(renderedIds(html).join(',') === EXPECTED.all.join(','),
      `expected all lifecycle orders [${EXPECTED.all.join(', ')}], rendered [${renderedIds(html).join(', ')}]`);
    assert(html.includes('Claim Delivery'), 'claimable order is missing its claim action');
    assert(!html.includes('btn-nav') && !html.includes('>Navigate<'),
      'Navigate should not appear in the Delivery Queue');
    ['D-RECEIVED', 'D-PREPARING', 'D-SENT', 'D-READY', 'D-CLAIM', 'D-PICKED',
      'D-OUT', 'D-ARRIVED', 'D-DELIVERED', 'D-ACCEPTED-NOT-READY'].forEach((id) => {
      assert(html.includes(id), `${id} should appear under All`);
    });
    assert(html.includes('D-DELIVERED'), 'Delivered orders must remain until completion is confirmed');
    assert(!html.includes('D-COMPLETED'), 'completed orders must be removed from the active queue');
    assert(!html.includes('D-FAILED'), 'failed orders must be removed from the active queue');
    assert(!html.includes('D-CANCELLED'), 'cancelled orders must be removed from the active queue');
  });

  await check('completed delivery count appears in stats but completed orders stay out of the queue', () => {
    return new Promise((resolve) => setTimeout(resolve, 0)).then(() => {
      assert(String(page.nodes.statCompleted.textContent) === '1',
      `expected completed count 1, got "${page.nodes.statCompleted.textContent}"`);
      clickOn(page, page.tabs.find((t) => t.getAttribute('data-filter') === 'all'));
      assert(!renderedIds(page.nodes.deliveryList.innerHTML).includes('D-DONE'),
        'completed history must not appear in the active queue');
    });
  });

  await check('backend queue filtering keeps active work and removes final outcomes', async () => {
    const originalFind = DeliveryModel.find;
    const closedDeliveryRows = [
      { order: 'completed-id', status: 'COMPLETED' },
      { order: 'failed-id', status: 'FAILED' },
      { order: 'cancelled-id', status: 'CANCELLED' },
    ];
    DeliveryModel.find = () => {
      const query = {
        select() { return query; },
        lean() { return query; },
        then(resolve, reject) {
          return Promise.resolve(closedDeliveryRows).then(resolve, reject);
        },
      };
      return query;
    };
    try {
      const result = await deliveryController._internal.removeClosedDeliveries([
        { _id: 'new-id', orderStatus: 'READY', deliveryStatus: 'REQUESTED' },
        { _id: 'accepted-id', orderStatus: 'READY', deliveryStatus: 'ACCEPTED' },
        { _id: 'delivered-id', orderStatus: 'READY', deliveryStatus: 'DELIVERED' },
        { _id: 'legacy-delivered-id', orderStatus: 'DELIVERED' },
        { _id: 'completed-id', orderStatus: 'READY' },
        { _id: 'failed-id', orderStatus: 'READY' },
        { _id: 'cancelled-id', orderStatus: 'READY' },
      ]);
      assert(
        result.map((order) => order._id).join(',') === 'new-id,accepted-id,delivered-id,legacy-delivered-id',
        `expected new, active, and awaiting-completion orders, received [${result.map((order) => order._id).join(', ')}]`
      );
    } finally {
      DeliveryModel.find = originalFind;
    }
  });

  await check('delivery maps provide Navigate using saved coordinates or address', () => {
    const gpsUi = fs.readFileSync(
      path.join(ROOT, 'Frontend', 'src', 'js', 'delivery', 'gps-ui.js'), 'utf8'
    );
    assert(gpsUi.includes('d-gps-map-navigate') && gpsUi.includes('href="${escGps(navigateUrl)}"'),
      'the map Navigate link is missing');
    const withCoordinates = page.sandbox.__shared.navUrl({
      deliveryInfo: { latitude: 9.1, longitude: 38.7, deliveryAddress: 'Somewhere' },
    });
    assert(withCoordinates.includes('destination=9.1%2C38.7'),
      `expected coordinates as the map destination, got ${withCoordinates}`);
    const withAddress = page.sandbox.__shared.navUrl({
      deliveryInfo: { deliveryAddress: 'Bole, House 4' },
    });
    assert(withAddress.includes('destination=Bole%2C%20House%204'),
      `expected delivery address as fallback destination, got ${withAddress}`);
    assert(!page.sandbox.__shared.navUrl({ deliveryInfo: {} }),
      'do not render a Navigate destination when the order has no address or coordinates');
  });

  await check('a stage tab really narrows the list (it is not a no-op)', () => {
    const contents = [];
    for (const def of defs) {
      clickOn(page, page.tabs.find((t) => t.getAttribute('data-filter') === def.filter));
      contents.push(renderedIds(page.nodes.deliveryList.innerHTML).join(','));
    }
    assert(new Set(contents).size > 1, `every tab rendered the same cards: ${contents.join(' | ')}`);
  });

  await check('status tabs do not duplicate orders across stages', () => {
    // The bug this guards: `isAwaitingPickup()` used to read `order.status` on its
    // own, and the backend keeps order.status === 'READY' until the courier picks
    // the food up. A PICKED_UP delivery therefore matched BOTH "ready" (via
    // status) and "picked" (via deliveryStatus), so the stage counts summed to
    // more than "All" and one card showed up under two tabs.
    const seen = new Map();
    for (const def of defs) {
      if (def.filter === 'all') continue;
      clickOn(page, page.tabs.find((t) => t.getAttribute('data-filter') === def.filter));
      renderedIds(page.nodes.deliveryList.innerHTML).forEach((id) => {
        if (!seen.has(id)) seen.set(id, []);
        seen.get(id).push(def.filter);
      });
    }

    const doubled = [...seen.entries()].filter(([, tabs]) => tabs.length > 1);
    assert(
      doubled.length === 0,
      `these cards appear under more than one stage tab: ` +
        doubled.map(([id, tabs]) => `${id} -> [${tabs.join(', ')}]`).join('; ')
    );

    assert(
      [...seen.keys()].sort().join(',') ===
        ['D-SENT', 'D-READY', 'D-CLAIM', 'D-PICKED', 'D-OUT', 'D-ARRIVED'].sort().join(','),
      `status tabs should cover new and active stage orders, got [${[...seen.keys()].join(', ')}]`
    );
  });

  await check('stage tabs show their matching assigned deliveries', () => {
    clickOn(page, page.tabs.find((t) => t.getAttribute('data-filter') === 'picked'));
    const picked = renderedIds(page.nodes.deliveryList.innerHTML);
    assert(picked.join(',') === 'D-PICKED', `expected picked-up order: [${picked.join(', ')}]`);

    ['out', 'arrived'].forEach((filter) => {
      clickOn(page, page.tabs.find((t) => t.getAttribute('data-filter') === filter));
      const shown = renderedIds(page.nodes.deliveryList.innerHTML);
      assert(shown.join(',') === EXPECTED[filter].join(','),
        `${filter} should show [${EXPECTED[filter].join(', ')}], rendered [${shown.join(', ')}]`);
    });
  });

  await check('the tab bar survives a re-render (delegated, not per-node)', () => {
    clickOn(page, page.tabs.find((t) => t.getAttribute('data-filter') === 'out'));
    page.queue.render();
    clickOn(page, page.tabs.find((t) => t.getAttribute('data-filter') === 'arrived'));
    assert(page.sandbox.__getFilter() === 'arrived', 'a later click stopped working after render()');
  });

  await check('every tab shows its live count, including the empty stages', () => {
    page.queue.render();
    defs.forEach((def) => {
      const badge = page.tabs.find((t) => t.getAttribute('data-filter') === def.filter).count;
      const expected = EXPECTED[def.filter].length;
      assert(
        Number(badge.textContent) === expected,
        `"${def.label}" badge reads "${badge.textContent}", expected ${expected}`
      );
      assert(
        badge.getAttribute('data-empty') === (expected === 0 ? '1' : '0'),
        `"${def.label}" empty flag is "${badge.getAttribute('data-empty')}" for count ${expected}`
      );
    });
  });

  await check('an empty tab says WHICH stage is empty, not a generic "no match"', () => {
    // A courier with nothing in any stage: every tab is legitimately empty, and
    // that must read differently from a tab that is not wired up at all.
    page.sandbox.api.get = async () => ({ orders: [] });
    return page.queue.loadQueues().then(() => {
      clickOn(page, page.tabs.find((t) => t.getAttribute('data-filter') === 'out'));
      const html = page.nodes.deliveryList.innerHTML;
      assert(html.includes('empty-state'), 'the empty tab rendered no empty state');
      assert(
        html.includes('out for delivery right now'),
        `an empty stage must name itself so it is not mistaken for a dead tab: ${html}`
      );
      const badge = page.tabs.find((t) => t.getAttribute('data-filter') === 'out').count;
      assert(badge.textContent === '0', `expected a 0 badge, got "${badge.textContent}"`);
    });
  });

  await check('the page ships a count badge node for every tab', () => {
    const html = fs.readFileSync(PAGE, 'utf8');
    defs.forEach((def) => {
      assert(
        html.includes(`data-tab-count="${def.filter}"`),
        `tab "${def.filter}" has no .tab-count node in deliveries.html`
      );
    });
  });

  await check('no tab claims "0" before the server has answered', () => {
    // A hardcoded 0 in the markup is a claim about the world that nobody has
    // verified yet, and it is exactly what made a dead page look like a
    // cafeteria with no deliveries.
    const html = fs.readFileSync(PAGE, 'utf8');
    const shipped = [...html.matchAll(/data-tab-count="([a-z]+)">([^<]*)</g)];
    assert(shipped.length > 0, 'no tab counts found in the markup');
    shipped.forEach(([, filter, text]) => {
      assert(
        text.trim() !== '0',
        `tab "${filter}" ships a hardcoded 0 in the HTML; it must ship an unknown marker instead`
      );
    });
  });

  await check('a failed load shows "could not load", never an empty stage message', async () => {
    // This is what the courier saw: every badge at 0 and a tab bar that did
    // nothing, because the queue request never succeeded.
    const broken = makePage();
    broken.sandbox.api.get = async () => {
      throw new Error('Could not connect to backend server.');
    };
    await broken.queue.loadQueues();

    broken.tabs.forEach((tab) => {
      const badge = tab.count;
      assert(
        badge.textContent !== '0' && badge.textContent !== '0.0',
        `tab "${tab.getAttribute('data-filter')}" still claims 0 after the load failed`
      );
      assert(
        badge.getAttribute('data-unavailable') === '1',
        `tab "${tab.getAttribute('data-filter')}" is not flagged as unavailable after a failed load`
      );
    });

    const html = broken.nodes.deliveryList.innerHTML;
    assert(
      html.includes('Could not load'),
      `a failed load rendered a stage empty-state instead of the error: ${html}`
    );
    assert(
      html.includes('data-action="refresh"'),
      'the failure state offers no way to retry'
    );
  });

  await check('a successful reload clears the unavailable state', async () => {
    const flaky = makePage();
    let offline = true;
    const realGet = flaky.sandbox.api.get;
    flaky.sandbox.api.get = async (p) => {
      if (offline) throw new Error('network down');
      return realGet(p);
    };
    await flaky.queue.loadQueues();
    offline = false;
    await flaky.queue.loadQueues();

    flaky.tabs.forEach((tab) => {
      const filter = tab.getAttribute('data-filter');
      const badge = tab.count;
      assert(
        badge.getAttribute('data-unavailable') == null,
        `tab "${filter}" stayed flagged unavailable after a successful reload`
      );
      assert(
        /^\d+$/.test(badge.textContent),
        `tab "${filter}" shows "${badge.textContent}" instead of a real count after a successful reload`
      );
    });
  });

  await check('a board timeout falls back to persisted assigned deliveries', async () => {
    const fallback = makePage();
    fallback.sandbox.api.get = async (endpoint) => {
      if (endpoint === '/deliveries/board') throw new Error('Request timed out. Please try again.');
      if (endpoint === '/deliveries/mine') return { orders: ORDERS };
      return { orders: [] };
    };
    await fallback.queue.loadQueues();
    const shown = renderedIds(fallback.nodes.deliveryList.innerHTML);
    assert(shown.includes('D-READY'), 'the saved assigned order was not rendered from the fallback query');
    assert(shown.includes('D-DELIVERED'), 'delivered work must remain until completion is confirmed');
    assert(!shown.includes('D-COMPLETED'), 'completed work must stay out of the fallback queue');
    assert(!shown.includes('D-FAILED'), 'failed work must stay out of the fallback queue');
    assert(!shown.includes('D-CANCELLED'), 'cancelled work must stay out of the fallback queue');
    assert(
      fallback.nodes.errorBanner.textContent.includes('shared delivery queue is temporarily unavailable'),
      'the page did not explain that it is showing only persisted assigned work'
    );
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exitCode = 1;
})();