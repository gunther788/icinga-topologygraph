// The business process views: the same hosts and dependencies as processes,
// each host with what it depends on (AND), alternatives of a redundancy group
// (OR) and a synthetic host's members (by its mode), as tiles or as a tree.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {open, fixture} = require('./harness');

const tiles = page => page.$$eval('.topologygraph-bp-tile', ts => ts.map(t => ({
    id: t.dataset.id,
    name: t.querySelector('.topologygraph-bp-name').textContent,
    state: t.querySelector('.topologygraph-bp-tile-state').textContent,
    op: (t.querySelector('.topologygraph-bp-op') || {}).textContent || null,
    below: (t.querySelector('.topologygraph-bp-below') || {}).textContent || null,
    counts: [...t.querySelectorAll('.topologygraph-bp-count')].map(c => c.title)
})));
const crumbs = page => page.$$eval('.topologygraph-bp-crumb', cs => cs.map(c => c.textContent));
const rows = page => page.$$eval('.topologygraph-bp-row', rs => rs.map(r => {
    let depth = 0;
    for (let ul = r.closest('ul'); ul; ul = ul.parentElement.closest('ul')) depth++;
    return {
        depth,
        name: r.querySelector('.topologygraph-bp-name').textContent,
        state: r.querySelector('.topologygraph-bp-state').textContent,
        op: (r.querySelector('.topologygraph-bp-op') || {}).textContent || null,
        href: (r.querySelector('a.topologygraph-bp-name') || {}).getAttribute ? r.querySelector('a.topologygraph-bp-name').getAttribute('href') : null,
        open: r.getAttribute('aria-expanded')
    };
}));
// Beside the name, which opens the host
const drill = (page, id) => page.click(`.topologygraph-bp-tile[data-id="${id}"]`, {position: {x: 4, y: 4}});
const line = r => '  '.repeat(r.depth - 1) + [r.state, r.name, r.op].filter(Boolean).join(' ');

