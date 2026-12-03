// Hovering a host highlights its chain above and below and dims the rest.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {open, fixture} = require('./harness');

const dimmed = page => page.evaluate(() => {
    const hosts = {};
    document.querySelectorAll('.topologygraph-viewport svg a').forEach(a => {
        hosts[a.querySelector('text').textContent] = a.style.opacity === '' ? 'shown' : 'dimmed';
    });
    const arrows = [...document.querySelectorAll('.topologygraph-viewport svg path[marker-end]')]
        .map(p => p.style.opacity === '' || p.style.opacity === '1' ? 'shown' : 'dimmed');
    return {hosts, shownArrows: arrows.filter(a => a === 'shown').length, arrows: arrows.length};
});

test('hovering a host highlights everything above and below it', async () => {
    const {page, errors, close} = await open({data: fixture('small')});
    try {
        await page.hover('.topologygraph-viewport a[href="#web-1"] circle:last-of-type');
        await page.waitForTimeout(100);
        const on = await dimmed(page);
        const shown = Object.keys(on.hosts).filter(h => on.hosts[h] === 'shown').sort();
        // web-1: parents lb-1 <- fw-1, fw-2 <- core-router; child db-1
        assert.deepEqual(shown, ['core-router', 'db-1', 'fw-1', 'fw-2', 'lb-1', 'web-1']);
        // Arrows on the chain: core-router->fw-1, core-router->fw-2, fw-1->lb-1, fw-2->lb-1, lb-1->web-1, web-1->db-1
        assert.equal(on.shownArrows, 6);

        await page.mouse.move(5, 5);
        await page.waitForTimeout(100);
        const off = await dimmed(page);
        assert.ok(Object.values(off.hosts).every(v => v === 'shown'), 'everything back after leaving');
        assert.equal(off.shownArrows, off.arrows);
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});

test('the name opens the host, the dot its services', async () => {
    const data = fixture('small');
    data.nodes.forEach(n => { n.services_link = '/icingaweb2/icingadb/services?host.name=' + n.name; });
    // web-1 also checked from another zone: its own dot, its own services
    data.nodes.push(Object.assign({}, data.nodes.find(n => n.name === 'web-1'), {
        name: 'web-1-stag', label: 'web-1-stag', link: '#web-1-stag', real_host: 'web-1',
        services_link: '/icingaweb2/icingadb/services?host.name=web-1-stag'
    }));
    const {page, errors, close} = await open({data});
    const href = () => page.$eval('.topologygraph-viewport a[href*="web-1"]', a => a.getAttribute('href'));
    try {
        assert.equal(await href(), '#web-1', 'the host to start with');
        await page.hover('.topologygraph-viewport a[href="#web-1"] > circle.topologygraph-dot-link');
        assert.equal(await href(), '/icingaweb2/icingadb/services?host.name=web-1', 'on the dot: its services');
        await page.hover('.topologygraph-viewport a[href*="web-1"] > text');
        assert.equal(await href(), '#web-1', 'on the name: the host again');
        await page.hover('.topologygraph-viewport a[href*="web-1"] g.topologygraph-source circle.topologygraph-dot-link');
        assert.equal(await href(), '/icingaweb2/icingadb/services?host.name=web-1-stag', 'the extra dot: that object\'s services');
        assert.match(await page.$eval('.topologygraph-viewport a[href*="web-1"] > title', t => t.textContent),
            /click: the name opens the host, the dot its services/);

        // A click on the dot follows the services link
        await page.mouse.move(5, 5);
        const request = page.waitForRequest(r => r.url().includes('/icingadb/services?host.name=web-1'));
        await page.click('.topologygraph-viewport a[href="#web-1"] > circle.topologygraph-dot-link');
        assert.ok(await request);
        assert.deepEqual(errors, []);
    } finally {
        await close();
    }
});
