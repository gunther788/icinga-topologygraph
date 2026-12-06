// Environments: the graph split top to bottom by host group (prod, stag,
// ...), each laid out like the whole graph, with the same columns.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {open, fixture, PAGE} = require('./harness');

const view = page => page.evaluate(() => {
    const svg = document.querySelector('.topologygraph-viewport svg');
    const envs = [...svg.querySelectorAll('rect.topologygraph-environment')].map((r, i) => ({
        label: svg.querySelectorAll('text.topologygraph-environment-label')[i].textContent,
        y0: +r.getAttribute('y'), y1: +r.getAttribute('y') + +r.getAttribute('height')
    }));
    const hosts = {};
    svg.querySelectorAll('a').forEach(a => {
        const m = /translate\(([-\d.e]+),\s*([-\d.e]+)\)/.exec(a.getAttribute('transform'));
        hosts[a.getAttribute('href').slice(1)] = {x: +m[1], y: +m[2]};
    });
    return {
        envs, hosts,
        lanes: svg.querySelectorAll('rect.topologygraph-lane').length,
        dividers: svg.querySelectorAll('line.topologygraph-divider').length,
        arrows: [...svg.querySelectorAll('path[marker-end]')].map(p => d3.select(p).datum())
    };
});
const envOf = (v, name) => (v.envs.find(e => v.hosts[name].y > e.y0 && v.hosts[name].y < e.y1) || {}).label;

test('the graph splits top to bottom by environment, with the same columns in each', async () => {
    const {page, errors, close} = await open({data: fixture('environments'), viewport: {width: 1600, height: 900}, query: '?envs=on'});
    try {
        const v = await view(page);
        assert.deepEqual(v.envs.map(e => e.label), ['prod', 'stag', 'other'], 'in the order of the settings, "other" last');
        assert.ok(v.envs.every((e, i) => !i || e.y0 > v.envs[i - 1].y1), 'one below the other');
        assert.equal(envOf(v, 'dc1_worker_alfa1.prod'), 'prod');
        assert.equal(envOf(v, 'dc1_worker_alfa1.stag'), 'stag');
        assert.equal(envOf(v, 'core-router'), 'other', 'in no environment group');
        assert.equal(v.hosts['fca_nightly.prod'].x, v.hosts['fca_nightly.stag'].x, 'the same columns in each');
        assert.equal(v.lanes, 6, 'each with its own lanes');
        assert.equal(v.dividers, 3, 'and the divider between amber and green in each, "other" included');
        // Dependencies between environments: arrows from both workers up to the router
        const toRouter = v.arrows.filter(e => e.parents.includes('core-router'));
        assert.equal(toRouter.length, 2);
        assert.ok(toRouter.every(e => e.source.x > e.target.x), 'pointing right, to the parent');
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});

test('environments are off by default, and switched on and off with their checkbox', async () => {
    const {page, close} = await open({data: fixture('environments'), viewport: {width: 1600, height: 900}});
    try {
        assert.equal((await view(page)).envs.length, 0);
        assert.equal(await page.$eval('.topologygraph-environments', l => l.hidden), false);
        await page.click('.topologygraph-environments input');
        await page.waitForTimeout(700);
        assert.equal((await view(page)).envs.length, 3);
        assert.equal(await page.evaluate(() => location.search), '?envs=on');
    } finally {
        await close();
    }
});

test('a host in several environment groups goes into the first', async () => {
    const data = fixture('environments');
    data.nodes.find(n => n.name === 'core-router').groups.push('stag', 'prod');
    const {page, close} = await open({data, viewport: {width: 1600, height: 900}, query: '?envs=on'});
    try {
        const v = await view(page);
        assert.deepEqual(v.envs.map(e => e.label), ['prod', 'stag']);
        assert.equal(envOf(v, 'core-router'), 'prod');
    } finally {
        await close();
    }
});

test('no checkbox when the hosts are all in one environment', async () => {
    const {page, close} = await open({data: fixture('lanes'), query: '?envs=on'});
    try {
        assert.equal(await page.$eval('.topologygraph-environments', l => l.hidden), true);
        assert.equal((await view(page)).envs.length, 0, 'drawn as one graph');
    } finally {
        await close();
    }
});

test('quick links keep the environments option', async () => {
    const data = Object.assign(fixture('environments'), {hostgroup_links: ['xray1']});
    const {page, close} = await open({data, viewport: {width: 1600, height: 900}, query: '?envs=on'});
    try {
        assert.equal(await page.$eval('.topologygraph-links-list a', a => a.getAttribute('href')), PAGE + '?hostgroup=xray1&envs=on');
    } finally {
        await close();
    }
});

test('the segments line up across environments, and fill each band end to end', async () => {
    const data = fixture('environments');
    // Shorter names in stag, so its own hosts alone would put the divider elsewhere
    data.nodes.filter(n => n.name.includes('.stag') && /endpoint/.test(n.kind || '')).forEach(n => { n.label = n.label.slice(0, 18); });
    const {page, errors, close} = await open({data, viewport: {width: 1600, height: 900}, query: '?envs=on'});
    try {
        const r = await page.evaluate(() => {
            const svg = document.querySelector('.topologygraph-viewport svg');
            const envs = [...svg.querySelectorAll('rect.topologygraph-environment')]
                .map(e => ({x0: +e.getAttribute('x'), x1: +e.getAttribute('x') + +e.getAttribute('width')}));
            return {
                envs,
                dividers: [...svg.querySelectorAll('line.topologygraph-divider')].map(l => +l.getAttribute('x1')),
                tints: [...svg.querySelectorAll('rect.topologygraph-segment-tint')].map(t => ({
                    segment: t.getAttribute('data-segment'), x0: +t.getAttribute('x'), x1: +t.getAttribute('x') + +t.getAttribute('width'),
                    y: +t.getAttribute('y')
                }))
            };
        });
        assert.equal(r.dividers.length, 3, 'a divider in each of prod, stag and other');
        assert.equal(new Set(r.dividers).size, 1, 'all at the same place');
        const left = Math.min(...r.tints.map(t => t.x0)), right = Math.max(...r.tints.map(t => t.x1));
        assert.ok(r.tints.filter(t => t.segment === 'amber').every(t => t.x0 === left && Math.abs(t.x1 - r.dividers[0]) < 0.5),
            'amber from the left end to the divider, everywhere');
        assert.ok(r.tints.filter(t => t.segment === 'green').every(t => t.x1 === right && Math.abs(t.x0 - r.dividers[0]) < 0.5),
            'green from the divider to the right end, everywhere');
        assert.ok(left <= r.envs[0].x0 + 5 && right >= r.envs[0].x1 - 5, 'the ends of the bands');
        // prod and stag: 3 lanes each; other: one band; amber and green in each
        assert.equal(r.tints.length, (3 + 3 + 1) * 2, 'both segments in every band, also in "other" with only a green host');
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});

test('host groups joined with + share one band', async () => {
    const data = fixture('environments');
    data.environments = ['prod + stag', 'nightly + dev + test'];
    const {page, errors, close} = await open({data, viewport: {width: 1600, height: 900}, query: '?envs=on'});
    try {
        const v = await view(page);
        assert.deepEqual(v.envs.map(e => e.label), ['prod + stag', 'other'], 'empty bands are left out');
        assert.equal(envOf(v, 'dc1_worker_alfa1.prod'), 'prod + stag');
        assert.equal(envOf(v, 'dc1_worker_alfa1.stag'), 'prod + stag');
        assert.equal(envOf(v, 'core-router'), 'other');
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});