test('the tree: each host with its parts, all unfolded', async () => {
    const {page, errors, close} = await open({data: fixture('redundancy'), query: '?view=tree'});
    try {
        assert.equal(await page.$eval('.topologygraph-viewport svg', s => getComputedStyle(s).display), 'none', 'no drawing');
        const r = await rows(page);
        assert.deepEqual(r.map(line), [
            'UP probe-blog AND',
            '  UP blog AND',
            '    CRITICAL cache OR',
            '      DOWN cache-dc1',
            '      DOWN cache-dc2',
            '    WARNING svc OR',
            '      DOWN svc-dc1 AND',
            '        UP db',
            '      UP svc-dc2 AND',
            '        UP db',
            '    UP gateway',
            'UP probe-shop AND',
            '  UP shop AND',
            '    WARNING svc OR',
            '      DOWN svc-dc1 AND',
            '        UP db',
            '      UP svc-dc2 AND',
            '        UP db',
            '    UP gateway'
        ], 'redundancy groups are OR parts');
        assert.equal(r.find(x => x.name === 'probe-blog').href, '#probe-blog', 'the name opens the host');
        assert.equal(await page.$eval('.topologygraph-bp-row .topologygraph-bp-below', b => b.textContent), '▾ critical',
            'an UP host with a problem below says so');

        await page.click('.topologygraph-bp-row[data-id="svc-dc2"]');
        assert.equal((await rows(page)).filter(x => x.name === 'db').length, 3, 'folded: one of its parents is gone');
        await page.click('text=Collapse all');
        assert.deepEqual((await rows(page)).map(x => x.name), ['probe-blog', 'probe-shop']);
        await page.click('text=Expand all');
        assert.equal((await rows(page)).length, 19);
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});

test('the tiles: the top-level processes, and a click opens a process\'s parts', async () => {
    const {page, errors, close} = await open({data: fixture('quorum'), query: '?view=tiles'});
    try {
        assert.deepEqual((await tiles(page)).map(t => [t.name, t.state, t.op, t.below]), [['shop.example.com', 'UP', 'AND', '▾ critical']]);
        await drill(page, 'shop.example.com');
        await drill(page, 'gateway.app.internal');
        let t = await tiles(page);
        assert.deepEqual(t.map(x => [x.name, x.state, x.op]), [['dc2_worker_xray2', 'UP · degraded', 'MIN 2']],
            'a quorum of members: MIN 2, degraded with one member down');
        assert.deepEqual(t[0].counts, ['1 critical', '2 ok']);
        await drill(page, 'dc2_worker_xray2');
        assert.deepEqual(await crumbs(page), ['All processes', 'shop.example.com', 'gateway.app.internal', 'dc2_worker_xray2']);
        t = await tiles(page);
        assert.deepEqual(t.map(x => [x.name, x.state]), [['k8sworker51x2', 'DOWN'], ['k8sworker52x2', 'UP'], ['k8sworker53x2', 'UP']],
            'problems first');
        assert.equal(await page.$eval('.topologygraph-bp-current .topologygraph-bp-op', o => o.title), 'quorum: needs 2 of 3 · 2 up');

        await page.click('.topologygraph-bp-crumb >> text=shop.example.com');
        assert.deepEqual((await tiles(page)).map(x => x.name), ['gateway.app.internal']);
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});

test('a synthetic host with other parents too: its members are a part of their own', async () => {
    const data = fixture('quorum');
    data.links.push({source: 'shop.example.com', target: 'dc2_worker_xray2'});
    data.links = data.links.filter(l => l.target !== 'shop.example.com');
    const {page, close} = await open({data, query: '?view=tree'});
    try {
        const r = await rows(page);
        const worker = r.find(x => x.name === 'dc2_worker_xray2');
        assert.equal(worker.op, 'AND');
        const parts = r.filter(x => x.depth === worker.depth + 1 && r.indexOf(x) > r.indexOf(worker)).slice(0, 2);
        assert.deepEqual(parts.map(line).map(s => s.trim()), ['WARNING members MIN 2', 'UP shop.example.com']);
    } finally {
        await close();
    }
});

test('Graph, Tiles and Tree switch the view, kept in the address', async () => {
    const {page, server, errors, close} = await open({data: fixture('quorum'), clock: true});
    try {
        assert.equal(await page.$eval('.topologygraph-view-graph', b => b.getAttribute('aria-pressed')), 'true');
        await page.click('.topologygraph-view-tiles');
        assert.equal(await page.evaluate(() => location.search), '?view=tiles');
        assert.equal(await page.$eval('.topologygraph-zoom', b => getComputedStyle(b).display), 'none', 'no zoom buttons');
        assert.equal((await tiles(page)).length, 1);
        await drill(page, 'shop.example.com');

        // A refresh keeps the place
        const fixed = JSON.parse(JSON.stringify(server.data));
        fixed.nodes.find(n => n.name === 'gateway.app.internal').state = 1;
        server.data = fixed;
        await page.clock.runFor(15000);
        await page.waitForTimeout(200);
        assert.deepEqual((await tiles(page)).map(x => [x.name, x.state]), [['gateway.app.internal', 'DOWN']]);

        await page.click('.topologygraph-view-graph');
        await page.waitForTimeout(700);
        assert.equal(await page.evaluate(() => location.search), '');
        assert.equal(await page.$$eval('.topologygraph-viewport svg a', as => as.length), fixed.nodes.length, 'the graph is back');
        assert.equal(await page.$eval('.topologygraph-process', p => p.hidden), true);
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});

test('the tree in the order of the segments, red at the top, each row in its segment\'s colour', async () => {
    const data = fixture('redundancy');
    data.segments = ['red', 'amber', 'green'];
    const groups = {'probe-shop': 'red', 'probe-blog': 'amber', shop: 'amber', blog: 'amber', gateway: 'red',
        'svc-dc1': 'green', 'svc-dc2': 'green', 'cache-dc1': 'amber', 'cache-dc2': 'green', db: 'green'};
    data.nodes.forEach(n => { n.groups = [groups[n.name]]; });
    const {page, errors, close} = await open({data, query: '?view=tree'});
    try {
        const r = await rows(page);
        assert.deepEqual(r.filter(x => x.depth === 1).map(x => x.name), ['probe-shop', 'probe-blog'], 'red first, though probe-blog is ahead by name');
        const blog = r.findIndex(x => x.name === 'blog');
        assert.deepEqual(r.slice(blog + 1).filter(x => x.depth === 3).map(x => x.name), ['gateway', 'cache', 'svc'],
            'red, then amber (cache-dc1 is amber), then green');
        const tints = await page.$$eval('.topologygraph-bp-row', rs => Object.fromEntries(rs.map(r => [r.dataset.id, r.dataset.segment || null])));
        assert.equal(tints['probe-shop'], 'red');
        assert.equal(tints.blog, 'amber');
        assert.equal(tints.db, 'green');
        assert.equal(tints['\u0000redundancy:svc'], 'green', 'a part with its hosts in one segment');
        assert.equal(tints['\u0000redundancy:cache'], null, 'one across segments: no colour');
        const gateway = await page.$eval('.topologygraph-bp-row[data-id="gateway"]', r => ({
            background: getComputedStyle(r).backgroundColor, stripe: getComputedStyle(r).borderLeftWidth
        }));
        assert.equal(gateway.background, 'rgba(229, 72, 77, 0.12)', 'a light tint of red');
        assert.equal(gateway.stripe, '0px', 'no stripe, which would read like a state colour');
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});

test('the tree shows each host\'s dot and service ring, as the graph does, next to the counts', async () => {
    const services = (extra = {}) => Object.assign({
        total: 3, ok: 3, warning: 0, critical: 0, unknown: 0, pending: 0, unhandled: 0, worst: 'ok', worst_unhandled: null
    }, extra);
    const data = fixture('redundancy');
    data.nodes.forEach(n => Object.assign(n, {services: services(), services_link: '#services-' + n.name}));
    Object.assign(data.nodes.find(n => n.name === 'gateway'),
        {services: services({ok: 2, critical: 1, unhandled: 1, worst: 'critical', worst_unhandled: 'critical'})});
    Object.assign(data.nodes.find(n => n.name === 'db'), {services: services({ok: 2, warning: 1, worst: 'warning'})});
    const {page, errors, close} = await open({data, query: '?view=tree'});
    try {
        const dot = id => page.$eval(`.topologygraph-bp-row[data-id="${id}"]`, r => {
            const [ring, circle] = r.querySelectorAll('.topologygraph-bp-dot circle');
            return {
                href: r.querySelector('a.topologygraph-bp-dot').getAttribute('href'),
                ring: ring.getAttribute('display') === 'none' ? null : ring.getAttribute('stroke'),
                dashed: !!ring.getAttribute('stroke-dasharray'),
                fill: circle.getAttribute('fill'),
                text: (r.querySelector('.topologygraph-bp-services') || {}).textContent
            };
        });
        assert.deepEqual(await dot('gateway'),
            {href: '#services-gateway', ring: '#ff5566', dashed: false, fill: '#44bb77', text: '1 critical'}, 'an unhandled critical: solid red ring');
        assert.deepEqual(await dot('db'),
            {href: '#services-db', ring: '#ffaa44', dashed: true, fill: '#44bb77', text: '1 warning'}, 'only handled: dashed');
        assert.deepEqual(await dot('cache-dc1'),
            {href: '#services-cache-dc1', ring: null, dashed: false, fill: '#ff5566', text: '3 OK'}, 'no service problem: no ring');
        assert.equal(await page.$$eval('.topologygraph-bp-row[data-id="\u0000redundancy:svc"] .topologygraph-bp-dot', d => d.length), 0,
            'parts that are not hosts have none');
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});
