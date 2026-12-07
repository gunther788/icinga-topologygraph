// Host group links, top left: from the settings (names, or patterns among
// the offered host groups), carrying the options ticked on the page.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {open, fixture, PAGE} = require('./harness');

function sample(links) {
    const data = fixture('lanes');
    return Object.assign(data, {
        hostgroups: ['xray1'],
        hostgroup_default: 'synthetic',
        hostgroups_offered: [{name: 'synthetic', label: 'synthetic'}, {name: 'xray1', label: 'XRay 1'}, {name: 'xray2', label: 'xray2'},
            {name: 'fca', label: 'fca'}],
        hostgroup_links: links
    });
}
const box = page => page.evaluate(() => {
    const el = document.querySelector('.topologygraph-links');
    return {
        hidden: el.hidden,
        head: el.querySelector('.topologygraph-links-head').textContent,
        listHidden: el.querySelector('.topologygraph-links-list').hidden,
        links: [...el.querySelectorAll('.topologygraph-links-list a')].map(a => ({
            label: a.textContent, href: a.getAttribute('href'), current: a.classList.contains('topologygraph-links-current')
        }))
    };
});

test('links to the host groups from the settings, with the options ticked here', async () => {
    const {page, errors, close} = await open({data: sample(['xray*', 'fca', 'not-offered']), viewport: {width: 1600, height: 700},
        query: '?host=fca_nightly&hostgroup=xray1&kind=show'});
    try {
        let b = await box(page);
        assert.equal(b.hidden, false);
        assert.deepEqual(b.links.map(l => l.label), ['XRay 1', 'xray2', 'fca', 'not-offered'], 'patterns expanded, names kept');
        assert.equal(b.links[0].href, PAGE + '?hostgroup=xray1&kind=show', 'the options, but not the host selection');
        assert.deepEqual(b.links.map(l => l.current), [true, false, false, false], 'the group shown is marked');

        // Ticking an option updates the links
        await page.click('.topologygraph-segments input');
        await page.waitForTimeout(300);
        b = await box(page);
        assert.equal(b.links[1].href, PAGE + '?hostgroup=xray2&kind=show&segments=off');
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});

test('the box folds away, and stays folded', async () => {
    const {page, close} = await open({data: sample(['xray1'])});
    try {
        await page.click('.topologygraph-links-head');
        let b = await box(page);
        assert.equal(b.listHidden, true);
        assert.match(b.head, /▸$/);
        await page.reload();
        await page.waitForSelector('.topologygraph-viewport svg a');
        await page.waitForTimeout(300);
        b = await box(page);
        assert.equal(b.listHidden, true, 'remembered in this browser');
        await page.click('.topologygraph-links-head');
        assert.equal((await box(page)).listHidden, false);
    } finally {
        await close();
    }
});

test('no box without links in the settings', async () => {
    const {page, close} = await open({data: fixture('small')});
    try {
        assert.equal((await box(page)).hidden, true);
    } finally {
        await close();
    }
});

test('the fitted graph starts right of the unfolded quick links', async () => {
    const {page, errors, close} = await open({data: sample(['xray*', 'fca']), viewport: {width: 1400, height: 700}});
    // Left edge of what is drawn, and right edge of the quick links, on screen
    const edges = () => page.evaluate(() => ({
        drawing: document.querySelector('.topologygraph-viewport svg > g > g').getBoundingClientRect().left,
        links: document.querySelector('.topologygraph-links').getBoundingClientRect().right
    }));
    try {
        await page.evaluate(() => { try { localStorage.removeItem('topologygraph.linksFolded'); } catch (e) { /* none */ } });
        let e = await edges();
        assert.ok(e.drawing > e.links, `drawing (${e.drawing}) right of the links (${e.links})`);
        await page.click('.topologygraph-links-head');
        await page.waitForTimeout(900);
        e = await edges();
        assert.ok(e.drawing < e.links, 'folded: the room is given back');
        await page.click('.topologygraph-links-head');
        await page.waitForTimeout(900);
        e = await edges();
        assert.ok(e.drawing > e.links, 'unfolded again');
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});
